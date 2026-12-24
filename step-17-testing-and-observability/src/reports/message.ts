import { z } from "zod";
import { optionalTraceRef } from "../trace";

// Step 13: the shapes that cross into the Workflow: its params (with the
// tenant envelope) and the approval event. Both are checked with Zod when
// they arrive, because a Workflow run can start or resume days later.

/** The Workflow's stable name (cloudflare.config.ts). The step number keeps it apart from other steps' Workflows. */
export const REPORT_WORKFLOW = "learn-mcp-step-17-sales-report";

/** The event approve_report sends and the publish step waits for. */
export const APPROVAL_EVENT = "report-approval";

/** How long a report waits for an admin's approval before it expires. */
export const APPROVAL_TIMEOUT = "7 days";

/** Step 14: the event tasks/update sends with the user's answer to "confirm this long period?". */
export const CONFIRM_EVENT = "period-confirmation";

/** How long a long report waits for that answer before it is cancelled. */
export const CONFIRM_TIMEOUT = "1 day";

/** Periods longer than this (a leap year) need the user's confirmation first. */
export const CONFIRM_OVER_DAYS = 366;

/** The step name a run shows while it waits for the answer: tasks/get maps it to input_required. */
export const AWAITING_CONFIRMATION = "waiting for your confirmation";

/** The step name of a run that was cancelled (by the user, or because they lost access). */
export const CANCELLED_STEP = "cancelled";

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
  // Step 14: wait for the starter's confirmation before reading (a period over a year).
  needsConfirmation: z.boolean().optional(),
  // Step 17: which trace started it. Optional: a run started before this version has none.
  trace: optionalTraceRef,
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

export const approvalPayloadSchema = z.strictObject({
  // From the approver's verified tenant context, never from tool input.
  approverId: z.string().min(1).max(200),
  requestId: z.uuid(),
});
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

export const confirmationPayloadSchema = z.strictObject({
  // Who answered and in which request: from the verified tenant context of the
  // tasks/update call, never from the answer itself.
  userId: z.string().min(1).max(200),
  requestId: z.uuid(),
  accepted: z.boolean(),
});
export type ConfirmationPayload = z.infer<typeof confirmationPayloadSchema>;
