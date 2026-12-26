import { logLine } from "../log";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken } from "../confirm/confirm";
import { forTenant } from "../db/tenant";
import { sendApproval } from "../reports/runner";
import { findRun } from "../reports/store";
import { checkWriteLimit } from "../state/client";
import { hasScope, requireTenant } from "../tenant/context";
import { forbidden, missingScope, outage, readFailure, toolError } from "./errors";

// Step 13: a company admin approves a report that is waiting, which sends the
// approval event to its Workflow run. Publishing happens in the run's own
// publish step, which re-checks, right then, that this approver is still an
// admin and the starter still a member: approving here is not the last word.

const inputSchema = z.strictObject({
  run_id: z.uuid().describe("The run_id of a report whose status is awaiting_approval (from get_report_status)."),
  confirmation_token: confirmationToken,
});

const outputSchema = z.object({
  run_id: z.string(),
  approval: z.literal("sent"),
});

export function registerApproveReport(server: McpServer): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report (admins only)",
      scopeChallenge: needsScope("company:admin"),
      description:
        "Approve a sales report of the signed-in user's company that is waiting for approval, so it is published. Only " +
        "company admins may use it; for anyone else it returns a 403 error, so don't retry it for members. Publishing " +
        "happens a moment after that, once the server re-checks both people's rights; call get_report_status to see the result." +
        CONFIRM_NOTE,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // Publishing a report adds to what members can see; it removes or overwrites nothing.
        destructiveHint: false,
        // Approving the same waiting report twice has the same effect as once.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ run_id, confirmation_token }, ctx) => {
      const tenant = requireTenant(ctx);
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // The ROLE (fresh from D1 on this request) says who may approve; the SCOPE says this app may do admin work.
      if (tenant.role !== "admin") {
        return forbidden("only company admins can approve a report. You are a member of this company, not an admin. Ask an admin of your company to approve it.");
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "approve a report");

      let run;
      try {
        run = await forTenant(tenant, (db) => findRun(db, run_id));
      } catch (error) {
        return readFailure(error, "approve the report");
      }
      // Checked in the company's own database first: the Workflow instance ID is
      // global, so this is what stops an admin approving another company's run.
      if (!run) return toolError(`No report ${run_id} was found in your company. Call get_report_status without run_id to list them.`);
      if (run.status === "running") return toolError(`Report ${run_id} is still being built. Wait until get_report_status says awaiting_approval, then approve it.`);
      if (run.status !== "awaiting_approval") {
        return toolError(`Report ${run_id} is ${run.status}, so there is nothing to approve. Call get_report_status for details.`);
      }

      const answer = await confirm(ctx, {
        tool: "approve_report",
        args: { run_id },
        phrase: "PUBLISH",
        summary: `Approve the sales report for ${run.period_from} to ${run.period_to} (end not included, ID ${run_id}) and publish it to everyone in your company? It can't be unpublished here.`,
      }, confirmation_token);
      if (answer) return answer;

      try {
        // Who approved comes from the verified tenant context, never from input.
        await sendApproval(run_id, { approverId: tenant.userId, requestId: tenant.requestId });
      } catch (error) {
        logLine("error", "approval_send_failed", { orgId: tenant.orgId, requestId: tenant.requestId, runId: run_id }, error);
        return outage("workflow", "The approval could not be sent to the report job. Try the same call again in a moment.");
      }

      return {
        content: [{ type: "text", text: `Approval sent for report ${run_id}. It is published once the server re-checks your rights; call get_report_status to see the result.` }],
        structuredContent: { run_id, approval: "sent" as const },
      };
    },
  );
}
