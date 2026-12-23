import { DurableObject } from "cloudflare:workers";

// One UserState object per signed-in person in one company, named
// org:<orgId>:user:<userId> by tenantObjectName() (src/tenant/names.ts) from
// the VERIFIED token, never from tool input. It holds small state that must be
// strongly consistent for that one person:
//   * a draft order, built over several messages, until submit_draft saves it
//     in Neon (the source of truth for orders);
//   * rate-limit windows: write calls, AI calls and requests a minute;
//   * step 15: which events the person subscribed to (and their webhook, if
//     any), the event IDs already delivered to them (so a queue delivering a
//     message twice delivers the event once), and the last threshold event
//     sent for each month.
// A Durable Object handles one call at a time, so two simultaneous calls can
// never both read "19 calls so far" and both pass, the race a KV counter has.
// The /mcp handler stays stateless; only this object keeps state.

/**
 * The most a person may do in any rolling minute, in one company:
 *   write    calls to tools that change something (step 11)
 *   ai       searches by meaning, which each pay for a Workers AI call (step 16)
 *   request  every request to /mcp, whatever it asks for (step 16)
 * One person asking questions in a chat stays far below all three.
 */
export const LIMITS = { write: 20, ai: 30, request: 120 } as const;
export type LimitKind = keyof typeof LIMITS;
export const LIMIT_WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** How long one submit_draft call holds the draft while it saves the order. */
export const SUBMIT_LOCK_MS = 2 * 60 * 1000;
/** Limits that match create_order's input schema. */
export const MAX_DRAFT_LINES = 50;
export const MAX_LINE_QUANTITY = 10_000;

export interface Owner {
  readonly orgId: string;
  readonly userId: string;
}

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  draft_id: string;
  customer: string | null;
  order_date: string | null;
  items: DraftLine[];
  updated_at: string;
  /** A submit for this draft lost its connection mid-save: the order may or may not exist. */
  uncertain: boolean;
}


/** Step 15: one of the user's event subscriptions. */
export interface EventSubscription {
  name: string;
  /** Null: no webhook, the user reads events with list_recent_events. */
  webhook_url: string | null;
  subscribed_at: string;
}

/** Step 16: one webhook and the secret its messages are signed with. */
export interface WebhookSecret extends Record<string, string> {
  name: string;
  webhook_url: string;
  webhook_secret: string;
}

/** Step 15: what acceptEvent decided for this user. */
export type EventAcceptance =
  | { status: "deliver"; webhookUrl: string | null; webhookSecret: string | null }
  | { status: "duplicate" }
  | { status: "not_subscribed" };

/** How long a delivered event ID is remembered: far longer than any queue retry. */
export const SEEN_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a used confirmation is remembered. They expire after 5 minutes. */
export const USED_CONFIRMATION_TTL_MS = 60 * 60 * 1000;

export type Slot = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export type DraftChange = { ok: true; draft: Draft } | { ok: false; reason: string };

export type BeginSubmit =
  | { status: "ready"; draft: Draft }
  | { status: "empty" }
  // The saved order as JSON text (RPC carries plain data), so a repeated submit_draft returns it.
  | { status: "already_submitted"; draft_id: string; order_json: string }
  | { status: "in_progress" }
  | { status: "uncertain"; draft: Draft }
  | { status: "incomplete"; draft: Draft; missing: string };

interface DraftRow extends Record<string, SqlStorageValue> {
  draft_id: string;
  customer: string | null;
  order_date: string | null;
  items: string;
  updated_at: number;
  submitting_until: number | null;
  uncertain: number;
}

export class OwnerMismatchError extends Error {}

export class UserState extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Runs before any call is delivered, so every method sees the tables.
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS owner (
          id INTEGER PRIMARY KEY CHECK (id = 1), org_id TEXT NOT NULL, user_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS draft (
          id INTEGER PRIMARY KEY CHECK (id = 1), draft_id TEXT NOT NULL, customer TEXT, order_date TEXT,
          items TEXT NOT NULL, updated_at INTEGER NOT NULL, submitting_until INTEGER, uncertain INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS last_submission (
          id INTEGER PRIMARY KEY CHECK (id = 1), draft_id TEXT NOT NULL, order_json TEXT NOT NULL, submitted_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS limited_calls (kind TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          name TEXT PRIMARY KEY, webhook_url TEXT, webhook_secret TEXT, subscribed_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS seen_events (event_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS used_confirmations (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS threshold_sent (month TEXT PRIMARY KEY, threshold REAL NOT NULL, at INTEGER NOT NULL);
      `);
    });
  }

  /**
   * Defence in depth: the object's name already comes from the verified
   * company and user, and every call also carries them. The first call
   * records them; any later call for another company or user is refused, so a
   * bug that built the wrong name could never read someone else's draft.
   */
  private checkOwner(owner: Owner): void {
    const row = this.sql.exec<{ org_id: string; user_id: string }>("SELECT org_id, user_id FROM owner").toArray()[0];
    if (!row) {
      this.sql.exec("INSERT INTO owner (id, org_id, user_id) VALUES (1, ?, ?)", owner.orgId, owner.userId);
      return;
    }
    if (row.org_id !== owner.orgId || row.user_id !== owner.userId) {
      throw new OwnerMismatchError("This state belongs to another company or user.");
    }
  }

  // -------------------------------------------------------------------------
  // Rate limits (steps 11 and 16): a rolling one-minute window of call times.

  async takeSlot(owner: Owner, kind: LimitKind, now: number = Date.now()): Promise<Slot> {
    this.checkOwner(owner);
    this.sql.exec("DELETE FROM limited_calls WHERE at <= ?", now - LIMIT_WINDOW_MS);
    const { calls, oldest } = this.sql
      .exec<{ calls: number; oldest: number | null }>("SELECT count(*) AS calls, min(at) AS oldest FROM limited_calls WHERE kind = ?", kind)
      .one();
    if (calls >= LIMITS[kind]) {
      // A slot frees up when the oldest call in the window turns a minute old.
      const freeAt = (oldest ?? now) + LIMIT_WINDOW_MS;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)) };
    }
    this.sql.exec("INSERT INTO limited_calls (kind, at) VALUES (?, ?)", kind, now);
    return { allowed: true };
  }

  // -------------------------------------------------------------------------
  // Step 16: one confirmation is good for one action (src/confirm/confirm.ts).

  /** True the first time a confirmation is used, false on any repeat. */
  async useConfirmation(owner: Owner, id: string, now: number = Date.now()): Promise<boolean> {
    this.checkOwner(owner);
    // Kept far longer than a confirmation lives, so an ID is never forgotten while its seal is still good.
    this.sql.exec("DELETE FROM used_confirmations WHERE at <= ?", now - USED_CONFIRMATION_TTL_MS);
    if (this.sql.exec("SELECT 1 FROM used_confirmations WHERE id = ?", id).toArray().length > 0) return false;
    this.sql.exec("INSERT INTO used_confirmations (id, at) VALUES (?, ?)", id, now);
    return true;
  }

  // -------------------------------------------------------------------------
  // The draft order (instruction 4).

  private readDraft(): DraftRow | undefined {
    return this.sql.exec<DraftRow>("SELECT * FROM draft").toArray()[0];
  }

  private toDraft(row: DraftRow): Draft {
    return {
      draft_id: row.draft_id,
      customer: row.customer,
      order_date: row.order_date,
      items: JSON.parse(row.items) as DraftLine[],
      updated_at: new Date(row.updated_at).toISOString(),
      uncertain: row.uncertain === 1,
    };
  }

  private locked(row: DraftRow, now: number): boolean {
    return row.submitting_until !== null && row.submitting_until > now;
  }

  async viewDraft(owner: Owner): Promise<Draft | null> {
    this.checkOwner(owner);
    const row = this.readDraft();
    return row ? this.toDraft(row) : null;
  }

  async addToDraft(
    owner: Owner,
    change: { customer?: string | undefined; order_date?: string | undefined; items: DraftLine[] },
    now: number = Date.now(),
  ): Promise<DraftChange> {
    this.checkOwner(owner);
    const row = this.readDraft();
    if (row && this.locked(row, now)) {
      return { ok: false, reason: "The draft is being submitted right now. Wait for submit_draft to finish, then call view_draft." };
    }
    if (row?.uncertain === 1) {
      return {
        ok: false,
        reason: "The last submit of this draft may have saved the order. Check list_orders first, then call submit_draft with " +
          "confirm_not_saved: true if it isn't there, or clear_draft if it is.",
      };
    }

    const items: DraftLine[] = row ? (JSON.parse(row.items) as DraftLine[]) : [];
    for (const add of change.items) {
      const existing = items.find((i) => i.product.toLowerCase() === add.product.toLowerCase());
      if (existing) existing.quantity += add.quantity;
      else items.push({ product: add.product, quantity: add.quantity });
    }
    if (items.length > MAX_DRAFT_LINES) {
      return { ok: false, reason: `A draft can hold at most ${MAX_DRAFT_LINES} products. Nothing was added.` };
    }
    const tooMany = items.find((i) => i.quantity > MAX_LINE_QUANTITY);
    if (tooMany) {
      return { ok: false, reason: `${tooMany.product} would reach ${tooMany.quantity} units; one line can hold at most ${MAX_LINE_QUANTITY}. Nothing was added.` };
    }

    const draftId = row?.draft_id ?? crypto.randomUUID();
    const customer = change.customer ?? row?.customer ?? null;
    const orderDate = change.order_date ?? row?.order_date ?? null;
    this.sql.exec(
      `INSERT INTO draft (id, draft_id, customer, order_date, items, updated_at, submitting_until, uncertain)
       VALUES (1, ?, ?, ?, ?, ?, NULL, 0)
       ON CONFLICT (id) DO UPDATE SET customer = excluded.customer, order_date = excluded.order_date,
         items = excluded.items, updated_at = excluded.updated_at`,
      draftId, customer, orderDate, JSON.stringify(items), now,
    );
    // Instruction 6: every change pushes the clean-up 24 hours out.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: this.toDraft(this.readDraft()!) };
  }

  async clearDraft(owner: Owner, now: number = Date.now()): Promise<{ cleared: boolean; reason?: string }> {
    this.checkOwner(owner);
    const row = this.readDraft();
    if (!row) return { cleared: false };
    if (this.locked(row, now)) {
      return { cleared: false, reason: "The draft is being submitted right now. Call view_draft in a moment." };
    }
    this.sql.exec("DELETE FROM draft");
    await this.ctx.storage.deleteAlarm();
    return { cleared: true };
  }

  // -------------------------------------------------------------------------
  // Submitting, in three calls so a repeated or simultaneous submit_draft
  // never saves the same draft twice:
  //   beginSubmit   takes the draft and locks it (or reports why not);
  //   (the tool saves the order in Neon)
  //   completeSubmit records the order and clears the draft, or
  //   abortSubmit   unlocks it (nothing saved, or maybe saved: uncertain).

  async beginSubmit(owner: Owner, confirmNotSaved: boolean, now: number = Date.now()): Promise<BeginSubmit> {
    this.checkOwner(owner);
    const row = this.readDraft();
    if (!row) {
      // No draft: if one was submitted in the last 24 hours, this is a repeat
      // of that submit, so return its order rather than "empty".
      const last = this.sql
        .exec<{ draft_id: string; order_json: string; submitted_at: number }>("SELECT * FROM last_submission")
        .toArray()[0];
      if (last && last.submitted_at > now - DRAFT_TTL_MS) {
        return { status: "already_submitted", draft_id: last.draft_id, order_json: last.order_json };
      }
      return { status: "empty" };
    }
    if (this.locked(row, now)) return { status: "in_progress" };
    const draft = this.toDraft(row);
    if (draft.uncertain && !confirmNotSaved) return { status: "uncertain", draft };
    if (!draft.customer) return { status: "incomplete", draft, missing: "the customer" };
    if (draft.items.length === 0) return { status: "incomplete", draft, missing: "at least one product" };
    this.sql.exec("UPDATE draft SET submitting_until = ? WHERE id = 1", now + SUBMIT_LOCK_MS);
    return { status: "ready", draft };
  }

  async completeSubmit(owner: Owner, draftId: string, orderJson: string, now: number = Date.now()): Promise<void> {
    this.checkOwner(owner);
    this.sql.exec(
      `INSERT INTO last_submission (id, draft_id, order_json, submitted_at) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET draft_id = excluded.draft_id, order_json = excluded.order_json, submitted_at = excluded.submitted_at`,
      draftId, orderJson, now,
    );
    // Cleared only now, after the order is saved, and only the draft that was submitted.
    this.sql.exec("DELETE FROM draft WHERE draft_id = ?", draftId);
    // The alarm now forgets the remembered submission after 24 hours.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
  }

  async abortSubmit(owner: Owner, draftId: string, maybeSaved: boolean): Promise<void> {
    this.checkOwner(owner);
    this.sql.exec(
      "UPDATE draft SET submitting_until = NULL, uncertain = ? WHERE draft_id = ?",
      maybeSaved ? 1 : 0, draftId,
    );
  }

  // -------------------------------------------------------------------------
  // Step 15: event subscriptions, kept per user (NOTES.md explains why here
  // and not in one object per company).

  async subscribeEvents(owner: Owner, names: string[], webhookUrl: string | null, webhookSecret: string | null, now: number = Date.now()): Promise<EventSubscription[]> {
    this.checkOwner(owner);
    for (const name of names) {
      this.sql.exec(
        `INSERT INTO event_subscriptions (name, webhook_url, webhook_secret, subscribed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET webhook_url = excluded.webhook_url, webhook_secret = excluded.webhook_secret,
           subscribed_at = excluded.subscribed_at`,
        name, webhookUrl, webhookSecret, now,
      );
    }
    return this.readSubscriptions();
  }

  /** Removes the named subscriptions, or all of them when `names` is null. */
  async unsubscribeEvents(owner: Owner, names: string[] | null): Promise<EventSubscription[]> {
    this.checkOwner(owner);
    if (names === null) this.sql.exec("DELETE FROM event_subscriptions");
    else for (const name of names) this.sql.exec("DELETE FROM event_subscriptions WHERE name = ?", name);
    return this.readSubscriptions();
  }

  async listSubscriptions(owner: Owner): Promise<EventSubscription[]> {
    this.checkOwner(owner);
    return this.readSubscriptions();
  }

  /**
   * Step 16: the signing secrets, for the person's own /webhook-secrets page
   * and nothing else. No tool calls this, so a secret never enters a chat.
   * Subscriptions older than the person's membership are left out: they are dead.
   */
  async webhookSecrets(owner: Owner, memberSince: number): Promise<WebhookSecret[]> {
    this.checkOwner(owner);
    return this.sql
      .exec<{ name: string; webhook_url: string; webhook_secret: string }>(
        `SELECT name, webhook_url, webhook_secret FROM event_subscriptions
         WHERE webhook_url IS NOT NULL AND webhook_secret IS NOT NULL AND subscribed_at >= ? ORDER BY name`,
        memberSince,
      )
      .toArray();
  }

  /** Never includes the signing secret (see webhookSecrets). */
  private readSubscriptions(): EventSubscription[] {
    return this.sql
      .exec<{ name: string; webhook_url: string | null; subscribed_at: number }>(
        "SELECT name, webhook_url, subscribed_at FROM event_subscriptions ORDER BY name",
      )
      .toArray()
      .map((r) => ({ name: r.name, webhook_url: r.webhook_url, subscribed_at: new Date(r.subscribed_at).toISOString() }));
  }

  /**
   * Called by the event consumer for each current member of the company.
   * Decides, in one step (a Durable Object runs one call at a time, so two
   * copies of the same event can't both pass):
   *   not subscribed  -> nothing;
   *   seen this ID    -> duplicate, nothing (the queue delivered it twice);
   *   a threshold event for a month and threshold already sent -> duplicate;
   *   otherwise       -> record it and deliver.
   */
  async acceptEvent(
    owner: Owner,
    event: { eventId: string; name: string; month?: string | undefined; threshold?: number | undefined; memberSince?: number | undefined },
    now: number = Date.now(),
  ): Promise<EventAcceptance> {
    this.checkOwner(owner);
    const sub = this.sql
      .exec<{ webhook_url: string | null; webhook_secret: string | null; subscribed_at: number }>("SELECT webhook_url, webhook_secret, subscribed_at FROM event_subscriptions WHERE name = ?", event.name)
      .toArray()[0];
    if (!sub) return { status: "not_subscribed" };
    // Step 16: older than this membership, so it was made before the person was
    // removed and later added again. However they were removed, it doesn't come
    // back to life: they subscribe again if they still want it.
    if (event.memberSince !== undefined && sub.subscribed_at < event.memberSince) {
      this.sql.exec("DELETE FROM event_subscriptions WHERE subscribed_at < ?", event.memberSince);
      return { status: "not_subscribed" };
    }

    this.sql.exec("DELETE FROM seen_events WHERE at <= ?", now - SEEN_EVENT_TTL_MS);
    const seen = this.sql.exec("SELECT 1 FROM seen_events WHERE event_id = ?", event.eventId).toArray().length > 0;
    if (seen) return { status: "duplicate" };

    if (event.name === "sales.threshold_reached" && event.month !== undefined && event.threshold !== undefined) {
      const last = this.sql
        .exec<{ threshold: number }>("SELECT threshold FROM threshold_sent WHERE month = ?", event.month)
        .toArray()[0];
      if (last && last.threshold >= event.threshold) return { status: "duplicate" };
      this.sql.exec(
        `INSERT INTO threshold_sent (month, threshold, at) VALUES (?, ?, ?)
         ON CONFLICT (month) DO UPDATE SET threshold = excluded.threshold, at = excluded.at`,
        event.month, event.threshold, now,
      );
    }
    this.sql.exec("INSERT INTO seen_events (event_id, at) VALUES (?, ?)", event.eventId, now);
    return { status: "deliver", webhookUrl: sub.webhook_url, webhookSecret: sub.webhook_secret };
  }

  // -------------------------------------------------------------------------
  // Instruction 6: the alarm. It wakes the object even when no request
  // arrives, clears a draft left untouched for 24 hours, and forgets old
  // rate-limit entries and old submissions.

  override async alarm(): Promise<void> {
    const now = Date.now();
    const row = this.readDraft();
    if (row && row.updated_at <= now - DRAFT_TTL_MS && !this.locked(row, now)) {
      this.sql.exec("DELETE FROM draft");
    }
    this.sql.exec("DELETE FROM last_submission WHERE submitted_at <= ?", now - DRAFT_TTL_MS);
    this.sql.exec("DELETE FROM limited_calls WHERE at <= ?", now - LIMIT_WINDOW_MS);

    // Still something to clean up later? Set the next alarm for it.
    const draftLeft = this.readDraft();
    const lastLeft = this.sql.exec<{ submitted_at: number }>("SELECT submitted_at FROM last_submission").toArray()[0];
    const next = Math.min(
      draftLeft ? draftLeft.updated_at + DRAFT_TTL_MS : Infinity,
      lastLeft ? lastLeft.submitted_at + DRAFT_TTL_MS : Infinity,
    );
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(Math.max(next, now + 1000));
  }
}
