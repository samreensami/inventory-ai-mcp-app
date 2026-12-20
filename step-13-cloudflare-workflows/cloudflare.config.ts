// The Worker's configuration for the Cloudflare CLI (cf) and the Cloudflare
// Vite plugin. Converted from step 7's wrangler.jsonc with `cf migrate`.
// It is committed, so it holds IDs and names only: never a connection string
// or a secret.
import { bindings, defineConfig, exports, triggers } from "cf/config";
// Imported (not named by path) so TypeScript infers the Worker's exports,
// such as `exports.default` in the tests, from the module itself.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    // Each step deploys as its own Worker, so earlier steps stay live while they are graded.
    name: "learn-mcp-step-13",
    entrypoint,
    // The day step 13 was created, in UTC (AGENTS.md). No nodejs_compat flag:
    // Node.js compatibility is on by default for dates from 2026-08-04.
    compatibilityDate: "2026-12-19",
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
      SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-13-sales-report" }),
    },
    env: {
      // The public URL of the deployed Worker: Better Auth's base URL, the OAuth
      // issuer, and (with /mcp) the audience every access token must carry.
      // .dev.vars overrides it with http://localhost:8787 for `npm run dev`.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-13.techbitz-ai-solutions.workers.dev"),
      // Signs sessions and the OAuth flow. Declared here so deploys check it is set;
      // the value is set with `npx cf workers secrets update BETTER_AUTH_SECRET`
      // (run in your own terminal) and locally in .dev.vars, never here.
      BETTER_AUTH_SECRET: bindings.secret(),

      // Better Auth's database: users, sessions, companies, members and OAuth
      // clients. Auth data only; business data never goes in D1. Its own
      // database per step, so step 13's migrations can never touch another step.
      // Its schema is in migrations/, the default --dir of `cf d1 migrations apply`.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-13-auth",
        id: "ec21611f-175e-4fbf-aed0-fa940a87d488",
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
        // SHARED WITH STEPS 11 AND 12 ON PURPOSE: learn-mcp-step-11-db, on the
        // shared project's step-11 branch. The account is at its limit of 10
        // Hyperdrive configs and the Neon project at 10 branches, so step 13 gets
        // no step-13 branch or config. Any Neon migration it adds must be
        // additive so deployed steps 11 and 12 keep working. See NOTES.md
        // ("Neon and Hyperdrive: step 13 reuses step 11's branch").
        id: "e38d2071e554435080b9d8e877da6886",
      }),
      // Northwind Retail, the enterprise tier: its OWN Neon project
      // (stockroom-tenant-northwind) as stockroom_connector, caching off. The
      // tenant router (src/db/tenant.ts) sends Northwind's queries here because
      // its row in the tenants table names this binding.
      // Locally: CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_TENANT_NORTHWIND.
      HYPERDRIVE_TENANT_NORTHWIND: bindings.hyperdrive({
        // SHARED WITH STEPS 10 TO 12 ON PURPOSE: learn-mcp-step-10-tenant-northwind,
        // which points at Northwind's step-10 branch (the branch in this step's
        // .dev.vars.tenant-northwind). No free Hyperdrive slot, so step 13 reuses
        // it; any migration it adds lands on that branch too and must stay
        // additive so deployed steps 10 to 12 keep working. See NOTES.md.
        id: "311e2d76d33949f4a706c82828513705",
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
        // learn-mcp-step-13-config
        id: "abd032d1d5014585b29686aec6658630",
      }),

      // Step 12: the producer side of the order-import queue. bulk_import_orders
      // sends batches of 50 CSV rows here, each in the tenant envelope, and
      // answers straight away; the queue() handler below writes them to Neon.
      // Only src/imports/queue.ts touches it. Step 13 has its OWN queues (the
      // step number in the name), so it never takes step 12's messages.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-13-order-imports" }),

      // Step 13: starts and drives sales report runs. Only src/reports/runner.ts
      // touches it; tools first check the run belongs to the caller's company.
      SALES_REPORT: bindings.workflow({
        name: "learn-mcp-step-13-sales-report",
        worker: "learn-mcp-step-13",
        exportName: "SalesReportWorkflow",
      }),
    },
    // Step 12: the consumer side. The SAME Worker that serves /mcp runs
    // queue() in src/index.ts for both queues.
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-13-order-imports",
        // Up to 10 messages (500 rows) per invocation: few enough that one
        // invocation finishes well inside its time limit, enough to save round trips.
        maxBatchSize: 10,
        // A small import shouldn't wait for a full batch.
        maxBatchTimeout: 5,
        // A message that fails 3 more times (4 tries) goes to the dead-letter queue.
        maxRetries: 3,
        // Wait between tries, so a database that is waking up has time to answer.
        retryDelay: 30,
        deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
        // At most 2 invocations at once: imports must not swamp Neon or the
        // Hyperdrive pool that the chat's own tool calls share.
        maxConcurrency: 2,
      }),
      // The dead-letter queue's consumer marks a dead message's rows failed, so
      // the import still finishes (with no consumer, dead messages are kept
      // four days, then deleted, and the import would wait forever).
      triggers.queue({
        name: "learn-mcp-step-13-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 5,
        retryDelay: 60,
        maxConcurrency: 1,
      }),
    ],
  },
});
