import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { COMPARISONS, COMPARISON_NAMES, compareDesigns } from "../sales/compare";
import { resultRowSchema } from "../sales/questions";
import { NO_DATA_HINT, databaseError } from "./errors";
import { DATA_NOTICE, asData, dataNotice } from "./text";

const inputSchema = z.strictObject({
  comparison: z
    .enum(COMPARISON_NAMES)
    .describe(COMPARISON_NAMES.map((name) => `${name}: ${COMPARISONS[name].summary}`).join("; ")),
});

const outputSchema = z.object({
  comparison: z.enum(COMPARISON_NAMES),
  title: z.string(),
  anomaly: z.string(),
  flat: z.array(resultRowSchema),
  normalized: z.array(resultRowSchema),
  differences: z.array(z.string()),
  data_notice: dataNotice,
});

/** Registers the compare_designs tool on one request's server. */
export function registerCompareDesigns(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the database",
      description:
        "Ask the same question of the company's original flat sales spreadsheet and of the normalized database, " +
        "and report where the answers differ and which anomaly causes it. Use it when the user asks why the data " +
        "was redesigned, why the spreadsheet's numbers or customer details disagree (for example a customer with " +
        "two cities), or what normalization fixed. For ordinary sales questions use answer_business_question.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }, ctx) => {
      const tenant = requireTenant(ctx);
      let result;
      try {
        result = await forTenant(tenant, (db) => compareDesigns(db, comparison));
      } catch {
        return databaseError("compare the two designs");
      }

      const empty = result.flat.length === 0 && result.normalized.length === 0;
      const text = empty
        ? `${result.title}\n${NO_DATA_HINT}`
        : `${result.title}\n${result.anomaly}\n${result.differences.length ? asData(result.differences.map((d) => `- ${d}`)) : "- No differences found."}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { ...result, data_notice: DATA_NOTICE },
      };
    },
  );
}
