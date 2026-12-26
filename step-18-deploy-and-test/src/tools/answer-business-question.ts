import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { QUESTIONS, QUESTION_NAMES, answerQuestion, resultRowSchema } from "../sales/questions";
import { NO_DATA_HINT, databaseError, toolError } from "./errors";
import { DATA_NOTICE, asData, dataNotice } from "./text";

// The model chooses a question by NAME from a fixed list. There is no field
// that takes SQL, table names or a company, so there is nothing to inject.
const inputSchema = z.strictObject({
  question: z
    .enum(QUESTION_NAMES)
    .describe(QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].summary}`).join("; ")),
  from: z.iso
    .date()
    .optional()
    .describe("First day to include, as YYYY-MM-DD. Leave it out to start from the first order."),
  to: z.iso
    .date()
    .optional()
    .describe("Last day to include, as YYYY-MM-DD. Leave it out to include everything up to the latest order."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Most rows to return, 1 to 50. Leave it out for a sensible default (5 for rankings)."),
});

const outputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  rows: z.array(resultRowSchema),
  data_notice: dataNotice,
});

/** Registers the answer_business_question tool on one request's server. */
export function registerAnswerBusinessQuestion(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a business question about the user's company's sales by running one of ten reviewed queries. " +
        "Pick the question that matches what the user asked, and set from/to for a period such as 'last month' " +
        "(work out the dates yourself). Amounts are in the company's currency, revenue is quantity times the " +
        "price each item was actually sold at. For revenue by month or the top products or customers, prefer " +
        "get_sales_summary, which also shows a chart; use this tool for the other questions (by category or city, " +
        "order frequency, inactive customers, price changes, slow-moving products) or when the user wants the exact rows. " +
        "If no question fits, say so instead of guessing; use describe_schema to explain the data instead.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, from, to, limit }, ctx) => {
      const tenant = requireTenant(ctx);
      if (from && to && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them and call again.`);
      }

      let answer;
      try {
        answer = await forTenant(tenant, (db) => answerQuestion(db, question, { from, to, limit }));
      } catch {
        return databaseError("answer that question");
      }

      const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
      const header = `${answer.title}${period}: ${answer.rows.length} row(s)`;
      const body = answer.rows.map((row) => `- ${Object.values(row).join(" | ")}`);
      const columns = answer.rows[0] ? `\ncolumns: ${Object.keys(answer.rows[0]).join(" | ")}` : "";
      const text = answer.rows.length ? `${header}${columns}\n${asData(body)}` : `${header}.\n${emptyAnswerText(question)}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { ...answer, data_notice: DATA_NOTICE },
      };
    },
  );
}

/** An empty answer means "none" for inactive_customers and price_changes, but "no data" for the rest. */
function emptyAnswerText(question: string): string {
  if (question === "inactive_customers") return "Every customer ordered in that period.";
  if (question === "price_changes") return "No product was sold at more than one price in that period.";
  return `No sales in that period, or ${NO_DATA_HINT.charAt(0).toLowerCase()}${NO_DATA_HINT.slice(1)}`;
}
