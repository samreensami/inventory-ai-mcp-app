import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { importStatus, latestImports } from "../imports/store";
import { requireTenant } from "../tenant/context";
import { readFailure, toolError } from "./errors";
import { DATA_NOTICE, asData, dataNotice } from "./text";

// Step 12: progress of the signed-in user's own imports. Small on purpose:
// counts, the first 10 failed rows and, if there are more, the 5 most common
// reasons, never the whole list.

const MAX_FAILED_ROWS = 10;
const LATEST = 5;

const inputSchema = z.strictObject({
  import_id: z
    .uuid()
    .optional()
    .describe("The import_id bulk_import_orders returned. Leave it out to list the user's latest imports."),
});

const summarySchema = z.object({
  import_id: z.string(),
  status: z.enum(["running", "finished", "stopped"]),
  stopped_reason: z.string().nullable(),
  started_at: z.string(),
  total_rows: z.number().int(),
  imported: z.number().int(),
  failed: z.number().int(),
  pending: z.number().int(),
  finished: z.boolean(),
});

const outputSchema = z.object({
  import: summarySchema
    .extend({
      failed_rows: z.array(z.object({ row: z.number().int(), reason: z.string() })),
      failure_reasons: z.array(z.object({ reason: z.string(), rows: z.number().int() })),
    })
    .optional(),
  imports: z.array(summarySchema).optional(),
  data_notice: dataNotice,
});

export function registerGetImportStatus(server: McpServer): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Report progress of an order import started with bulk_import_orders by the signed-in user: rows imported, rows " +
        "failed with their row numbers and reasons (the first 10, plus the most common reasons when there are more), rows " +
        "still pending, and whether it has finished or was stopped (with why). Without import_id, lists the user's latest " +
        "imports. While status is running, wait a little and call again.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }, ctx) => {
      const tenant = requireTenant(ctx);
      try {
        if (!import_id) {
          const imports = await forTenant(tenant, (db) => latestImports(db, tenant.userId, LATEST));
          const lines = imports.map((i) => `- ${i.import_id}: ${i.status}, ${i.imported} imported, ${i.failed} failed, ${i.pending} pending of ${i.total_rows}`);
          return {
            content: [{ type: "text", text: imports.length ? `Your latest imports:\n${lines.join("\n")}` : "You haven't started any imports." }],
            structuredContent: { imports },
          };
        }

        const detail = await forTenant(tenant, (db) => importStatus(db, tenant.userId, import_id, MAX_FAILED_ROWS));
        // The same answer for an import that doesn't exist and one that is another user's or company's.
        if (!detail) return toolError(`No import ${import_id} was found among your imports. Call get_import_status without import_id to list them.`);

        const parts = [
          `Import ${detail.import_id}: ${detail.status}. ${detail.imported} imported, ${detail.failed} failed, ${detail.pending} pending, of ${detail.total_rows} rows.`,
        ];
        if (detail.stopped_reason) parts.push(`Stopped: ${detail.stopped_reason}`);
        if (detail.failed_rows.length) parts.push(`Failed rows (the reasons repeat words from the CSV):\n${asData(detail.failed_rows.map((f) => `- row ${f.row}: ${f.reason}`))}`);
        if (detail.failure_reasons.length) {
          parts.push(`Most common reasons:\n${asData(detail.failure_reasons.map((r) => `- ${r.rows} rows: ${r.reason}`))}`);
        }
        if (!detail.finished) parts.push("Still running: check again in a little while.");
        return { content: [{ type: "text", text: parts.join("\n") }], structuredContent: { import: detail, data_notice: DATA_NOTICE } };
      } catch (error) {
        return readFailure(error, "check the import");
      }
    },
  );
}
