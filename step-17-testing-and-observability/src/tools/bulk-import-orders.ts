import { logLine } from "../log";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken, quote } from "../confirm/confirm";
import { forTenant } from "../db/tenant";
import { parseImportCsv } from "../imports/csv";
import { CSV_COLUMNS, MAX_CSV_CHARS, MAX_ROWS } from "../imports/message";
import { importMessages, sendImportMessages } from "../imports/queue";
import { recordImport, stopImport } from "../imports/store";
import { checkWriteLimit } from "../state/client";
import { hasScope, requireTenant } from "../tenant/context";
import { envelopeFor } from "../tenant/names";
import { missingScope, outage, toolError } from "./errors";
import { NO_HIDDEN_TEXT, hasHiddenText } from "./text";

// Step 12: starts a background import. It checks the CSV's shape, records the
// import in Neon, puts the rows on the queue in batches of 50 and answers
// straight away with an import ID. The queue consumer does the writing
// (src/imports/consumer.ts); get_import_status reports on it.

const inputSchema = z.strictObject({
  csv: z
    .string()
    .min(1)
    .max(MAX_CSV_CHARS)
    .refine((text) => !hasHiddenText(text), NO_HIDDEN_TEXT)
    .describe(
      `The orders as CSV text: first the header "${CSV_COLUMNS.join(",")}", then one order per line, for example ` +
        `"2026-03-31,Alpha Traders,Rice 5kg,12". order_date is YYYY-MM-DD; customer is the customer's exact name or email; ` +
        `product is the product's exact name; quantity is 1 to 10000. Quote a value that contains a comma. ` +
        `At most ${MAX_ROWS} rows and ${MAX_CSV_CHARS} characters.`,
    ),
  confirmation_token: confirmationToken,
});

const outputSchema = z.object({
  import_id: z.string(),
  status: z.literal("running"),
  rows_queued: z.number().int(),
  batches: z.number().int(),
});

export function registerBulkImportOrders(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      scopeChallenge: needsScope("sales:write"),
      description:
        "Import many sales orders at once from CSV text the user provides, in the background, into the user's company. " +
        "Each CSV row becomes one order with one product line, priced at the product's current list price, for an existing " +
        "customer and product. The tool checks the header and size, then answers at once with an import_id while the rows are " +
        "imported; rows that fail (unknown customer, bad date) are reported with their row number and reason, and the rest " +
        "still import. Row numbers count data rows from 1, not the header. Call get_import_status with the import_id to see " +
        "progress. Only call it once per file, when the user has asked to import it: calling it again imports the rows again. " +
        "For one or two orders, use create_order instead." +
        CONFIRM_NOTE,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // It adds orders and changes nothing that already exists.
        destructiveHint: false,
        // A second identical call starts a second import and records the orders again.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv, confirmation_token }, ctx) => {
      const tenant = requireTenant(ctx);
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // Every member may record orders (as with create_order); the scope says this app may write.
      if (!hasScope(tenant, "sales:write")) return missingScope("sales:write", "import orders");

      const parsed = parseImportCsv(csv);
      if (!parsed.ok) return toolError(`Nothing was imported. ${parsed.error}`);

      // The PARSED rows, so the person sees what will be imported, not how the file happens to be laid out.
      const preview = parsed.rows.slice(0, 5).map((row) => `- ${quote(row.fields.join(", "), 200)}`);
      if (parsed.rows.length > 5) preview.push(`...and ${parsed.rows.length - 5} more`);
      const answer = await confirm(ctx, {
        tool: "bulk_import_orders",
        args: { csv },
        phrase: `IMPORT ${parsed.rows.length}`,
        summary:
          `Import ${parsed.rows.length} row(s) as new sales orders? This server has no tool that deletes orders, and importing the same file ` +
          `twice records everything twice. The first rows:\n${preview.join("\n")}`,
      }, confirmation_token);
      if (answer) return answer;

      const importId = crypto.randomUUID();
      // The envelope comes from the verified tenant context, never from the CSV.
      const messages = importMessages(envelopeFor(tenant), importId, parsed.rows);
      const imp = { importId, userId: tenant.userId, rows: parsed.rows };

      // Record the import BEFORE sending, so the consumer always finds it.
      try {
        await forTenant(tenant, (db) =>
          recordImport(db, { importId, startedBy: tenant.userId, totalRows: parsed.rows.length, batches: messages.length }),
        );
      } catch {
        return outage("database", "Nothing was imported: the sales database did not respond. Try the same call again in a moment.");
      }

      try {
        await sendImportMessages(messages);
      } catch (error) {
        logLine("error", "queue_send_failed", { orgId: tenant.orgId, requestId: tenant.requestId, importId }, error);
        // Nothing was queued: stop the import with the reason, so its status is honest.
        await forTenant(tenant, (db) => stopImport(db, imp, "The import queue did not accept the rows.")).catch(() => {});
        return outage("queue", "Nothing was imported: the import queue did not accept the rows. Try the same call again in a moment.");
      }

      return {
        content: [
          {
            type: "text",
            text:
              `Import ${importId} started: ${parsed.rows.length} row${parsed.rows.length === 1 ? "" : "s"} queued in ` +
              `${messages.length} batch${messages.length === 1 ? "" : "es"}. It runs in the background; call get_import_status ` +
              `with this import_id to see how many rows were imported and which failed.`,
          },
        ],
        structuredContent: { import_id: importId, status: "running" as const, rows_queued: parsed.rows.length, batches: messages.length },
      };
    },
  );
}
