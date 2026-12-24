import { forTenant } from "../db/tenant";
import type { TenantContext } from "../tenant/context";
import { logLine } from "../log";
import type { CallNote, ErrorType, Outcome } from "./call";

// Step 16, instruction 6: the audit log. Who called which tool, when, and how
// it ended. NEVER the arguments, the result, a name, an email or a secret:
// those would make the log itself something worth stealing. The request ID
// links a record to the other log lines of the same request.
//
// Each record goes to two places:
//   audit_log  a table in the company's own database (migration 0015). The
//              Worker's role can only INSERT, so a bug or a stolen connection
//              can add records but never read, change or delete them.
//   Workers Logs  the same fields as one JSON line, kept for a few days. It is
//              what is left if the database doesn't answer.
//
// A record that can't be written never blocks or fails the call itself.

/** Work left after an answer may run for 30 seconds: leave time to write the record. */
const STREAM_WAIT_MS = 20_000;

type AuditScope = Pick<TenantContext, "orgId" | "databaseBinding" | "requestId">;

export interface AuditRecord {
  actorKind: "user" | "service";
  /** The person's ID, or the service's name (src/tenant/service.ts). */
  actorId: string;
  /** The OAuth client that made the call. Null for a service. */
  app: string | null;
  action: string;
  outcome: Outcome;
  durationMs: number;
  /** Step 17: which part failed. Only in the log line: the table keeps who did what, not why it broke. */
  errorType?: ErrorType | null;
}

export async function recordAudit(scope: AuditScope, record: AuditRecord): Promise<void> {
  logLine("info", "audit", { orgId: scope.orgId, requestId: scope.requestId, ...record, errorType: record.errorType ?? null });
  try {
    await forTenant(scope, (db) =>
      db.query(
        `INSERT INTO audit_log (org_id, request_id, actor_kind, actor_id, app, action, outcome, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [db.orgId, scope.requestId, record.actorKind, record.actorId, record.app?.slice(0, 500) ?? null, record.action, record.outcome, record.durationMs],
      ),
    );
  } catch {
    // forTenant() has logged why, and the line above has the record.
  }
}

/** Waits for one /mcp call to finish, then records it. Runs beside the answer, never before it. */
export async function auditCall(tenant: TenantContext, app: string, call: CallNote, answer: Promise<Response>): Promise<void> {
  const started = Date.now();
  let status = 500;
  try {
    const response = await answer;
    status = response.status;
    // An older client gets its answer as a stream, which can start before the
    // tool has finished. Wait for the tool itself, not for the client to read
    // the answer: someone who hangs up must still be recorded. A call the SDK
    // refused notes nothing, so for that one the stream's end or the timer decides.
    if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await Promise.race([call.noted, response.clone().text(), scheduler.wait(STREAM_WAIT_MS)]);
    }
  } catch {
    // The call failed or the client left: record what we know.
  }
  // No outcome means our code never ran: the SDK refused the call itself.
  const outcome = call.outcome ?? (status === 403 ? "refused" : status >= 500 ? "error" : "invalid");
  await recordAudit(tenant, {
    actorKind: "user",
    actorId: tenant.userId,
    app,
    action: call.action,
    outcome,
    durationMs: Math.max(0, Date.now() - started),
    errorType: outcome === "error" ? (call.errorType ?? "unexpected") : null,
  });
}
