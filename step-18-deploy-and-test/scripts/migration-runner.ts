// The migration runner's core: applies numbered SQL files to a Postgres
// database, in order, each exactly once.
//
// It takes the files as plain data and a connected pg client, and it uses no
// Node-only API, so the same code runs in two places: the `npm run
// db:migrate` command (scripts/migrate.ts, in Node) and the tests (in the
// Workers runtime), which check that a second run applies nothing and that an
// edited migration is refused.
//
// Why our own runner and not a library: it is about 80 lines you can read in
// one sitting, it adds no dependency, and later steps run it per Neon branch
// (step 6) and per tenant database (step 7).
import type { ClientBase } from "pg";

export interface MigrationFile {
  /** The file name, such as 0002_first_normal_form.sql. Files apply in name order. */
  name: string;
  sql: string;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/** File names must start with a number, so their order is obvious: 0001_..., 0002_... */
const NAME_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * A fixed number every run locks on, so two runs at the same time (two
 * terminals, or CI and you) can't both apply the same file. It is a
 * transaction-level lock, which also works through Neon's connection pooler.
 */
const LOCK_KEY = 5_005_005;

async function sha256(text: string): Promise<string> {
  // Web Crypto exists in both Node and the Workers runtime.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function runMigrations(
  client: ClientBase,
  files: MigrationFile[],
  log: (line: string) => void = () => {},
): Promise<MigrationResult> {
  for (const file of files) {
    if (!NAME_PATTERN.test(file.name)) {
      throw new Error(`Migration file name "${file.name}" must look like 0001_short_name.sql.`);
    }
  }
  const ordered = [...files].sort((a, b) => a.name.localeCompare(b.name));

  // The record of what has run. IF NOT EXISTS makes this safe to repeat.
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const result: MigrationResult = { applied: [], skipped: [] };

  for (const file of ordered) {
    const checksum = await sha256(file.sql);

    // Each file runs in its own transaction: it applies completely or not at
    // all, and its row in schema_migrations is written in the same transaction.
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
      const { rows } = await client.query<{ checksum: string }>(
        "SELECT checksum FROM schema_migrations WHERE name = $1",
        [file.name],
      );

      if (rows[0]) {
        // Already applied. If the file changed since, databases that ran the
        // old version and databases that run the new one would differ, so stop.
        if (rows[0].checksum !== checksum) {
          throw new Error(
            `${file.name} was changed after it was applied. Never edit an applied migration: ` +
              "undo the edit and put the change in a new, higher-numbered file.",
          );
        }
        await client.query("COMMIT");
        result.skipped.push(file.name);
        continue;
      }

      // No parameters, so pg sends the file as one simple query, which may
      // hold many statements. (A file must not contain its own BEGIN/COMMIT.)
      await client.query(file.sql);
      await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file.name, checksum]);
      await client.query("COMMIT");
      result.applied.push(file.name);
      log(`applied ${file.name}`);
    } catch (error) {
      await client.query("ROLLBACK");
      log(`FAILED ${file.name}; nothing from this file was applied, and later files were not run.`);
      throw error;
    }
  }

  return result;
}
