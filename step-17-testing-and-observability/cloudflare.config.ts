// The Worker's configuration for the Cloudflare CLI (cf) and the Cloudflare
// Vite plugin. Converted from step 7's wrangler.jsonc with `cf migrate`.
// Steps 14 to 17 deploy to a SECOND Cloudflare account (the first is at its free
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
    name: "learn-mcp-step-17",
    entrypoint,
    // Step 17 was created on 2026-12-24 (UTC), but the pinned Workers runtime that
    // runs the tests supports dates only up to 2026-12-22. No nodejs_compat flag:
    // Node.js compatibility is on by default for dates from 2026-08-04.
    compatibilityDate: "2026-12-22",
    // Step 17: what to look at when something breaks (OBSERVABILITY.md).
    observability: {
      enabled: true,
      // Sign-in, consent and invitation links carry codes and IDs after the
      // "?", so that part of every address is left out of logs and traces.
      redactQueryString: true,
      // Every request, while traffic is small. If the daily allowance runs
      // short, lower the traces' rate first: the logs hold the audit lines.
      logs: { enabled: true, headSamplingRate: 1 },
      // Off unless asked for: "enabled" above turns on the logs only.
      traces: { enabled: true, headSamplingRate: 1 },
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
      SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-17-sales-report" }),
    },
    env: {
      // The public URL of the deployed Worker: Better Auth's base URL, the OAuth
      // issuer, and (with /mcp) the audience every access token must carry.
      // .dev.vars overrides it with http://localhost:8787 for `npm run dev`.
      // The second account's own workers.dev subdomain.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.techbitz-ai-solutions-2.workers.dev"),
      // Signs sessions and the OAuth flow. Declared here so deploys check it is set;
      // the value is set with `npx cf workers secrets update BETTER_AUTH_SECRET`
      // (run in your own terminal) and locally in .dev.vars, never here.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Step 16: seals the confirmations of risky actions (src/confirm/confirm.ts).
      // Its own key, set the same way: `npx cf workers secrets update CONFIRMATION_KEY`.
      CONFIRMATION_KEY: bindings.secret(),

      // Better Auth's database: users, sessions, companies, members and OAuth
      // clients. Auth data only; business data never goes in D1. Its own
      // database per step, so step 17's migrations can never touch another step.
      // A NEW database in the second account, so step 17 has its own users,
      // companies and signing keys (encrypted with its own BETTER_AUTH_SECRET).
      // Its schema is in migrations/, the default --dir of `cf d1 migrations apply`.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-17-auth",
        id: "4010e2f0-f6d0-43ea-b416-98c8b72ad4bd",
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
        // REUSED from step 14: learn-mcp-step-14-db, in the same second account.
        // It points at the shared project's step-11 branch (Neon is at 10 of 10
        // branches) as stockroom_connector, caching off. Steps 11 to 17 share
        // that branch, so any Neon migration step 17 adds must stay additive.
        // See NOTES.md ("Step 17 setup").
        id: "107fa08ce6864eca871048feb002f94f",
      }),
      // Northwind Retail, the enterprise tier: its OWN Neon project
      // (stockroom-tenant-northwind) as stockroom_connector, caching off. The
      // tenant router (src/db/tenant.ts) sends Northwind's queries here because
      // its row in the tenants table names this binding.
      // Locally: CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_TENANT_NORTHWIND.
      HYPERDRIVE_TENANT_NORTHWIND: bindings.hyperdrive({
        // REUSED from step 14: learn-mcp-step-14-tenant-northwind, pointing at
        // Northwind's step-10 branch, shared with steps 10 to 17, so migrations
        // must stay additive.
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
        // learn-mcp-step-17-config
        id: "ebf90c0441734413beb8281c4c5cf463",
      }),

      // Step 12: the producer side of the order-import queue. bulk_import_orders
      // sends batches of 50 CSV rows here, each in the tenant envelope, and
      // answers straight away; the queue() handler below writes them to Neon.
      // Only src/imports/queue.ts touches it. Step 17 has its OWN queues (the
      // step number in the name, in the second account), so it never takes
      // messages from steps 12 to 16.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-17-order-imports" }),

      // Step 13: starts and drives sales report runs. Only src/reports/runner.ts
      // touches it; tools first check the run belongs to the caller's company.
      SALES_REPORT: bindings.workflow({
        name: "learn-mcp-step-17-sales-report",
        worker: "learn-mcp-step-17",
        exportName: "SalesReportWorkflow",
      }),
    },
    // Step 12: the consumer side. The SAME Worker that serves /mcp runs
    // queue() in src/index.ts for both queues.
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-17-order-imports",
        // Up to 10 messages (500 rows) per invocation: few enough that one
        // invocation finishes well inside its time limit, enough to save round trips.
        maxBatchSize: 10,
        // A small import shouldn't wait for a full batch.
        maxBatchTimeout: 5,
        // A message that fails 3 more times (4 tries) goes to the dead-letter queue.
        maxRetries: 3,
        // Wait between tries, so a database that is waking up has time to answer.
        retryDelay: 30,
        deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
        // At most 2 invocations at once: imports must not swamp Neon or the
        // Hyperdrive pool that the chat's own tool calls share.
        maxConcurrency: 2,
      }),
      // The dead-letter queue's consumer marks a dead message's rows failed, so
      // the import still finishes (with no consumer, dead messages are kept
      // four days, then deleted, and the import would wait forever).
      triggers.queue({
        name: "learn-mcp-step-17-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 5,
        retryDelay: 60,
        maxConcurrency: 1,
      }),
    ],
  },
});
