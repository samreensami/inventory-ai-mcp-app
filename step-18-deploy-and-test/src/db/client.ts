import { logLine } from "../log";
import { inSpan } from "../trace";
import { env } from "cloudflare:workers";
import pg from "pg";

/**
 * The Hyperdrive bindings a company's data may live behind:
 *   HYPERDRIVE                 the shared database (shared tier)
 *   HYPERDRIVE_TENANT_<SLUG>   one enterprise company's own Neon project
 * The same pattern is a CHECK on tenants.database_binding (migration 0007).
 */
export const DATABASE_BINDING_PATTERN = /^HYPERDRIVE(_TENANT_[A-Z0-9]+)?$/;

/** The shared database's binding: where the tenants table is always read. */
export const SHARED_BINDING = "HYPERDRIVE";

function isHyperdrive(value: unknown): value is Hyperdrive {
  return typeof value === "object" && value !== null && typeof (value as { connectionString?: unknown }).connectionString === "string";
}

/**
 * The tenant router's last check: turns a binding NAME into the binding, or
 * refuses. Only a name of the right shape that this Worker really has: a
 * typo in the tenants table, or a binding that was removed from
 * cloudflare.config.ts, fails closed instead of falling back to another database.
 */
export function hyperdriveFor(binding: string): Hyperdrive {
  if (!DATABASE_BINDING_PATTERN.test(binding)) throw new Error(`"${binding}" is not a database binding name.`);
  const candidate: unknown = (env as unknown as Record<string, unknown>)[binding];
  if (!isHyperdrive(candidate)) throw new Error(`This Worker has no Hyperdrive binding named ${binding}.`);
  return candidate;
}

/** True if `binding` is a valid name AND this Worker has it. */
export function hasDatabaseBinding(binding: string): boolean {
  try {
    hyperdriveFor(binding);
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens a connection to one business database (Neon) through its Hyperdrive
 * binding, runs `work`, then always closes it.
 *
 * Only src/db/tenant.ts calls this: every query runs inside forTenant() or
 * the tenant lookups next to it, which set the company for one transaction.
 * Nothing else opens a connection, so nothing can query without a company set.
 *
 * A new pg Client per request, never one kept at module level: a Worker
 * keeps nothing in memory between requests (book lesson 17.4). Hyperdrive
 * keeps the pool of warm connections to Neon instead.
 *
 * The connection string is Hyperdrive's, made fresh for this Worker. It names
 * the connector role (stockroom_connector), never the owner.
 */
export async function withConnection<T>(binding: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: hyperdriveFor(binding).connectionString });
  // If the connection drops while idle, pg emits "error" on the client. With
  // no listener that would crash the request; with one, it is logged and the
  // query in flight fails normally. Only the message: never rows or SQL.
  client.on("error", (error) => logLine("error", "database_connection_dropped", { binding }, error));
  // Its own span: slow here means no free connection or a sleeping database,
  // slow in db.query means the query itself.
  await inSpan("db.connect", { "db.binding": binding }, () => client.connect());
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
