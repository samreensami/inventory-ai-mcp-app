// The Worker's configuration for the Cloudflare CLI (cf) and the Cloudflare
// Vite plugin. Converted from step 7's wrangler.jsonc with `cf migrate`.
// It is committed, so it holds IDs and names only: never a connection string
// or a secret.
import { bindings, defineConfig } from "cf/config";
// Imported (not named by path) so TypeScript infers the Worker's exports,
// such as `exports.default` in the tests, from the module itself.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    // Each step deploys as its own Worker, so earlier steps stay live while they are graded.
    name: "learn-mcp-step-09",
    entrypoint,
    // Kept at 2026-12-04, the date steps 3 to 7 use (my choice for this step;
    // AGENTS.md would use the day the step was created). No nodejs_compat flag:
    // Node.js compatibility is on by default for dates from 2026-08-04.
    compatibilityDate: "2026-12-04",
    observability: {
      enabled: true,
    },
    env: {
      // The public URL of the deployed Worker: Better Auth's base URL, the OAuth
      // issuer, and (with /mcp) the audience every access token must carry.
      // .dev.vars overrides it with http://localhost:8787 for `npm run dev`.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-09.techbitz-ai-solutions.workers.dev"),
      // Signs sessions and the OAuth flow. Declared here so deploys check it is set;
      // the value is set with `npx cf workers secrets update BETTER_AUTH_SECRET`
      // (run in your own terminal) and locally in .dev.vars, never here.
      BETTER_AUTH_SECRET: bindings.secret(),

      // Better Auth's database: users, sessions, companies, members and OAuth
      // clients. Auth data only; business data never goes in D1. Its own
      // database per step, so step 9's migrations can never touch another step.
      // Its schema is in migrations/, the default --dir of `cf d1 migrations apply`.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-09-auth",
        id: "69049896-9dca-4886-88ee-ccab4e04f7f5",
      }),

      // Business data (the sales) lives in Neon Postgres, reached through
      // Hyperdrive, which pools connections close to the database. The config
      // points at the step-09 (production) branch as stockroom_connector, the
      // least-privilege role, over Neon's DIRECT host (Hyperdrive does the
      // pooling), with query caching OFF: a cache keyed on query text can't see
      // the company set in the transaction. It holds the password, so it is
      // created by scripts/create-hyperdrive.ts and only its ID lives here.
      //
      // Locally, `npm run dev` and the tests skip Hyperdrive and connect
      // directly to the string in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // (your dev branch, as the connector; see .dev.vars.example).
      HYPERDRIVE: bindings.hyperdrive({
        // learn-mcp-step-09-db, for the step-09 branch (step 8 keeps its own config).
        // TODO: the ID from `npm run hyperdrive:create` (you run it). Until then this
        // placeholder makes a deploy fail rather than use step 8's database.
        id: "00000000000000000000000000000000",
      }),
      // Northwind Retail, the enterprise tier: its OWN Neon project
      // (stockroom-tenant-northwind, branch step-09) as stockroom_connector,
      // caching off. The tenant router (src/db/tenant.ts) sends Northwind's
      // queries here because its row in the tenants table names this binding.
      // Locally: CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_TENANT_NORTHWIND.
      HYPERDRIVE_TENANT_NORTHWIND: bindings.hyperdrive({
        // learn-mcp-step-09-tenant-northwind
        // TODO: the ID from `npm run hyperdrive:create -- --env-file .dev.vars.tenant-northwind --name learn-mcp-step-09-tenant-northwind`.
        id: "00000000000000000000000000000001",
      }),

      // Workers AI, for embeddings (step 8): bge-m3 turns a question or a new
      // policy rule into 1,024 numbers (src/search/embed.ts). The binding
      // needs no token; Workers AI runs at Cloudflare, so even `npm run dev`
      // calls the real model, and the tests use a test embedder instead.
      AI: bindings.ai(),

      // Per-company settings, cached (TENANCY.md section 6). Neon is the source of
      // truth; KV only saves a database round trip. Every key starts with the
      // company (org:<orgId>:settings), built only by tenantKey().
      CONFIG: bindings.kv({
        // learn-mcp-step-09-config
        id: "8374d2b54db445118dac8b025f2c82b6",
      }),
    },
  },
});
