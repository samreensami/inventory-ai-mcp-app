import { type TestDb, withOwner } from "./owner-db";

// A small company whose answers are worked out BY HAND below, so the tests
// check the SQL against numbers a person calculated, not against whatever
// the query happens to return today.
//
// Categories: Grains, Tea.
// Customers:  Alpha Traders (Hyderabad; moved from Karachi), Beta Stores (Lahore),
//             Gamma Mart (Quetta).
// Products:   Rice 5kg (Grains, list 120, was 100 until April),
//             Tea 1kg (Tea, list 50), Flour 10kg (Grains, list 80, never sold).
//
// Orders (quantity x price):
//   F-1  Alpha  2026-03-05  Rice 2 x 100, Tea 1 x 50   = 250
//   F-2  Beta   2026-03-20  Rice 1 x 100               = 100
//   F-3  Alpha  2026-04-02  Rice 3 x 120, Tea 2 x 50   = 460
//   F-4  Gamma  2026-01-10  Tea 4 x 50                 = 200
//                                               total = 1010
//
// The flat spreadsheet for the same sales puts F-1 in ONE row with list cells,
// and spells Alpha "Alpha Traders Pvt" in Hyderabad on F-3's rows.
export const FIXTURE = {
  totalRevenue: 1010,
  orders: 4,
};

const STATEMENTS = [
  `INSERT INTO categories (org_id, name) VALUES ($1, 'Grains'), ($1, 'Tea')`,
  `INSERT INTO customers (org_id, name, email, city) VALUES
     ($1, 'Alpha Traders', 'alpha@example.com', 'Hyderabad'),
     ($1, 'Beta Stores', 'beta@example.com', 'Lahore'),
     ($1, 'Gamma Mart', 'gamma@example.com', 'Quetta')`,
  `INSERT INTO products (org_id, category_id, name, list_price)
   SELECT $1, c.category_id, v.name, v.price
   FROM (VALUES ('Rice 5kg', 'Grains', 120), ('Tea 1kg', 'Tea', 50), ('Flour 10kg', 'Grains', 80)) AS v(name, category, price)
   JOIN categories c ON c.org_id = $1 AND c.name = v.category`,
  `INSERT INTO orders (org_id, order_no, customer_id, order_date)
   SELECT $1, v.order_no, cu.customer_id, v.order_date::date
   FROM (VALUES ('F-1', 'alpha@example.com', '2026-03-05'), ('F-2', 'beta@example.com', '2026-03-20'),
                ('F-3', 'alpha@example.com', '2026-04-02'), ('F-4', 'gamma@example.com', '2026-01-10'))
        AS v(order_no, email, order_date)
   JOIN customers cu ON cu.org_id = $1 AND cu.email = v.email`,
  `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
   SELECT $1, o.order_id, v.line_no, p.product_id, v.quantity, v.price
   FROM (VALUES ('F-1', 1, 'Rice 5kg', 2, 100), ('F-1', 2, 'Tea 1kg', 1, 50), ('F-2', 1, 'Rice 5kg', 1, 100),
                ('F-3', 1, 'Rice 5kg', 3, 120), ('F-3', 2, 'Tea 1kg', 2, 50), ('F-4', 1, 'Tea 1kg', 4, 50))
        AS v(order_no, line_no, product, quantity, price)
   JOIN orders o ON o.org_id = $1 AND o.order_no = v.order_no
   JOIN products p ON p.org_id = $1 AND p.name = v.product`,
  `INSERT INTO staging.flat_sales (org_id, line_no, order_no, order_date, customer_name, customer_email,
     customer_city, product, category, quantity, unit_price) VALUES
     ($1, 1, 'F-1', '2026-03-05', 'Alpha Traders', 'alpha@example.com', 'Karachi', 'Rice 5kg, Tea 1kg', 'Grains, Tea', '2, 1', '100.00, 50.00'),
     ($1, 2, 'F-2', '2026-03-20', 'Beta Stores', 'beta@example.com', 'Lahore', 'Rice 5kg', 'Grains', '1', '100.00'),
     ($1, 3, 'F-3', '2026-04-02', 'Alpha Traders Pvt', 'alpha@example.com', 'Hyderabad', 'Rice 5kg', 'Grains', '3', '120.00'),
     ($1, 4, 'F-3', '2026-04-02', 'Alpha Traders Pvt', 'alpha@example.com', 'Hyderabad', 'Tea 1kg', 'Tea', '2', '50.00'),
     ($1, 5, 'F-4', '2026-01-10', 'Gamma Mart', 'gamma@example.com', 'Quetta', 'Tea 1kg', 'Tea', '4', '50.00')`,
];

/**
 * Loads the fixture into one company, in one transaction, as the owner
 * (outside row-level security), on the database that holds that company's
 * data: the shared one, or the enterprise tier's own.
 */
export async function seedFixture(orgId: string, db: TestDb = "shared"): Promise<void> {
  await withOwner(async (client) => {
    await client.query("BEGIN");
    try {
      for (const sql of STATEMENTS) await client.query(sql, [orgId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }, db);
}
