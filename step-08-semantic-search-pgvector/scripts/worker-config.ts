// Reads the Hyperdrive binding names from cloudflare.config.ts, for the Node
// scripts (dev.ts, tenant-register.ts). A plain text match keeps the scripts
// from loading the config module, which imports cf's packages.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function hyperdriveBindings(): string[] {
  const config = readFileSync(join(import.meta.dirname, "..", "cloudflare.config.ts"), "utf8");
  return [...config.matchAll(/\b(HYPERDRIVE(?:_TENANT_[A-Z0-9]+)?)\s*:\s*bindings\.hyperdrive\(/g)].map((m) => m[1]!);
}
