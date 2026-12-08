import { DatabaseUnavailableError, withClient } from "../db/client";
import type { ResultRow } from "./questions";

// compare_designs: asks the same question of the old flat spreadsheet
// (staging.flat_sales) and of the normalized tables, side by side, so the
// model can SHOW what normalization fixed instead of just claiming it.
// Fixed SQL only; $1 is always the caller's company.

export const COMPARISON_NAMES = ["customer_count", "customer_cities", "revenue_by_customer"] as const;
export type ComparisonName = (typeof COMPARISON_NAMES)[number];

interface Comparison {
  title: string;
  summary: string;
  flatSql: string;
  normalizedSql: string;
  /** Turns the two results into plain-English differences. */
  differences: (flat: ResultRow[], normalized: ResultRow[]) => string[];
  anomaly: string;
}

/** A spreadsheet cell that holds exactly one number. Rows with lists ("7, 1, 7") fail this. */
const ONE_VALUE = "quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$'";

export const COMPARISONS: Record<ComparisonName, Comparison> = {
  customer_count: {
    title: "How many customers do we have?",
    summary: "counts customers by name and by email in the spreadsheet, and in the customers table",
    flatSql: `
      SELECT count(DISTINCT customer_name)::int AS distinct_names,
             count(DISTINCT customer_email)::int AS distinct_emails,
             count(DISTINCT (customer_email, customer_city))::int AS distinct_email_city_pairs
      FROM staging.flat_sales WHERE org_id = $1`,
    normalizedSql: `SELECT count(*)::int AS customers FROM customers WHERE org_id = $1`,
    differences: (flat, normalized) => {
      const f = flat[0] ?? {};
      const n = normalized[0] ?? {};
      return [
        `The spreadsheet has ${f.distinct_names} different customer names but ${f.distinct_emails} different emails, ` +
          `so counting by name over-counts: one customer's name was typed two ways.`,
        `Counting by email and city gives ${f.distinct_email_city_pairs}, because a customer who moved appears in two cities.`,
        `The customers table has exactly ${n.customers} rows: one per customer, with the email UNIQUE per company.`,
      ];
    },
    anomaly: "Update anomaly: the same customer is stored on many rows, and the rows were not all edited the same way.",
  },
  customer_cities: {
    title: "Which city is each customer in?",
    summary: "lists customers whose spreadsheet rows disagree about their city or name",
    flatSql: `
      SELECT customer_email AS email,
             string_agg(DISTINCT customer_name, ' / ') AS names_in_spreadsheet,
             string_agg(DISTINCT customer_city, ' / ') AS cities_in_spreadsheet,
             count(*)::int AS rows_holding_these_details
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_email
      HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_name) > 1
      ORDER BY email`,
    normalizedSql: `
      SELECT email, name, city FROM customers WHERE org_id = $1 ORDER BY email`,
    differences: (flat, normalized) =>
      flat.map((row) => {
        const now = normalized.find((c) => c.email === row.email);
        return (
          `${row.email}: the spreadsheet says ${row.names_in_spreadsheet} in ${row.cities_in_spreadsheet} ` +
          `across ${row.rows_holding_these_details} rows; the customers table stores it once: ${now?.name} in ${now?.city}.`
        );
      }),
    anomaly:
      "Update anomaly: when a customer moved, only the newer rows got the new city, so the spreadsheet holds two answers.",
  },
  revenue_by_customer: {
    title: "How much did each customer buy?",
    summary: "revenue per customer from the spreadsheet (only rows it can add up) and from the normalized tables",
    flatSql: `
      SELECT customer_email AS email,
             coalesce(sum(CASE WHEN ${ONE_VALUE} THEN quantity::int * unit_price::numeric END), 0)::float8 AS revenue,
             count(*) FILTER (WHERE NOT (${ONE_VALUE}))::int AS rows_it_cannot_add_up
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_email ORDER BY email`,
    normalizedSql: `
      SELECT cu.email, cu.name, sum(oi.quantity * oi.unit_price)::float8 AS revenue
      FROM customers cu
      JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.email, cu.name ORDER BY cu.email`,
    differences: (flat, normalized) =>
      flat
        .filter((row) => Number(row.rows_it_cannot_add_up) > 0)
        .map((row) => {
          const right = normalized.find((c) => c.email === row.email);
          return (
            `${right?.name ?? row.email}: the spreadsheet adds up to ${row.revenue} but skips ` +
            `${row.rows_it_cannot_add_up} row(s) with several products in one cell; the normalized tables give ${right?.revenue}.`
          );
        }),
    anomaly:
      "First normal form broken: cells such as quantity '7, 1, 7' hold lists, which SQL can't add up without splitting them first.",
  },
};

export interface ComparisonResult {
  comparison: ComparisonName;
  title: string;
  anomaly: string;
  flat: ResultRow[];
  normalized: ResultRow[];
  differences: string[];
}

export async function compareDesigns(orgId: string, comparison: ComparisonName): Promise<ComparisonResult> {
  const { title, flatSql, normalizedSql, differences, anomaly } = COMPARISONS[comparison];
  try {
    const [flat, normalized] = await withClient(async (client) => [
      (await client.query<ResultRow>(flatSql, [orgId])).rows,
      (await client.query<ResultRow>(normalizedSql, [orgId])).rows,
    ]);
    return { comparison, title, anomaly, flat, normalized, differences: differences(flat, normalized) };
  } catch (error) {
    console.error(`compare_designs ${comparison} failed:`, error instanceof Error ? error.message : error);
    throw new DatabaseUnavailableError(error);
  }
}
