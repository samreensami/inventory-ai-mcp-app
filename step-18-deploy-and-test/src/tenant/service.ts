import { recordAudit } from "../audit/audit";
import type { ErrorType } from "../audit/call";
import { DatabaseUnavailableError, type TenantDb, findPlacement, forTenant } from "../db/tenant";
import { loadEvent, markPublished } from "../events/outbox";
import { failDeadBatch, stopImport } from "../imports/store";
import { logLine } from "../log";
import { cancelRun, endRun } from "../reports/store";
import type { TenantEnvelope } from "./names";

// Step 16, instruction 5: background work that nobody is behind.
//
// Work done FOR a person re-checks that person first (recheckEnvelope in
// envelope.ts). Some work is done for no one: delivering an event to whoever
// subscribed, or recording why a job stopped after its owner was removed. It
// must not borrow the rights of the person whose request happened to start
// it. So it runs as a named SERVICE, and a service can do only what is
// listed here. No service can create an order, publish a report, or read a
// customer. Anything not listed is a type error, and refused at run time.
//
// The limit is in this code, not in the database: every service still
// connects as the same low-privilege connector role, inside one company's
// transaction. A database role per service would be the next step.
const SERVICES = {
  /** Reads one event and marks it delivered. Who receives it is decided per member (src/events/consumer.ts). */
  "event-delivery": { loadEvent, markPublished },
  /** Records why an import's rows were not written. Never writes an order. */
  "import-cleanup": { stopImport, failDeadBatch },
  /** Records why a report run ended. Never publishes one. */
  "report-recorder": { endRun, cancelRun },
} as const;

/** Actions that only read. Everything else a service does goes in the audit log. */
const READ_ONLY: ReadonlySet<string> = new Set(["loadEvent"]);

type Services = typeof SERVICES;
export type ServiceName = keyof Services;

type Rest<F> = F extends (db: TenantDb, ...args: infer A) => unknown ? A : never;
type Result<F> = F extends (...args: never[]) => Promise<infer R> ? R : never;

/** What a service answers when the company has no database on record: nothing was done. */
export const NO_PLACEMENT = Symbol("no placement");

/**
 * Runs one listed action as `service`, in the company named by the envelope.
 * The envelope's user is only a reference to who started the work: their
 * rights are neither checked nor used. Throws DatabaseUnavailableError if the
 * database didn't answer, so the caller can retry.
 */
export async function runAsService<S extends ServiceName, A extends keyof Services[S] & string>(
  service: S,
  action: A,
  envelope: Pick<TenantEnvelope, "orgId" | "requestId">,
  ...args: Rest<Services[S][A]>
): Promise<Result<Services[S][A]> | typeof NO_PLACEMENT> {
  const { orgId, requestId } = envelope;
  const allowed = Object.hasOwn(SERVICES, service) ? (SERVICES[service] as Record<string, unknown>) : {};
  if (!Object.hasOwn(allowed, action)) throw new Error(`The service ${service} may not run ${action}.`);
  const run = allowed[action] as (db: TenantDb, ...rest: unknown[]) => Promise<Result<Services[S][A]>>;

  const placement = await findPlacement(orgId, requestId);
  if (!placement) return NO_PLACEMENT;
  const scope = { orgId, databaseBinding: placement.databaseBinding, requestId };
  const started = Date.now();
  // Who did it: the service, never the person whose request started the work.
  // A read is only logged; a change also gets an audit record.
  if (READ_ONLY.has(action)) logLine("info", "service_read", { orgId, requestId, service, action });
  const record = (outcome: "ok" | "error", errorType?: ErrorType) =>
    READ_ONLY.has(action)
      ? undefined
      : recordAudit(scope, { actorKind: "service", actorId: service, app: null, action, outcome, durationMs: Date.now() - started, errorType });
  let result: Result<Services[S][A]>;
  try {
    result = await forTenant(scope, (db) => run(db, ...args));
  } catch (error) {
    await record("error", error instanceof DatabaseUnavailableError ? "database" : "unexpected");
    throw error;
  }
  await record("ok");
  return result;
}
