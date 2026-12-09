import { env } from "cloudflare:workers";
import pg from "pg";

/**
 * Opens a connection to the business database (Neon) through Hyperdrive,
 * runs `work`, then always closes it.
 *
 * Only src/db/tenant.ts calls this: every query runs inside forTenant(),
 * which sets the company for one transaction. Nothing else opens a
 * connection, so nothing can query without a company set.
 *
 * A new pg Client per request, never one kept at module level: a Worker
 * keeps nothing in memory between requests (book lesson 17.4). That used to
 * cost a full TCP + TLS + auth handshake to Neon on every request; now the
 * client connects to Hyperdrive, which sits in Cloudflare's network, keeps a
 * pool of warm connections to Neon, and hands one over for each transaction.
 *
 * The connection string is Hyperdrive's, made fresh for this Worker. It names
 * the connector role (stockroom_connector), never the owner.
 */
export async function withConnection<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  // If the connection drops while idle, pg emits "error" on the client. With
  // no listener that would crash the request; with one, it is logged and the
  // query in flight fails normally. Only the message: never rows or SQL.
  client.on("error", (error) => console.error("database connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
