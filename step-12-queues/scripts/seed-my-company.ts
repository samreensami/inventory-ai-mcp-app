// npm run db:seed -- --org <your company id> [--env-file <file>]
//
// Copies the demo company's sample sales (loaded by the migrations under
// org_id 'demo-company') into YOUR company, so your signed-in account sees
// data. Find your company's ID in this step's D1 auth database:
//   npx cf d1 raw 5a95b780-5eb0-4025-9f21-b715dae0fb5d --sql "SELECT id, name FROM organization"   (learn-mcp-step-12-auth, remote)
//
// It copies by business identifiers (email, product name, order number),
// because the numeric IDs are new in each company. It runs in one
// transaction: everything is copied, or nothing is.
import pg from "pg";
import { databaseUrl } from "./load-env.ts";

const DEMO_ORG = "demo-company";

function targetOrg(argv: string[]): string {
  const flag = argv.indexOf("--org");
  const org = flag >= 0 ? argv[flag + 1] : undefined;
  // Better Auth's IDs are letters, digits, - and _. Anything else is a typo.
  if (!org || !/^[A-Za-z0-9_-]{1,64}$/.test(org)) {
    throw new Error("Pass your company's ID: npm run db:seed -- --org <id>");
  }
  if (org === DEMO_ORG) throw new Error("That is the demo company itself; pass your own company's ID.");
  return org;
}

// Each statement takes $1 = the demo company and $2 = your company.
const COPY_STATEMENTS: [label: string, sql: string][] = [
  [
    "spreadsheet rows",
    `INSERT INTO staging.flat_sales (org_id, line_no, order_no, order_date, customer_name, customer_email,
       customer_city, product, category, quantity, unit_price)
     SELECT $2, line_no, order_no, order_date, customer_name, customer_email,
       customer_city, product, category, quantity, unit_price
     FROM staging.flat_sales WHERE org_id = $1`,
  ],
  [
    "categories",
    `INSERT INTO categories (org_id, name)
     SELECT $2, name FROM categories WHERE org_id = $1 ORDER BY name`,
  ],
  [
    "customers",
    `INSERT INTO customers (org_id, name, email, city)
     SELECT $2, name, email, city FROM customers WHERE org_id = $1 ORDER BY name`,
  ],
  [
    "products",
    // The description (step 8) comes too; its embedding doesn't: npm run embed
    // makes one for your company, with the model your searches will use.
    `INSERT INTO products (org_id, category_id, name, list_price, description)
     SELECT $2, mine.category_id, p.name, p.list_price, p.description
     FROM products p
     JOIN categories demo ON demo.org_id = p.org_id AND demo.category_id = p.category_id
     JOIN categories mine ON mine.org_id = $2 AND mine.name = demo.name
     WHERE p.org_id = $1 ORDER BY p.name`,
  ],
  [
    "orders",
    `INSERT INTO orders (org_id, order_no, customer_id, order_date)
     SELECT $2, o.order_no, mine.customer_id, o.order_date
     FROM orders o
     JOIN customers demo ON demo.org_id = o.org_id AND demo.customer_id = o.customer_id
     JOIN customers mine ON mine.org_id = $2 AND mine.email = demo.email
     WHERE o.org_id = $1 ORDER BY o.order_date, o.order_no`,
  ],
  [
    "order items",
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $2, my_order.order_id, oi.line_no, my_product.product_id, oi.quantity, oi.unit_price
     FROM order_items oi
     JOIN orders demo_order ON demo_order.org_id = oi.org_id AND demo_order.order_id = oi.order_id
     JOIN orders my_order ON my_order.org_id = $2 AND my_order.order_no = demo_order.order_no
     JOIN products demo_product ON demo_product.org_id = oi.org_id AND demo_product.product_id = oi.product_id
     JOIN products my_product ON my_product.org_id = $2 AND my_product.name = demo_product.name
     WHERE oi.org_id = $1`,
  ],
];

const org = targetOrg(process.argv);
const { url, envFile } = databaseUrl(process.argv);
const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));

try {
  await client.connect();
  // The seed reads the demo company's rows and writes yours, in one
  // transaction. Row-level security is forced on every table, so it only
  // works as a role that bypasses it: the owner role on Neon (a member of
  // neon_superuser, with BYPASSRLS) or the superuser in local tests. Say so
  // clearly rather than copy nothing in silence.
  const [me] = (await client.query("SELECT rolbypassrls OR rolsuper AS bypasses FROM pg_roles WHERE rolname = current_user")).rows;
  if (!me?.bypasses) {
    throw new Error("The seed must run as the owner role (DATABASE_URL), not the connector: it copies between two companies.");
  }
  const existing = await client.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1", [org]);
  if (Number(existing.rows[0]?.n) > 0) {
    console.log(`Company ${org} already has orders in the database named in ${envFile}; nothing to do.`);
  } else {
    await client.query("BEGIN");
    // The company it writes, set for this transaction only, the same way
    // forTenant() does: if this role ever loses BYPASSRLS, the policies'
    // WITH CHECK still only lets it write rows for this company.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
    for (const [label, sql] of COPY_STATEMENTS) {
      const { rowCount } = await client.query(sql, [DEMO_ORG, org]);
      console.log(`  copied ${rowCount ?? 0} ${label}`);
    }
    await client.query("COMMIT");
    console.log(`Done: company ${org} now has the sample sales.`);
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(`Seeding failed, nothing was copied: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
