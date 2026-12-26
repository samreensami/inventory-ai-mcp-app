import { logLine } from "../log";
import { type SpanAttributes, inSpan } from "../trace";
import type pg from "pg";
import type { TenantContext, Tier } from "../tenant/context";
import { DATABASE_BINDING_PATTERN, SHARED_BINDING, hasDatabaseBinding, withConnection } from "./client";

// The ONE place that opens a transaction and sets the company (book lessons
// 19.8 and 19.9), and the tenant router (TENANCY.md section 5): every tool's
// queries run through forTenant(), which picks the company's database from
// the tenant context. Tools never know which database, or which tier, they use.

/**
 * What forTenant needs from the tenant context (src/tenant/context.ts): the
 * company, the binding of the database that holds its data, and the request
 * ID for log lines. Tools pass their whole context.
 */
export type TenantScope = Pick<TenantContext, "orgId" | "databaseBinding"> & Partial<Pick<TenantContext, "requestId">>;

/**
 * What a query function gets: the company and a way to run SQL in this
 * company's transaction. Deliberately narrow: no BEGIN, COMMIT or client, so
 * a query function can't end the transaction or reach another company.
 */
export interface TenantDb {
  /** The caller's company. Pass it as $1, as a second guard behind row-level security. */
  readonly orgId: string;
  query<R extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

/**
 * A problem the caller can fix: a customer or product that isn't found, a
 * bad filter. Its message is written for the model and is safe to show, so
 * it names only what the caller sent, never another company's data.
 */
export class RecoverableError extends Error {}

/**
 * The database itself failed (unreachable, timed out, a bug). The message is
 * safe to show; the real reason is only in the log.
 */
export class DatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The sales database did not respond.", { cause });
  }
}

/**
 * The longest any one statement may run (TENANCY.md section 7). On the
 * shared tier every company shares the compute and the Hyperdrive pool, so
 * one slow query must not hold a connection for long.
 */
export const STATEMENT_TIMEOUT = "5s";

/**
 * One transaction for one company, on one database:
 *
 *   BEGIN
 *   SELECT set_config('app.tenant_id', $1, true)       -- true: this transaction only
 *   SELECT set_config('statement_timeout', '5s', true) -- the same
 *   ...work...
 *   COMMIT                                              -- or ROLLBACK on any error
 *
 * `true` (is_local) is the whole point: Hyperdrive and Neon's pooler hand the
 * same server connection to many requests, one transaction at a time. A
 * session-wide SET would still be there for the next request, possibly
 * another company's. A transaction-local setting ends at COMMIT or ROLLBACK.
 *
 * The company is a parameter ($1), never pasted into the SQL text.
 */
async function inCompanyTransaction<T>(binding: string, orgId: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  // Fail closed: an empty company would match no rows anyway, but say so
  // loudly instead of returning an empty answer that looks like "no sales".
  if (!orgId) throw new Error("A company from the verified token is required.");
  return withConnection(binding, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query("SELECT set_config('statement_timeout', $1, true)", [STATEMENT_TIMEOUT]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

/**
 * What a span may say about a query: the verb and the first table it names,
 * both read from our own SQL text. Never the text itself or its parameters.
 */
export function describeSql(sql: string): SpanAttributes {
  return {
    "db.system.name": "postgresql",
    "db.operation.name": /^\s*([a-z]+)/i.exec(sql)?.[1]?.toUpperCase(),
    "db.collection.name": /\b(?:from|into|update)\s+([a-z_][a-z0-9_]*)/i.exec(sql)?.[1]?.toLowerCase(),
  };
}

/** Logs a database failure: the company, the request and the message only. pg puts row values in error.detail, and rows never go in logs (book lesson 19.10). */
function logDatabaseError(orgId: string, requestId: string | undefined, error: unknown): void {
  logLine("error", "database_error", { orgId, requestId }, error);
}

/**
 * Runs `fn` in one transaction for the caller's company, on the database that
 * holds that company's data: the shared one for the shared tier, its own Neon
 * project for an enterprise company. Same SQL, same row-level security, either way.
 */
export async function forTenant<T>(ctx: TenantScope, fn: (db: TenantDb) => Promise<T>): Promise<T> {
  try {
    return await inSpan("db.transaction", { "db.binding": ctx.databaseBinding, "org.id": ctx.orgId, "request.id": ctx.requestId }, () =>
      inCompanyTransaction(ctx.databaseBinding, ctx.orgId, (client) =>
        fn({
          orgId: ctx.orgId,
          query: (sql, params = []) =>
            inSpan("db.query", describeSql(sql), async (span) => {
              const { rows } = await client.query(sql, params);
              span.set({ "db.response.returned_rows": rows.length });
              return rows;
            }),
        }),
      ),
    );
  } catch (error) {
    if (error instanceof RecoverableError) throw error;
    logDatabaseError(ctx.orgId, ctx.requestId, error);
    throw new DatabaseUnavailableError(error);
  }
}

// ---------------------------------------------------------------------------
// The tenants table: where each company's data lives. Always read from the
// SHARED database, under row-level security, as the company itself.

/** Where one company's data lives. */
export interface Placement {
  tier: Tier;
  databaseBinding: string;
}

/**
 * The company's placement, or null if it has none, or none this Worker can
 * use. Null means "refuse the request": never fall back to the shared
 * database, or an enterprise company's writes could land there.
 * Throws DatabaseUnavailableError if the shared database didn't answer.
 */
export async function findPlacement(orgId: string, requestId?: string): Promise<Placement | null> {
  let row: { tier: string; database_binding: string } | undefined;
  try {
    row = await inSpan("db.find_placement", { "db.binding": SHARED_BINDING, "org.id": orgId, "request.id": requestId }, () =>
      inCompanyTransaction(SHARED_BINDING, orgId, async (client) => {
        const { rows } = await client.query<{ tier: string; database_binding: string }>(
          "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
          [orgId],
        );
        return rows[0];
      }),
    );
  } catch (error) {
    logDatabaseError(orgId, requestId, error);
    throw new DatabaseUnavailableError(error);
  }
  if (!row) return null;
  const tier = row.tier === "shared" || row.tier === "enterprise" ? row.tier : null;
  // The table's CHECKs make these impossible; check anyway, because a wrong
  // answer here sends a company's queries to the wrong database.
  if (!tier || !DATABASE_BINDING_PATTERN.test(row.database_binding) || !hasDatabaseBinding(row.database_binding)) {
    logLine("error", "placement_unusable", { orgId, requestId });
    return null;
  }
  return { tier, databaseBinding: row.database_binding };
}

/**
 * Puts a NEW company on the shared tier. Called once, when Better Auth
 * creates the company. The connector may insert only org_id (migration
 * 0007), so the row is always shared; moving a company to its own database
 * is the owner's job (npm run tenant:register). Safe to run twice.
 */
export async function registerSharedTenant(orgId: string): Promise<void> {
  await inCompanyTransaction(SHARED_BINDING, orgId, (client) =>
    client.query("INSERT INTO tenants (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING", [orgId]),
  );
}
