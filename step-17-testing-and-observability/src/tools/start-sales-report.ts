import { logLine } from "../log";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { forTenant } from "../db/tenant";
import { endRun, recordRun } from "../reports/store";
import { startRun } from "../reports/runner";
import { checkWriteLimit } from "../state/client";
import { hasScope, requireTenant } from "../tenant/context";
import { envelopeFor } from "../tenant/names";
import { missingScope, outage } from "./errors";

// Step 13: starts a generate_sales_report Workflow run and answers at once
// with its run ID. The Workflow does the work (src/reports/workflow.ts);
// get_report_status reports on it, approve_report lets an admin publish it.

const inputSchema = z.strictObject({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("A calendar year, e.g. 2026. Leave it out for the last 12 months, up to and including this month."),
});

const outputSchema = z.object({
  run_id: z.string(),
  status: z.literal("running"),
  period_from: z.string(),
  period_to_exclusive: z.string(),
});

/** The period as [from, to): a calendar year, or the 12 months up to the end of this month (UTC). */
export function reportPeriod(year: number | undefined, today = new Date()): { from: string; to: string } {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  if (year !== undefined) return { from: `${year}-01-01`, to: `${year + 1}-01-01` };
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  return { from: iso(new Date(Date.UTC(y, m - 11, 1))), to: iso(new Date(Date.UTC(y, m + 1, 1))) };
}

export function registerStartSalesReport(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      scopeChallenge: needsScope("sales:write"),
      description:
        "Start building a sales report for the signed-in user's company, in the background: totals by month, the top " +
        "products and the top customers for a calendar year, or for the last 12 months if no year is given. It answers at " +
        "once with a run_id. Call get_report_status with that run_id to follow it; when it is ready, a company admin must " +
        "approve it with approve_report before it is published. Call it once per report the user asks for: each call starts " +
        "a new run.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // It adds a new report and changes no existing data.
        destructiveHint: false,
        // A second call starts a second run.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year }, ctx) => {
      const tenant = requireTenant(ctx);
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasScope(tenant, "sales:write")) return missingScope("sales:write", "start a report");

      const { from, to } = reportPeriod(year);
      const runId = crypto.randomUUID();
      // Record the run BEFORE starting it, so every step finds its row.
      try {
        await forTenant(tenant, (db) => recordRun(db, { runId, startedBy: tenant.userId, from, to }));
      } catch {
        return outage("database", "No report was started: the sales database did not respond. Try the same call again in a moment.");
      }

      try {
        // The envelope comes from the verified tenant context, never from input.
        await startRun({ v: 1, envelope: { ...envelopeFor(tenant) }, runId });
      } catch (error) {
        logLine("error", "report_start_failed", { orgId: tenant.orgId, requestId: tenant.requestId, runId }, error);
        await forTenant(tenant, (db) => endRun(db, runId, "failed", "The report job could not be started.")).catch(() => {});
        return outage("workflow", "No report was started: the report job could not be started. Try the same call again in a moment.");
      }

      return {
        content: [
          {
            type: "text",
            text:
              `Report ${runId} started for ${from} to ${to} (end not included). It runs in the background; call ` +
              "get_report_status with this run_id to follow it. When it is ready, a company admin approves it with approve_report.",
          },
        ],
        structuredContent: { run_id: runId, status: "running" as const, period_from: from, period_to_exclusive: to },
      };
    },
  );
}
