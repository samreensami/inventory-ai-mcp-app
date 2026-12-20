// The Worker's configuration for the Cloudflare CLI (cf) and the Cloudflare
// Vite plugin. Converted from step 7's wrangler.jsonc with `cf migrate`.
// Step 14 deploys to a SECOND Cloudflare account (the first is at its free
// limits of 10 D1 databases and 10 Hyperdrive configs, and keeps steps 01 to 13
// live). The cf auth profile bound to this folder picks that account, so every
// ID below is a resource in the second account. See NOTES.md.
// It is committed, so it holds IDs and names only: never a connection string
// or a secret.
import { bindings, defineConfig, exports, triggers } from "cf/config";
// Imported (not named by path) so TypeScript infers the Worker's exports,
// such as `exports.default` in the tests, from the module itself.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    // Each step deploys as its own Worker, so earlier steps stay live while they are graded.
    name: "learn-mcp-step-14",
    entrypoint,
    // The day step 14 was created, in UTC (AGENTS.md). No nodejs_compat flag:
    // Node.js compatibility is on by default for dates from 2026-08-04.
    compatibilityDate: "2026-12-20",
    observability: {
      enabled: true,
    },
    exports: {
      default: exports.worker(),
      // Step 11: one UserState object per user per company (src/state/user-state.ts),
      // on SQLite-backed storage. The Worker reaches its own class through
      // ctx.exports.UserState (the binding the CLI creates for an exported class),
      // only via userStateFor() in src/state/client.ts.
      UserState: exports.durableObject({ storage: "sqlite" }),
      // Step 13: the generate_sales_report Workflow (src/reports/workflow.ts).
      // `name` is its stable identity for instances; the step number keeps it
      // apart from any later step's copy.
      SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-14-sales-report" }),
    },
    env: {
      // The public URL of the deployed Worker: Better Auth's base URL, the OAuth
      // issuer, and (with /mcp) the audience every access token must carry.
      // .dev.vars overrides it with http://localhost:8787 for `npm run dev`.
      // The second account's own workers.dev subdomain.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-14.techbitz-ai-solutions-2.workers.dev"),
      // Signs sessions and the OAuth flow. Declared here so deploys check it is set;
      // the value is set with `npx cf workers secrets update BETTER_AUTH_SECRET`
      // (run in your own terminal) and locally in .dev.vars, never here.
      BETTER_AUTH_SECRET: bindings.secret(),

      // Better Auth's database: users, sessions, companies, members and OAuth
      // clients. Auth data only; business data never goes in D1. Its own
      // database per step, so step 14's migrations can never touch another step.
      // A NEW database in the second account, so step 14 has its own users,
      // companies and signing keys (encrypted with its own BETTER_AUTH_SECRET).
      // Its schema is in migrations/, the default --dir of `cf d1 migrations apply`.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-14-auth",
        id: "db894bf0-468b-4ee8-9742-a6907773369a",
      }),

      // Business data (the sales) lives in Neon Postgres, reached through
      // Hyperdrive, which pools connections close to the database. The config
      // points at the step-11 (production) branch as stockroom_connector, the
      // least-privilege role, over Neon's DIRECT host (Hyperdrive does the
      // pooling), with query caching OFF: a cache keyed on query text can't see
      // the company set in the transaction. It holds the password, so it is
      // created by scripts/create-hyperdrive.ts and only its ID lives here.
      //
      // Locally, `npm run dev` and the tests skip Hyperdrive and connect
      // directly to the string in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // (your dev branch, as the connector; see .dev.vars.example).
      HYPERDRIVE: bindings.hyperdrive({
        // learn-mcp-step-14-db, a NEW config in the second account that points at
        // the SAME Neon branch as steps 11 to 13 (the shared project's step-11
        // branch, which is at 10 of 10 branches), with the same connector string
        // (.dev.vars.step-14), so no password was reset. Any Neon migration step
        // 14 adds must stay additive so deployed steps 11 to 13 keep working.
        // See NOTES.md ("Second Cloudflare account").
        id: "107fa08ce6864eca871048feb002f94f",
      }),
      // Northwind Retail, the enterprise tier: its OWN Neon project
      // (stockroom-tenant-northwind) as stockroom_connector, caching off. The
      // tenant router (src/db/tenant.ts) sends Northwind's queries here because
      // its row in the tenants table names this binding.
      // Locally: CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_TENANT_NORTHWIND.
      HYPERDRIVE_TENANT_NORTHWIND: bindings.hyperdrive({
        // learn-mcp-step-14-tenant-northwind, a NEW config in the second account
        // that points at Northwind's step-10 branch (the branch in this step's
        // .dev.vars.tenant-northwind, same connector string, no password reset),
        // shared with deployed steps 10 to 13, so migrations must stay additive.
        id: "04dc28a363154f4dafec220680f0ec10",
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
        // learn-mcp-step-14-config
        id: "f859cc1db349414699303b23abd18136",
      }),

      // Step 12: the producer side of the order-import queue. bulk_import_orders
      // sends batches of 50 CSV rows here, each in the tenant envelope, and
      // answers straight away; the queue() handler below writes them to Neon.
      // Only src/imports/queue.ts touches it. Step 14 has its OWN queues (the
      // step number in the name, in the second account), so it never takes
      // step 12's or 13's messages.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-14-order-imports" }),

      // Step 13: starts and drives sales report runs. Only src/reports/runner.ts
      // touches it; tools first check the run belongs to the caller's company.
      SALES_REPORT: bindings.workflow({
        name: "learn-mcp-step-14-sales-report",
        worker: "learn-mcp-step-14",
        exportName: "SalesReportWorkflow",
      }),
    },
    // Step 12: the consumer side. The SAME Worker that serves /mcp runs
    // queue() in src/index.ts for both queues.
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-14-order-imports",
        // Up to 10 messages (500 rows) per invocation: few enough that one
        // invocation finishes well inside its time limit, enough to save round trips.
        maxBatchSize: 10,
        // A small import shouldn't wait for a full batch.
        maxBatchTimeout: 5,
        // A message that fails 3 more times (4 tries) goes to the dead-letter queue.
        maxRetries: 3,
        // Wait between tries, so a database that is waking up has time to answer.
        retryDelay: 30,
        deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
        // At most 2 invocations at once: imports must not swamp Neon or the
        // Hyperdrive pool that the chat's own tool calls share.
        maxConcurrency: 2,
      }),
      // The dead-letter queue's consumer marks a dead message's rows failed, so
      // the import still finishes (with no consumer, dead messages are kept
      // four days, then deleted, and the import would wait forever).
      triggers.queue({
        name: "learn-mcp-step-14-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 5,
        retryDelay: 60,
        maxConcurrency: 1,
      }),
    ],
  },
});
