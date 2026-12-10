import type { TenantDb } from "../db/tenant";
import { type QuestionName, type ResultRow, answerQuestion } from "./questions";

// get_sales_summary: totals grouped by month, product or customer, plus one
// grand-total row, so the model can answer "how are we doing?" from a few
// rows instead of paging through every order. It reuses the reviewed queries
// behind answer_business_question rather than writing new SQL.

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

const QUESTION_FOR: Record<GroupBy, QuestionName> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "top_customers",
};

export interface SalesSummary {
  group_by: GroupBy;
  from: string | null;
  to: string | null;
  totals: { orders: number; revenue: number; average_order_value: number };
  rows: ResultRow[];
  /** True when there were more groups than `limit`. */
  truncated: boolean;
}

export async function salesSummary(
  db: TenantDb,
  groupBy: GroupBy,
  options: { from?: string | undefined; to?: string | undefined; limit: number },
): Promise<SalesSummary> {
  // Ask for one more group than shown, to know whether the list was cut.
  const grouped = await answerQuestion(db, QUESTION_FOR[groupBy], { ...options, limit: options.limit + 1 });
  const overall = await answerQuestion(db, "average_order_value", options);
  const total = overall.rows[0] ?? {};
  return {
    group_by: groupBy,
    from: grouped.from,
    to: grouped.to,
    totals: {
      orders: Number(total.orders ?? 0),
      revenue: Number(total.revenue ?? 0),
      average_order_value: Number(total.average_order_value ?? 0),
    },
    rows: grouped.rows.slice(0, options.limit),
    truncated: grouped.rows.length > options.limit,
  };
}
