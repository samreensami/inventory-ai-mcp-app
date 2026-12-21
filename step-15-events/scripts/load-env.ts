// Shared by the Node scripts (migrate, seed): reads the database URL from a
// git-ignored env file and reads the migration files from disk.
//
// The URL is a secret: these scripts never print it, not even in an error.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { MigrationFile } from "./migration-runner.ts";

export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");

/**
 * The database URL from `--env-file <file>` (default .dev.vars, which points
 * at your dev branch). A different branch gets its own git-ignored file, so
 * its URL never has to be typed on a command line or pasted into chat.
 */
export function databaseUrl(argv: string[]): { url: string; envFile: string } {
  const flag = argv.indexOf("--env-file");
  const envFile = flag >= 0 ? argv[flag + 1] : ".dev.vars";
  if (!envFile) throw new Error("--env-file needs a file name.");
  // Read the file ourselves rather than load it into process.env, so the URL
  // always comes from THIS file and never leaks into child processes.
  const url = parseEnv(readFileSync(envFile, "utf8")).DATABASE_URL;
  if (!url || url.includes("replace-me")) {
    throw new Error(`DATABASE_URL is missing from ${envFile}. Add your Neon branch's connection string there.`);
  }
  return { url, envFile };
}

export function readMigrationFiles(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}
