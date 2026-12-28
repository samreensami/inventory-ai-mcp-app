// Every name and ID that differs between staging and production, in one place
// (plan.md). cloudflare.config.ts, the scripts and test/environments.test.ts all
// read this table, so the two environments can't drift apart or share a resource.
// It is committed: names and IDs only, never a connection string or a secret.

export interface Environment {
  worker: string;
  /** The public address: Better Auth's base URL, and (with /mcp) what every access token is for. */
  url: string;
  /** Custom domains for this environment. A new domain changes `url` too, so everyone has to connect again. */
  domains: string[];
  authDb: { name: string; id: string | null };
  config: { name: string; id: string | null };
  importQueue: string;
  importDlq: string;
  reportWorkflow: string;
  hyperdrive: { name: string; id: string | null };
  hyperdriveNorthwind: { name: string; id: string | null };
  /** The git-ignored files the Node scripts read this environment's Neon databases from. */
  envFiles: { shared: string; northwind: string };
}

const SUBDOMAIN = "techbitz-ai-solutions-2.workers.dev";

export const ENVIRONMENTS: Record<"staging" | "production", Environment> = {
  staging: {
    worker: "learn-mcp-step-18-staging",
    url: `https://learn-mcp-step-18-staging.${SUBDOMAIN}`,
    domains: [],
    // null: not created yet. Building staging stops until every ID is filled in.
    authDb: { name: "learn-mcp-step-18-staging-auth", id: "d7533d77-24af-47d1-9e58-7a4241ecbd35" },
    config: { name: "learn-mcp-step-18-staging-config", id: "c84c18bc9359440fa5bb741c57ebde38" },
    importQueue: "learn-mcp-step-18-staging-order-imports",
    importDlq: "learn-mcp-step-18-staging-order-imports-dlq",
    reportWorkflow: "learn-mcp-step-18-staging-sales-report",
    // Two Neon projects of staging's own: stockroom-staging and stockroom-staging-northwind.
    hyperdrive: { name: "learn-mcp-step-18-staging-db", id: "44466c5f2ca74c0096d08129a1513e91" },
    hyperdriveNorthwind: { name: "learn-mcp-step-18-staging-tenant-northwind", id: "15c7281fb3bd4e15a93928713255476f" },
    // Not .dev.vars.staging: cf loads that file by itself for `cf dev --mode staging`.
    envFiles: { shared: ".dev.vars.step-18-staging", northwind: ".dev.vars.tenant-northwind-staging" },
  },
  production: {
    worker: "learn-mcp-step-18",
    url: `https://learn-mcp-step-18.${SUBDOMAIN}`,
    // No domain yet (plan.md, decision 3).
    domains: [],
    authDb: { name: "learn-mcp-step-18-auth", id: "b39346cb-8be2-475a-a22d-256c534ac54e" },
    config: { name: "learn-mcp-step-18-config", id: "eb207bc999cb4152a7f71527f2aa1c03" },
    importQueue: "learn-mcp-step-18-order-imports",
    importDlq: "learn-mcp-step-18-order-imports-dlq",
    reportWorkflow: "learn-mcp-step-18-sales-report",
    // REUSED from step 14: the shared project's step-11 branch and Northwind's
    // step-10 branch, both also used by earlier live steps, so production's Neon
    // migrations may only add things (plan.md, decision 2).
    hyperdrive: { name: "learn-mcp-step-14-db", id: "107fa08ce6864eca871048feb002f94f" },
    hyperdriveNorthwind: { name: "learn-mcp-step-14-tenant-northwind", id: "04dc28a363154f4dafec220680f0ec10" },
    envFiles: { shared: ".dev.vars.step-18", northwind: ".dev.vars.tenant-northwind" },
  },
};

export type EnvironmentName = keyof typeof ENVIRONMENTS;

/**
 * The environment a cf mode builds. "development" (npm run dev) and "test" run
 * on local copies of everything, so they use production's names and never reach
 * it. cf's own API commands pass no mode. Any other word is a mistake.
 */
export function environmentFor(mode: string | undefined): Environment {
  if (mode === "staging") return ENVIRONMENTS.staging;
  if (mode === undefined || mode === "production" || mode === "development" || mode === "test") return ENVIRONMENTS.production;
  throw new Error(`Unknown mode "${mode}". Use staging or production.`);
}

/** A resource's ID, or a clear stop if it hasn't been created yet. */
export function idOf(resource: { name: string; id: string | null }): string {
  if (!resource.id) throw new Error(`${resource.name} has no ID in environments.ts. Create it first, then add its ID there.`);
  return resource.id;
}
