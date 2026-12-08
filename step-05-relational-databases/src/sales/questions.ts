import { z } from "zod";
import { DatabaseUnavailableError, withClient } from "../db/client";

// The ten business questions the server can answer. The model picks one by
// name; it never writes SQL. Each query below was written and reviewed by a
// person, and every value from outside arrives as a parameter ($1, $2, ...),
// never pasted into the SQL text, so nothing the model sends can change what
// a query does.
//
// Every query takes the same four parameters:
//   $1 the caller's company (from the verified token, never from the model)
//   $2 the first day to include, or NULL for no lower bound
//   $3 the last day to include, or NULL for no upper bound
//   $4 the most rows to return
//
// Money columns are numeric in the database; we cast them to float8 so pg
// hands back JavaScript numbers (it returns numeric and bigint as strings).

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "customer_order_frequency",
  "inactive_customers",
  "price_changes",
  "slow_moving_products",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

/** Orders inside the requested dates. Shared text, so every question filters the same way. */
const IN_RANGE = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";

interface Question {
  title: string;
  /** Shown to the model in the tool description, so it can pick the right one. */
  summary: string;
  defaultLimit: number;
  sql: string;
}

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue by month",
    summary: "revenue and number of orders for each month, oldest first",
    defaultLimit: 24,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             sum(oi.quantity * oi.unit_price)::float8 AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY 1 ORDER BY 1 LIMIT $4`,
  },
  top_products: {
    title: "Best-selling products by revenue",
    summary: "products ranked by revenue, with units sold",
    defaultLimit: 5,
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(oi.quantity)::int AS units,
             sum(oi.quantity * oi.unit_price)::float8 AS revenue
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND ${IN_RANGE}
      GROUP BY p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,
  },
  top_customers: {
    title: "Best customers by revenue",
    summary: "customers ranked by how much they bought, with their order count",
    defaultLimit: 5,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             sum(oi.quantity * oi.unit_price)::float8 AS revenue
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    summary: "units and revenue for each category",
    defaultLimit: 20,
    sql: `
      SELECT c.name AS category,
             sum(oi.quantity)::int AS units,
             sum(oi.quantity * oi.unit_price)::float8 AS revenue
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND ${IN_RANGE}
      GROUP BY c.name ORDER BY revenue DESC, category LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    summary: "revenue and number of customers for each city (each customer's current city)",
    defaultLimit: 20,
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             sum(oi.quantity * oi.unit_price)::float8 AS revenue
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY cu.city ORDER BY revenue DESC, city LIMIT $4`,
  },
  average_order_value: {
    title: "Average order value",
    summary: "number of orders, total revenue and the average value of one order",
    defaultLimit: 1,
    sql: `
      WITH order_totals AS (
        SELECT o.order_id, sum(oi.quantity * oi.unit_price) AS total
        FROM orders o
        JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND ${IN_RANGE}
        GROUP BY o.order_id
      )
      SELECT count(*)::int AS orders,
             coalesce(sum(total), 0)::float8 AS revenue,
             coalesce(round(avg(total), 2), 0)::float8 AS average_order_value
      FROM order_totals LIMIT $4`,
  },
  customer_order_frequency: {
    title: "How often each customer orders",
    summary: "each customer's number of orders and their first and last order dates",
    defaultLimit: 20,
    sql: `
      SELECT cu.name AS customer,
             count(o.order_id)::int AS orders,
             min(o.order_date)::text AS first_order,
             max(o.order_date)::text AS last_order
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1 AND ${IN_RANGE}
      GROUP BY cu.name ORDER BY orders DESC, customer LIMIT $4`,
  },
  inactive_customers: {
    title: "Customers with no orders in the period",
    summary:
      "customers who placed no order between the dates (default: the 90 days before the end date or today), with their last order ever",
    defaultLimit: 20,
    sql: `
      SELECT cu.name AS customer, cu.city,
             (SELECT max(o2.order_date) FROM orders o2
               WHERE o2.org_id = cu.org_id AND o2.customer_id = cu.customer_id)::text AS last_order
      FROM customers cu
      WHERE cu.org_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM orders o
          WHERE o.org_id = cu.org_id AND o.customer_id = cu.customer_id
            AND o.order_date >= coalesce($2::date, coalesce($3::date, current_date) - 90)
            AND o.order_date <= coalesce($3::date, current_date))
      ORDER BY last_order NULLS FIRST, customer LIMIT $4`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    summary:
      "for each product whose sale price changed, today's list price and the lowest and highest prices it actually sold at",
    defaultLimit: 20,
    sql: `
      SELECT p.name AS product,
             p.list_price::float8 AS list_price,
             min(oi.unit_price)::float8 AS lowest_sold,
             max(oi.unit_price)::float8 AS highest_sold,
             min(o.order_date) FILTER (WHERE oi.unit_price = p.list_price)::text AS list_price_since
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1 AND ${IN_RANGE}
      GROUP BY p.name, p.list_price
      HAVING min(oi.unit_price) <> max(oi.unit_price)
      ORDER BY product LIMIT $4`,
  },
  slow_moving_products: {
    title: "Slowest-selling products",
    summary: "products ranked by fewest units sold, including products with no sales at all",
    defaultLimit: 5,
    sql: `
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(oi.quantity) FILTER (WHERE o.order_id IS NOT NULL), 0)::int AS units,
             coalesce(sum(oi.quantity * oi.unit_price) FILTER (WHERE o.order_id IS NOT NULL), 0)::float8 AS revenue
      FROM products p
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      LEFT JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id AND ${IN_RANGE}
      WHERE p.org_id = $1
      GROUP BY p.name, c.name ORDER BY units, product LIMIT $4`,
  },
};

export const resultRowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
export type ResultRow = z.infer<typeof resultRowSchema>;

export interface QuestionOptions {
  from?: string | undefined;
  to?: string | undefined;
  limit?: number | undefined;
}

export interface QuestionAnswer {
  question: QuestionName;
  title: string;
  from: string | null;
  to: string | null;
  rows: ResultRow[];
}

/** Runs one named question for ONE company. orgId must come from the verified identity. */
export async function answerQuestion(
  orgId: string,
  question: QuestionName,
  options: QuestionOptions = {},
): Promise<QuestionAnswer> {
  const { title, sql, defaultLimit } = QUESTIONS[question];
  const from = options.from ?? null;
  const to = options.to ?? null;
  const limit = options.limit ?? defaultLimit;
  try {
    const { rows } = await withClient((client) => client.query<ResultRow>(sql, [orgId, from, to, limit]));
    return { question, title, from, to, rows };
  } catch (error) {
    // The log keeps the real reason for you; the model gets a safe message.
    console.error(`question ${question} failed:`, error instanceof Error ? error.message : error);
    throw new DatabaseUnavailableError(error);
  }
}
