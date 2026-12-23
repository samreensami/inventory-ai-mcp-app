import { errorText } from "../log";
import { checkWriteLimit } from "../state/client";
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken, quote } from "../confirm/confirm";
import { forTenant } from "../db/tenant";
import { embedderFor } from "../search/embed";
import { MAX_DOCUMENT_LENGTH, MAX_RULES, splitPolicy } from "../search/split";
import { replacePolicyDocument } from "../search/store";
import { hasScope, requireTenant } from "../tenant/context";
import { RETRY_READ, forbidden, missingScope, toolError } from "./errors";
import { DATA_NOTICE, NO_HIDDEN_TEXT, dataNotice, hasHiddenText } from "./text";

// Only the document itself: which company it belongs to comes from the
// tenant context. The length limit here is a little above the splitter's, so
// a document that is too long reaches the splitter and gets its clear message
// ("the most accepted is 20000") instead of a bare schema error.
const inputSchema = z.strictObject({
  document_id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lower-case letters, digits and hyphens, such as discounts or credit-terms.")
    .describe("The document's short ID, such as discounts, returns or credit-terms. A document with this ID is replaced."),
  text: z
    .string()
    .min(1)
    // A little over the real limit, so splitPolicy() can refuse with a message that says what to do.
    .max(MAX_DOCUMENT_LENGTH + 1000)
    .refine((text) => !hasHiddenText(text), NO_HIDDEN_TEXT)
    .describe(
      'The whole document: a title line such as "# Discounts", then one numbered rule per line ("1. ...", "2. ..."). ' +
        `At most ${MAX_RULES} rules and ${MAX_DOCUMENT_LENGTH} characters. Lines that aren't numbered rules are kept out of search.`,
    ),
  confirmation_token: confirmationToken,
});

const outputSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  version: z.number().int().describe("1 for a new document; one more each time it is replaced."),
  passages: z.array(z.object({ line: z.number().int(), content: z.string() })),
  model: z.string(),
  data_notice: dataNotice,
});

/** Registers the admin-only add_policy_document tool on one request's server. */
export function registerAddPolicyDocument(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a sales policy (admins only)",
      scopeChallenge: needsScope("company:admin"),
      description:
        "Add a sales policy document to the signed-in user's company, or replace the one with the same document_id, so " +
        "search_sales_policy can find and cite its rules. The text is a title line and numbered rules; each rule becomes " +
        "one searchable passage, cited by its line. Replacing drops every rule of the old version at once. Only company " +
        "admins may use it; for anyone else it returns a 403 error, so don't retry it for members. Use the " +
        "user's own policy text: never write or change rules yourself." +
        CONFIRM_NOTE,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // It replaces the previous version, which isn't kept.
        destructiveHint: true,
        // The same document twice leaves the same rules (only the version count moves).
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ document_id, text, confirmation_token }, ctx) => {
      const tenant = requireTenant(ctx);
      // Step 11: at most 20 write calls per user per minute (src/state/client.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return forbidden(
          "only company admins can add or replace sales policies. You are a member of this company, not an admin. " +
            "Ask an admin of your company to add it.",
        );
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "add sales policies");

      // 1. Split: the splitter's errors are written to be shown as they are.
      let doc;
      try {
        doc = splitPolicy(text);
      } catch (error) {
        return toolError(`The document was not saved: ${error instanceof Error ? error.message : String(error)}`);
      }

      // Step 16: the person sees every rule that search will cite, then confirms.
      const answer = await confirm(ctx, {
        tool: "add_policy_document",
        args: { document_id, text },
        phrase: document_id,
        summary:
          `Save the sales policy ${quote(doc.title)} as ${document_id}? If your company already has a policy with that ID, this one replaces ` +
          `it and the old text isn't kept. Everyone's assistant will quote these ${doc.passages.length} rule(s):\n` +
          doc.passages.map((p) => `- ${quote(p.content, 1000)}`).join("\n"),
      }, confirmation_token);
      if (answer) return answer;

      // 2. Embed, before the transaction opens, so no connection waits on Workers AI.
      const embedder = embedderFor(env);
      let vectors: number[][];
      try {
        vectors = await embedder.embed(doc.passages.map((p) => p.content));
      } catch (error) {
        console.error(JSON.stringify({ event: "embedding_failed", orgId: tenant.orgId, requestId: tenant.requestId, error: errorText(error) }));
        return toolError("The document was not saved because the embeddings service did not respond. Try the same call again in a moment.");
      }

      // 3. Store: the old rules go and the new ones arrive in one transaction,
      // under row-level security, in the company's own database.
      let version: number;
      try {
        version = await forTenant(tenant, (db) =>
          replacePolicyDocument(db, { documentId: document_id, title: doc.title, passages: doc.passages }, { model: embedder.model, vectors }, tenant.userId),
        );
      } catch {
        return toolError(`The document was not saved because the database did not respond; nothing changed. ${RETRY_READ}`);
      }

      console.log(
        JSON.stringify({ event: "policy_document_saved", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, documentId: document_id, version, passages: doc.passages.length }),
      );
      return {
        content: [
          {
            type: "text",
            text:
              `Saved ${quote(doc.title)} as ${document_id}, version ${version}, with ${doc.passages.length} rule(s) on lines ` +
              `${doc.passages.map((p) => p.line).join(", ")}. search_sales_policy can find them now.`,
          },
        ],
        structuredContent: { document_id, title: doc.title, version, passages: doc.passages, model: embedder.model, data_notice: DATA_NOTICE },
      };
    },
  );
}
