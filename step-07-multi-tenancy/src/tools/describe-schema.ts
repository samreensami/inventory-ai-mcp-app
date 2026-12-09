import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireIdentity } from "../auth/identity";
import { forTenant } from "../db/tenant";
import { describeSchema } from "../sales/schema-info";
import { NO_DATA_HINT, databaseError } from "./errors";

const inputSchema = z.object({
  include_staging: z
    .boolean()
    .default(false)
    .describe(
      "Also describe staging.flat_sales, the original flat spreadsheet the design was normalized from. " +
        "Set it only when the user asks about the old spreadsheet or why the design changed.",
    ),
});

const tableSchema = z.object({
  table: z.string(),
  description: z.string().nullable(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  primaryKey: z.string().nullable(),
  foreignKeys: z.array(z.string()),
  unique: z.array(z.string()),
  checks: z.array(z.string()),
  rowsForYourCompany: z.number().int(),
});

const outputSchema = z.object({ tables: z.array(tableSchema) });

/** Registers the describe_schema tool on one request's server. */
export function registerDescribeSchema(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database's design: each table (categories, customers, products, orders, order_items), " +
        "what it holds, its columns and types, its primary key, foreign keys, UNIQUE and CHECK rules, and how many " +
        "rows belong to the user's company. Use it when the user asks how the data is organized, what a table or " +
        "column means, or how tables relate. It does not answer business questions; use answer_business_question for those.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ include_staging }, ctx) => {
      // The company comes from the verified token only, for the row counts.
      const identity = requireIdentity(ctx);
      let tables;
      try {
        tables = await forTenant(identity, (db) => describeSchema(db, include_staging));
      } catch {
        return databaseError("describe the database");
      }

      const lines = tables.map(
        (t) =>
          `${t.table} (${t.rowsForYourCompany} rows for this company): ${t.description ?? ""}\n` +
          `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}\n` +
          `  ${t.primaryKey ?? "no primary key"}` +
          (t.foreignKeys.length ? `\n  ${t.foreignKeys.join("\n  ")}` : ""),
      );
      const empty = tables.every((t) => t.rowsForYourCompany === 0) ? `\n\n${NO_DATA_HINT}` : "";
      return {
        content: [{ type: "text", text: lines.join("\n\n") + empty }],
        structuredContent: { tables },
      };
    },
  );
}
