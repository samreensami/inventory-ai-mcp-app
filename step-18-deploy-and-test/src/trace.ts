import { tracing } from "cloudflare:workers";
import { z } from "zod";
import { errorCode, errorText } from "./log";

// Step 17, instruction 5: custom spans. Cloudflare records some spans by
// itself (the request, fetch, D1, KV, queue sends). It can't see into a
// Postgres query, or know which company or tool a span belongs to, so we wrap
// that work here. This is the only file that touches the tracing API.
//
// Two rules:
//   1. A span holds IDs, counts and fixed words. Never SQL values, tool
//      arguments, results, names, emails or an error's message. The request
//      ID on the span finds the log line, which has the cleaned message.
//   2. Tracing must never change what the server does. If the tracing API
//      fails, the work still runs, exactly once.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/** What the wrapped work may do with its span: add facts it only learns as it runs. */
export interface TraceSpan {
  set(attributes: SpanAttributes): void;
  /** Points at the span that caused this work, in another trace. */
  link(from: TraceRef | undefined): void;
}

/**
 * Where a piece of background work came from. It travels in the queue message
 * or the Workflow's params, beside the tenant envelope and never in it: it is
 * a pointer for people reading traces, and nothing is ever decided from it.
 */
export const traceRefSchema = z.strictObject({
  traceId: z.string().regex(/^[0-9a-f]{32}$/),
  spanId: z.string().regex(/^[0-9a-f]{16}$/),
});
export type TraceRef = z.infer<typeof traceRefSchema>;

/** For a message schema. A missing or odd reference is dropped, never a reason to refuse the message. */
export const optionalTraceRef = traceRefSchema.optional().catch(undefined);

/** Used when there is no span to write to. */
export const NO_SPAN: TraceSpan = { set() {}, link() {} };

/** Tracing trouble is never the caller's trouble. */
function quietly(work: () => void): void {
  try {
    work();
  } catch {
    // A span without one fact is better than a failed tool call.
  }
}

function wrap(span: Span): TraceSpan {
  return {
    set: (attributes) =>
      quietly(() => {
        for (const [key, value] of Object.entries(attributes)) {
          if (value !== undefined) span.setAttribute(key, typeof value === "string" ? errorText(value) : value);
        }
      }),
    link: (from) =>
      quietly(() => {
        if (!from) return;
        span.addLink({ context: { ...from, traceFlags: 0 } });
        // The dashboard may not show links yet, so the ID is also a plain attribute you can copy and search for.
        span.setAttribute("caused_by.trace_id", from.traceId);
      }),
  };
}

/**
 * Runs `work` inside a span named `name`, and returns what it returns. If it
 * throws, the span is marked as failed and the error goes on unchanged.
 */
export async function inSpan<T>(name: string, attributes: SpanAttributes, work: (span: TraceSpan) => Promise<T>): Promise<T> {
  let running: Promise<T> | undefined;
  const run = async (span: TraceSpan, raw?: Span): Promise<T> => {
    try {
      return await work(span);
    } catch (error) {
      span.set({ failed: true, "error.code": errorCode(error) });
      quietly(() => raw?.setStatus({ code: "error" }));
      throw error;
    }
  };
  try {
    return await tracing.enterSpan(name, (raw) => {
      const span = wrap(raw);
      span.set(attributes);
      running = run(span, raw);
      return running;
    });
  } catch {
    // Either the work failed (its own promise says how), or the tracing API
    // did. Only if the work never started do we run it now, without a span.
    return running ?? run(NO_SPAN);
  }
}

/** The span we are in, to put in a message. Undefined when there is none (tracing off gives all zeros). */
export function currentTrace(): TraceRef | undefined {
  try {
    const context = tracing.getActiveSpan()?.spanContext();
    if (!context || /^0*$/.test(context.traceId)) return undefined;
    const parsed = traceRefSchema.safeParse({ traceId: context.traceId, spanId: context.spanId });
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
