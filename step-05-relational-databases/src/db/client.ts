import { env } from "cloudflare:workers";
import pg from "pg";

/**
 * Runs `work` with a fresh connection to the business database (Neon), then
 * always closes it.
 *
 * A new connection per request, never one kept at module level: a Worker
 * keeps nothing in memory between requests (book lesson 17.4), and a TCP
 * connection can't be shared between requests anyway. Opening one costs a
 * few round trips to Neon; step 6 puts Hyperdrive in front, which pools
 * connections for us, and only the connection string here changes.
 *
 * Only the files in src/sales/ call this. Tools ask those files for answers
 * and never see SQL or the driver.
 */
export async function withClient<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  // If Neon drops the connection while it is idle, pg emits "error" on the
  // client. With no listener that would be an unhandled error and crash the
  // request; with one, it is logged and the query in flight fails normally.
  client.on("error", (error) => console.error("database connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Thrown by src/sales/ when the database can't answer. The message is safe to
 * show the model: it never includes SQL, the connection string or a stack.
 */
export class DatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The sales database did not respond.", { cause });
  }
}
