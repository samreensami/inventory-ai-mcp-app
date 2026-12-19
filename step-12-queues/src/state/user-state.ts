import { DurableObject } from "cloudflare:workers";

// One UserState object per signed-in person in one company, named
// org:<orgId>:user:<userId> by tenantObjectName() (src/tenant/names.ts) from
// the VERIFIED token, never from tool input. It holds small state that must be
// strongly consistent for that one person:
//   * a draft order, built over several messages, until submit_draft saves it
//     in Neon (the source of truth for orders);
//   * a rate-limit window: at most 20 write-tool calls a minute.
// A Durable Object handles one call at a time, so two simultaneous calls can
// never both read "19 calls so far" and both pass, the race a KV counter has.
// The /mcp handler stays stateless; only this object keeps state.

/** At most this many write-tool calls per user in any rolling minute. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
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


export type WriteSlot = { allowed: true } | { allowed: false; retryAfterSeconds: number };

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
        CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL);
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
  // Rate limit (instruction 5): a rolling one-minute window of call times.

  async takeWriteSlot(owner: Owner, now: number = Date.now()): Promise<WriteSlot> {
    this.checkOwner(owner);
    this.sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const calls = this.sql.exec<{ at: number }>("SELECT at FROM write_calls ORDER BY at").toArray();
    if (calls.length >= WRITE_LIMIT) {
      // A slot frees up when the oldest call in the window turns a minute old.
      const freeAt = calls[0]!.at + WRITE_WINDOW_MS;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)) };
    }
    this.sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    return { allowed: true };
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
    this.sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);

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
