import { env } from "cloudflare:workers";
import pg from "pg";
import { vi } from "vitest";

// Test-only faults: a database, a queue or Workers AI that stops answering.
//
// The database faults hit only the Worker's own role (stockroom_connector).
// The tests' owner connection keeps working, so a test can look at what was
// really saved WHILE the Worker's database is down.
// Undo them all with vi.restoreAllMocks() and the function replaceBinding returns.

const WORKER_ROLE = "stockroom_connector";

// pg's own types overload query() many times; these are the only shapes src/db uses.
interface Client {
  user?: string;
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<unknown>;
}
const proto = pg.Client.prototype as unknown as Client;

/**
 * The Worker can't open a connection any more, after `allowed` more that work.
 * Every /mcp request opens one to find the company's database before the tool
 * runs, so allow 1 to make the TOOL's own connection the one that fails.
 */
export function databaseDown(allowed = 0): { refused: () => number } {
  const real = proto.connect;
  let left = allowed;
  let refused = 0;
  vi.spyOn(proto, "connect").mockImplementation(async function (this: Client) {
    if (this.user !== WORKER_ROLE || left-- > 0) return real.call(this);
    refused++;
    throw new Error("connect ECONNREFUSED (simulated outage)");
  });
  return { refused: () => refused };
}

/**
 * The connection drops while the answer to the first COMMIT that follows a
 * new order is on its way: the order IS saved, and the Worker can't know it.
 */
export function commitAnswerLost(): { lost: () => boolean } {
  const real = proto.query;
  const wrote = new WeakSet<Client>();
  let lost = false;
  vi.spyOn(proto, "query").mockImplementation(async function (this: Client, sql: string, params?: unknown[]) {
    const result = await real.call(this, sql, params);
    if (this.user === WORKER_ROLE && /INSERT INTO orders\b/i.test(String(sql))) wrote.add(this);
    if (!lost && sql === "COMMIT" && wrote.has(this)) {
      lost = true;
      throw new Error("Connection terminated unexpectedly (simulated)");
    }
    return result;
  });
  return { lost: () => lost };
}

/** Swaps one binding for a fake; returns the function that puts the real one back. */
export function replaceBinding(name: string, fake: unknown): () => void {
  const bindings = env as unknown as Record<string, unknown>;
  const real = bindings[name];
  bindings[name] = fake;
  return () => {
    bindings[name] = real;
  };
}
