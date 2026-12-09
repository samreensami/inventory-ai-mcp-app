import type { TenantContext } from "../tenant/context";
import { withConnection } from "./client";

// The ONE place that opens a transaction and sets the company (book lessons
// 19.8 and 19.9). Every tool's queries run through forTenant().

/**
 * What forTenant needs from the tenant context (src/tenant/context.ts): the
 * company, and the request ID for log lines when this request has one.
 * Tools pass their whole context; tests may pass just { orgId }.
 */
export type TenantScope = Pick<TenantContext, "orgId"> & Partial<Pick<TenantContext, "requestId">>;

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
 * Runs `fn` in one transaction for one company:
 *
 *   BEGIN
 *   SELECT set_config('app.tenant_id', $1, true)   -- true: this transaction only
 *   ...the tool's queries...
 *   COMMIT                                          -- or ROLLBACK on any error
 *
 * `true` (is_local) is the whole point: Hyperdrive and Neon's pooler hand the
 * same server connection to many requests, one transaction at a time. A
 * session-wide SET would still be there for the next request, possibly
 * another company's. A transaction-local setting ends at COMMIT or ROLLBACK.
 *
 * The company is a parameter ($1), never pasted into the SQL text.
 */
export async function forTenant<T>(ctx: TenantScope, fn:(db: TenantDb) => Promise<T>): Promise<T> {
  // Fail closed: an empty company would match no rows anyway, but say so
  // loudly instead of returning an empty answer that looks like "no sales".
  if (!ctx.orgId) throw new Error("forTenant needs a company from the verified token.");

  try {
    return await withConnection(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
        const db: TenantDb = {
          orgId: ctx.orgId,
          query: async (sql, params = []) => (await client.query(sql, params)).rows,
        };
        const result = await fn(db);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof RecoverableError) throw error;
    // Log the message only: pg puts row values in error.detail, and rows
    // never go in logs (book lesson 19.10).
    // Log fields start with the company (AGENTS.md, Names), plus the request ID.
    console.error(
      `org:${ctx.orgId} request:${ctx.requestId ?? "-"} database error:`,
      error instanceof Error ? error.message : String(error),
    );
    throw new DatabaseUnavailableError(error);
  }
}
