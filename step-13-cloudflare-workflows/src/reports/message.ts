import { z } from "zod";

// Step 13: the shapes that cross into the Workflow: its params (with the
// tenant envelope) and the approval event. Both are checked with Zod when
// they arrive, because a Workflow run can start or resume days later.

/** The Workflow's stable name (cloudflare.config.ts). The step number keeps it apart from other steps' Workflows. */
export const REPORT_WORKFLOW = "learn-mcp-step-13-sales-report";

/** The event approve_report sends and the publish step waits for. */
export const APPROVAL_EVENT = "report-approval";

/** How long a report waits for an admin's approval before it expires. */
export const APPROVAL_TIMEOUT = "7 days";

/** Who may approve: company admins only. Re-checked right before publishing. */
export const MAY_APPROVE = ["admin"] as const;
/** Who may start a report, and must still be a member when it is published. */
export const MAY_START = ["admin", "member"] as const;

const envelopeSchema = z.strictObject({
  orgId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
  requestId: z.uuid(),
});

export const reportParamsSchema = z.strictObject({
  v: z.literal(1),
  // The step 7 tenant envelope, built from the verified tenant context.
  envelope: envelopeSchema,
  // The Workflow instance ID and the report's key.
  runId: z.uuid(),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

export const approvalPayloadSchema = z.strictObject({
  // From the approver's verified tenant context, never from tool input.
  approverId: z.string().min(1).max(200),
  requestId: z.uuid(),
});
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;
