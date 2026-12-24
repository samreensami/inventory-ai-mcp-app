import {
  CLIENT_CAPABILITIES_META_KEY,
  type InputRequiredResult,
  type ServerContext,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { logLine } from "../log";
import { ownerOf, userStateFor } from "../state/client";
import { requireTenant } from "../tenant/context";
import { outage, toolError } from "../tools/errors";

// Step 16, instruction 4: the server itself asks the person before a risky
// action. A sentence in a tool description only ASKS the model to check with
// the user; this makes the action impossible without a confirmation.
//
// Two round trips, with nothing kept in memory between them:
//   1. The tool answers "input_required": a form that says exactly what will
//      happen, plus a sealed requestState. Nothing has been done.
//   2. The client shows the form, then sends the SAME call again with the
//      person's answer and the requestState. We check the seal, then act.
//
// A client that can't show forms gets the two-call fallback: the first call
// returns the summary and the sealed value as text, and the second call sends
// it back as confirmation_token. That is weaker, because the model could send
// it back without asking. It still can't change what was summarised.

/** Long enough to read the form, short enough that an old one is useless. */
export const CONFIRM_TTL_SECONDS = 300;

/** The form's key in inputRequests and inputResponses. */
export const FORM_KEY = "confirm";

/** Add this to the input schema of every tool that calls confirm(). */
export const confirmationToken = z
  .string()
  .min(1)
  .max(4000)
  .regex(/^[A-Za-z0-9._-]+$/, "Send the confirmation_token exactly as it was returned.")
  .optional()
  .describe(
    "Leave this out of the first call. Only if that call answered with a confirmation_token: show the user its summary, and " +
      "after they say yes, send the same call again with that token. Never send it without the user's yes.",
  );

/** Add this to those tools' descriptions, so the model knows what to expect. */
export const CONFIRM_NOTE =
  " Nothing happens on the first call: the server asks the user to confirm, in a form if the app can show one, or else by returning a " +
  "summary and a confirmation_token.";

type Mode = "form" | "two-call";

export interface Confirmation {
  tool: string;
  /** The tool's validated arguments, all of them except confirmation_token. */
  args: Record<string, unknown>;
  /** What the person types to confirm: something from the action itself, so it can't be clicked through. */
  phrase: string;
  /** Exactly what will happen, in the person's words. Use quote() for any text that came from outside. */
  summary: string;
}

/**
 * EVERYTHING a confirmation is good for. The codec seals only what this
 * returns, so anything missing here could be changed between asking and doing.
 *
 *   org     the company, from the verified token     another company's copy fails
 *   user    the person, from the verified token      another person's copy fails
 *   app     the OAuth client, from the same token    another app's copy fails
 *   tool    the tool's name                          "clear a draft" can't approve "remove a member"
 *   args    every argument                           confirm "remove Ali", then send "remove Sara": fails
 *   mode    form, or two calls                       a two-call token can't skip the form
 *
 * (The expiry is sealed by the codec itself.) JSON keeps the parts apart: a
 * plain join could make ["ab","c"] and ["a","bc"] look the same.
 */
export function bindingFor(ctx: ServerContext, tool: string, mode: Mode, args: Record<string, unknown>): string {
  const { orgId, userId } = requireTenant(ctx);
  return JSON.stringify({ org: orgId, user: userId, app: ctx.http?.authInfo?.clientId ?? "", tool, mode, args });
}

const codecFor = ({ tool, args }: Confirmation, mode: Mode) =>
  createRequestStateCodec<{ id: string }>({
    // A Worker secret of its own, never BETTER_AUTH_SECRET: a leak of one must
    // not break the other. Under 32 bytes, the SDK throws and nothing happens.
    key: env.CONFIRMATION_KEY,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    bind: (ctx) => bindingFor(ctx, tool, mode, args),
  });

const formSchema = z.object({
  typed: z.string().max(300).describe("Type the words shown in the message to confirm."),
});

/** True when the client said, on THIS request, that it can show a form. An empty elicitation object means form mode. */
function canShowForm(ctx: ServerContext): boolean {
  const declared = (ctx.mcpReq as { envelope?: Record<string, unknown> }).envelope?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: Record<string, unknown> }
    | undefined;
  const elicitation = declared?.elicitation;
  if (!elicitation) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/**
 * Outside text inside a confirmation: one line, quoted and cut short, so it
 * can't add lines that look like the server's own words.
 */
export function quote(text: string, max = 120): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim().replaceAll('"', "'");
  return `"${line.length > max ? `${line.slice(0, max)}...` : line}"`;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const START_AGAIN = "Nothing was changed. If the user still wants this, make the call again without a confirmation, so they are asked again.";

// One message for every reason, so it tells an attacker nothing. The reason goes to the log.
const REFUSED = `This confirmation can't be used: it is missing, expired, already used, or it was made for something else. ${START_AGAIN}`;

/**
 * Call after the role, scope and argument checks and right before the action.
 * Returns null when the person has confirmed exactly this action, or the
 * answer to send back instead: the question, or a refusal.
 */
export async function confirm(
  ctx: ServerContext,
  what: Confirmation,
  token: string | undefined,
): Promise<InputRequiredResult | ReturnType<typeof toolError> | null> {
  const mode: Mode = canShowForm(ctx) ? "form" : "two-call";
  const codec = codecFor(what, mode);
  const answers = ctx.mcpReq.inputResponses;
  const state = mode === "form" ? ctx.mcpReq.requestState<string>() : token;

  if (state === undefined) {
    // An answer with no seal proves nothing about what was asked.
    if (answers !== undefined || token !== undefined) return refuse(ctx, what, "missing");
    const sealed = await codec.mint({ id: crypto.randomUUID() }, ctx);
    if (mode === "form") {
      return inputRequired({
        requestState: sealed,
        inputRequests: {
          [FORM_KEY]: inputRequired.elicit({
            message: `${what.summary}\n\nTo confirm, type: ${what.phrase}`,
            requestedSchema: formSchema,
          }),
        },
      });
    }
    // An error result, because the tool's own result (its output schema) doesn't exist yet.
    return toolError(
      `Not done yet: the user has to confirm first. Show them this, word for word:\n\n${what.summary}\n\n` +
        "Only if they say yes, make the same call again with every argument unchanged, plus this confirmation_token " +
        `(it works once, for ${CONFIRM_TTL_SECONDS / 60} minutes): ${sealed}`,
      "asked",
    );
  }

  let payload: { id: string };
  try {
    payload = await codec.verify(state, ctx);
  } catch (error) {
    // The codec's own fixed words (malformed, mac, expired, bind), never the value.
    return refuse(ctx, what, error instanceof Error ? error.message : "unknown");
  }

  if (mode === "form") {
    const answer = inputResponse(answers, FORM_KEY);
    if (answer.kind === "elicit" && answer.action !== "accept") {
      return toolError("The user did not confirm, so nothing was changed. Don't try again unless they ask for it.", "declined");
    }
    const typed = acceptedContent(answers, FORM_KEY, formSchema)?.typed;
    if (typed === undefined || !same(typed, what.phrase)) {
      return toolError(`The user's answer didn't match ${quote(what.phrase)}, so it doesn't count as a yes. ${START_AGAIN}`, "declined");
    }
  }

  // The seal proves who confirmed what, not that this is the first use. The
  // person's own Durable Object remembers used ones, so one yes is one action.
  const tenant = requireTenant(ctx);
  let first: boolean;
  try {
    first = await userStateFor(tenant).useConfirmation(ownerOf(tenant), payload.id);
  } catch {
    // Fail closed: without the record we can't tell a repeat from a first use.
    return outage("state", `The confirmation could not be checked. ${START_AGAIN}`);
  }
  return first ? null : refuse(ctx, what, "used");
}

function refuse(ctx: ServerContext, what: Confirmation, reason: string): ReturnType<typeof toolError> {
  const { orgId, userId, requestId } = requireTenant(ctx);
  logLine("warn", "confirmation_refused", { orgId, userId, requestId, tool: what.tool, reason });
  return toolError(REFUSED, "refused");
}
