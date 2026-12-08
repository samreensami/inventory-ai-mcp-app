import { DatabaseUnavailableError, withClient } from "../db/client";

// What describe_schema reports: the tables, their columns, their keys and
// constraints, read from Postgres's own catalog, so the answer always matches
// the real database rather than a description someone forgot to update.

/** The normalized design the tools answer from. */
export const SALES_TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;
/** The original spreadsheet, shown only when asked for. */
export const STAGING_TABLE = "staging.flat_sales";

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
}

export interface TableInfo {
  table: string;
  description: string | null;
  columns: ColumnInfo[];
  primaryKey: string | null;
  foreignKeys: string[];
  unique: string[];
  checks: string[];
  /** How many rows in this table belong to the caller's company. */
  rowsForYourCompany: number;
}

// Tables and columns. regclass::text gives "customers" for a public table and
// "staging.flat_sales" for the staging one, which is what $1 lists.
const TABLES_SQL = `
  SELECT c.oid::regclass::text AS table,
         obj_description(c.oid, 'pg_class') AS description,
         json_agg(json_build_object(
           'name', a.attname,
           'type', format_type(a.atttypid, a.atttypmod),
           'nullable', NOT a.attnotnull) ORDER BY a.attnum) AS columns
  FROM pg_class c
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE c.oid::regclass::text = ANY($1::text[])
  GROUP BY c.oid`;

// Keys and rules, as Postgres prints them: "PRIMARY KEY (org_id, customer_id)".
const CONSTRAINTS_SQL = `
  SELECT conrelid::regclass::text AS table, contype AS kind, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
  WHERE conrelid::regclass::text = ANY($1::text[])
  ORDER BY conrelid::regclass::text, contype, conname`;

// Row counts for the caller's company only. A fixed UNION, one line per
// table, because a table name can't be a query parameter.
const COUNTS_SQL = `
  SELECT 'categories' AS table, count(*)::int AS n FROM categories WHERE org_id = $1
  UNION ALL SELECT 'customers', count(*)::int FROM customers WHERE org_id = $1
  UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
  UNION ALL SELECT 'orders', count(*)::int FROM orders WHERE org_id = $1
  UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1
  UNION ALL SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1`;

export async function describeSchema(orgId: string, includeStaging: boolean): Promise<TableInfo[]> {
  const names: string[] = [...SALES_TABLES, ...(includeStaging ? [STAGING_TABLE] : [])];
  try {
    return await withClient(async (client) => {
      const tables = await client.query<{ table: string; description: string | null; columns: ColumnInfo[] }>(
        TABLES_SQL,
        [names],
      );
      const constraints = await client.query<{ table: string; kind: string; definition: string }>(CONSTRAINTS_SQL, [
        names,
      ]);
      const counts = await client.query<{ table: string; n: number }>(COUNTS_SQL, [orgId]);

      const byName = new Map(tables.rows.map((t) => [t.table, t]));
      // Keep the order of `names`: from categories down to order_items.
      return names.flatMap((name): TableInfo[] => {
        const table = byName.get(name);
        if (!table) return [];
        const of = (kind: string) =>
          constraints.rows.filter((c) => c.table === name && c.kind === kind).map((c) => c.definition);
        return [
          {
            table: name,
            description: table.description,
            columns: table.columns,
            primaryKey: of("p")[0] ?? null,
            foreignKeys: of("f"),
            unique: of("u"),
            checks: of("c"),
            rowsForYourCompany: counts.rows.find((c) => c.table === name)?.n ?? 0,
          },
        ];
      });
    });
  } catch (error) {
    console.error("describe_schema failed:", error instanceof Error ? error.message : error);
    throw new DatabaseUnavailableError(error);
  }
}
