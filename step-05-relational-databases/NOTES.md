**Live `/mcp` URL:** https://learn-mcp-step-05.techbitz-ai-solutions.workers.dev/mcp

# Step 05 notes: relational databases on Neon

Deployed from the `step-05` Neon branch, with all four migrations applied. The dev branch `step-05-dev` stays for experiments.

## What changed from step 4

- Sign-in stays in D1 (`learn-mcp-step-05-auth`). Business data now lives in **Neon Postgres**.
- The KV notes tools, the note resources, the summarize prompt and the `NOTES` binding are gone.
- Three read-only tools replace them: `describe_schema`, `answer_business_question` and `compare_designs`. `list_company_members` stays.
- The scopes are now `sales:read` (required) and `company:admin`. No tool writes yet, so there is no write scope.
- The Worker connects with **node-postgres (`pg`)**, opening a new `Client` for every request (`src/db/client.ts`), with an `error` listener on every client. Step 6 replaces the connection string with Hyperdrive, and nothing else needs to change.

| Where | Which Neon branch | How the URL gets there |
| --- | --- | --- |
| `wrangler dev`, `npm run db:migrate`, `npm run db:seed` | `step-05-dev` | `DATABASE_URL` in `.dev.vars` (git-ignored) |
| Deployed Worker | `step-05` | `npx wrangler secret put DATABASE_URL` (instruction 7) |
| `npm test` | none: a throwaway local database | created, migrated and dropped by `test/global-setup.ts` |

## Tables, rows, primary keys and foreign keys

These terms are explained using the tables we built.

- A **table** holds one kind of thing. `customers` holds the businesses a company sells to, and `orders` holds sales orders.
- A **row** is one of those things. One row of `customers` is Lahore Mart, with its email and city.
- A **column** is one fact about each row, with a type, such as `city text NOT NULL`.
- A **primary key** is the column, or columns, that pick out exactly one row. In `customers` it is `(org_id, customer_id)`.
  - `customer_id` is a number the database hands out itself (`GENERATED ALWAYS AS IDENTITY`).
  - `org_id`, the company, is part of the key, so every row is visibly owned by one company (book lesson 19.7).
- A **foreign key** is a column that points at a row in another table. `orders.customer_id` points at `customers`, and the database refuses an order for a customer that doesn't exist.
  - Our foreign keys include `org_id`: `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`.
  - So an order can only point at a customer of **the same company**. `test/database.test.ts` proves company B can't record an order for company A's customer.
- **How the tables relate:**
  - One customer has many orders (one-to-many).
  - One order has many order items (one-to-many).
  - Orders and products are **many-to-many**: an order holds many products, and a product is in many orders. `order_items` is the table in the middle that links them.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "is sold as"

    categories {
        text   org_id PK "company"
        bigint category_id PK
        text   name "UNIQUE per company"
    }
    customers {
        text   org_id PK "company"
        bigint customer_id PK
        text   name
        text   email "UNIQUE per company"
        text   city
    }
    products {
        text    org_id PK "company"
        bigint  product_id PK
        bigint  category_id FK "with org_id"
        text    name "UNIQUE per company"
        numeric list_price "today's catalog price, >= 0"
    }
    orders {
        text   org_id PK "company"
        bigint order_id PK
        text   order_no "UNIQUE per company"
        bigint customer_id FK "with org_id"
        date   order_date
    }
    order_items {
        text     org_id PK "company"
        bigint   order_id PK "FK with org_id"
        smallint line_no PK
        bigint   product_id FK "with org_id; UNIQUE per order"
        integer  quantity "> 0"
        numeric  unit_price "price sold at, kept on purpose"
    }
```

## The flat spreadsheet and its anomalies

`db/migrations/0001_staging_flat_sales.sql` loads a year of sales (December 2025 to November 2026) for the demo company into `staging.flat_sales`:

- 255 rows, 140 orders, 8 customers and 10 products in 4 categories.
- One row per order line, with the customer's name, email and city and the product's name, category and price typed again on every row.

Some problems are planted on purpose, because real spreadsheets have them:

- Lahore Mart moved its warehouse in September, and only the newer rows say Gujranwala.
- The March rows spell Margalla Grocers as "Margalla Grocers Ltd".
- 12 rows hold a whole order in one row, with lists such as `'7, 1, 7'` in the cells.
- Bolan Store has exactly one order.
- Rice, flour and oil prices rose 10 percent on 1 July 2026.

I ran these queries on the `step-05-dev` branch. The insert and delete tests ran inside a transaction that was rolled back, so nothing changed.

**Update anomaly.** The same fact is stored on many rows, and the rows disagree.

```sql
SELECT customer_email,
       string_agg(DISTINCT customer_city, ' / ') AS cities,
       string_agg(DISTINCT customer_name, ' / ') AS names,
       count(*) AS rows_to_edit
FROM staging.flat_sales
WHERE org_id = 'demo-company'
GROUP BY customer_email
HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_name) > 1;
```

This groups the rows by customer email and keeps only the customers whose rows hold more than one city or name. Result:

| customer_email | cities | names | rows_to_edit |
| --- | --- | --- | --- |
| buying@lahoremart.pk | Gujranwala / Lahore | Lahore Mart | 37 |
| hello@margallagrocers.pk | Islamabad | Margalla Grocers / Margalla Grocers Ltd | 38 |

To change Lahore Mart's city you must edit 37 rows. Miss one and the sheet has two answers, which is exactly what happened.

**Insert anomaly.** You can't record a fact without recording another, unrelated one.

```sql
INSERT INTO staging.flat_sales (org_id, line_no, product, category, unit_price)
VALUES ('demo-company', 256, 'Brown Rice 2kg', 'Rice & Flour', '900.00');
```

This tries to add a new product that nobody has bought yet. Result: `null value in column "order_no" of relation "flat_sales" violates not-null constraint`. In this design a product exists only as part of a sale, so the only ways around it are a fake order or a row full of blanks.

**Delete anomaly.** Deleting one fact destroys another.

```sql
SELECT count(*) FROM staging.flat_sales WHERE org_id = 'demo-company' AND customer_email = 'owner@bolanstore.pk';  -- 3
DELETE FROM staging.flat_sales WHERE org_id = 'demo-company' AND order_no = 'SO-1051';
SELECT customer_name, customer_city FROM staging.flat_sales
WHERE org_id = 'demo-company' AND customer_email = 'owner@bolanstore.pk';                                          -- no rows
```

This deletes Bolan Store's only order (3 lines), then asks what we still know about Bolan Store. The answer is nothing: its name and city were stored only on those rows. `ROLLBACK` put them back.

## Normalizing, one form at a time

Each normal form is its own migration, so you can read and run them one at a time. The in-between tables stay in the `staging` schema as a record of each stage. The server answers only from the final 3NF tables in `public`.

| Stage | Rows | Tables |
| --- | --- | --- |
| Flat | 255 | `staging.flat_sales` |
| 1NF | 279 | `staging.order_lines_1nf` |
| 2NF | 140 orders, 10 products, 279 lines | `staging.orders_2nf`, `staging.products_2nf`, `staging.order_lines_2nf` |
| 3NF | 4 categories, 8 customers, 10 products, 140 orders, 279 items | `categories`, `customers`, `products`, `orders`, `order_items` |

### 1NF: one value per cell (`0002_first_normal_form.sql`)

- **Rule:** every cell holds one value, and there are no repeating groups.
- **What breaks it:** in 12 rows, `product`, `category`, `quantity` and `unit_price` hold lists. For example, `'Moong Dal 1kg, Green Tea 25 bags, Chana Dal 1kg'` with quantities `'7, 1, 7'`. You can't add up `'7, 1, 7'`, and `WHERE product = 'Green Tea 25 bags'` misses those orders.
- **Fix:** `staging.order_lines_1nf` has one row per product per order. Quantity becomes an `integer` and price a `numeric(12,2)`, each with a `CHECK`. The key is `(org_id, order_no, product)`.
- **The statements:**
  - `CREATE TABLE staging.order_lines_1nf (...)` creates the table.
    - `NOT NULL` means every value must be there.
    - `CHECK (quantity > 0)` and `CHECK (unit_price >= 0)` reject impossible numbers.
    - `PRIMARY KEY (org_id, order_no, product)` means one line per product per order per company.
  - `COMMENT ON TABLE ...` stores a plain-English description inside the database.
  - `INSERT INTO staging.order_lines_1nf ... SELECT ... FROM staging.flat_sales CROSS JOIN LATERAL unnest(string_to_array(...), ...)` turns each list cell into an array, then `unnest` walks the four arrays side by side. The first product goes with the first category, quantity and price. A one-value row is just a list of one, so the same statement handles every row. `trim` removes the spaces after the commas, and `::integer` and `::numeric(12,2)` turn the text into real numbers.
- **Result:** 255 rows become 279 lines. The 12 list rows held 36 lines between them.

### 2NF: every fact depends on the whole key (`0003_second_normal_form.sql`)

- **Rule:** in a table with a composite key, every other column depends on the whole key, not on part of it.
- **What breaks it:** in `order_lines_1nf`, the key is `(order_no, product)`.
  - `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_no` alone. They are facts about the order, repeated on every line.
  - `category` depends on `product` alone. It is a fact about the product.
  - Only `quantity` and `unit_price` need both parts of the key: how many of this product, at what price, in this order.
- **Fix:** split the table into three, each keyed by what its facts depend on.
- **The statements:**
  - `CREATE TABLE staging.orders_2nf (...)` holds one row per order, keyed by `(org_id, order_no)`.
  - `CREATE TABLE staging.products_2nf (...)` holds one row per product, keyed by `(org_id, product)`, with `list_price` as today's catalog price.
  - `CREATE TABLE staging.order_lines_2nf (...)` holds quantity and sale price, keyed by `(org_id, order_no, product)`. It has two foreign keys: each line must belong to a real order and a real product of the same company.
  - `INSERT INTO staging.orders_2nf ... SELECT DISTINCT ON (org_id, order_no) ... ORDER BY org_id, order_no, product` keeps one row per order. Every line of an order carries the same order facts, and the `ORDER BY` makes the choice repeatable.
  - `INSERT INTO staging.products_2nf ... SELECT DISTINCT ON (org_id, product) ... ORDER BY org_id, product, order_date DESC, order_no DESC` keeps one row per product. The latest sale comes first, so its price becomes the catalog price. The spreadsheet has no catalog, so this is the best evidence of today's price.
  - `INSERT INTO staging.order_lines_2nf ... SELECT ... FROM staging.order_lines_1nf` copies only the columns that depend on the whole key.

### 3NF: no fact depends on another non-key column (`0004_third_normal_form.sql`)

- **Rule:** no column depends on another column that isn't the key. Each fact is stored once, in the table it describes.
- **What breaks it:**
  - In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, and `customer_email` depends on `order_no`. That is a chain through a non-key column (a *transitive dependency*). So a customer's city is still stored once per order, which is why Lahore Mart can have two cities.
  - `products_2nf.category` already depends only on its key. We still give categories a table of their own, so that a rename touches one row and a category can exist before it has a product.
- **Fix:** five tables in `public`, each with `org_id` in every primary key, every foreign key and every `UNIQUE` rule.
- **The statements:**
  - `CREATE TABLE categories (...)`: one row per category.
    - `category_id bigint GENERATED ALWAYS AS IDENTITY` means the database numbers the rows.
    - `PRIMARY KEY (org_id, category_id)`.
    - `UNIQUE (org_id, name)` means the same name can't appear twice in one company.
    - `CHECK (trim(name) <> '')` rejects a blank name.
    - `CHECK (org_id <> '')` means a row can't belong to "no company".
  - `CREATE TABLE customers (...)`: one row per customer.
    - The name and city are stored once, here.
    - `UNIQUE (org_id, email)` means one row per customer email in a company.
    - `CHECK (email LIKE '_%@_%')` is a basic shape check for an email address.
  - `CREATE TABLE products (...)`: one row per product, with its current `list_price` (`CHECK >= 0`).
    - `FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)` means a product can only be in a category of its own company.
  - `CREATE TABLE orders (...)`: one row per order.
    - `UNIQUE (org_id, order_no)` keeps the business's own order number unique in each company.
    - Its foreign key to `customers` includes `org_id`.
  - `CREATE TABLE order_items (...)`: one row per product in an order.
    - `PRIMARY KEY (org_id, order_id, line_no)`.
    - `UNIQUE (org_id, order_id, product_id)` means a product appears once per order. To buy more, you raise the quantity.
    - `CHECK (quantity > 0)` and `CHECK (unit_price >= 0)`.
    - `ON DELETE CASCADE` on the order's foreign key means deleting an order deletes its lines, because a line can't outlive its order. The product's foreign key has no cascade, so you can't delete a product that has been sold.
  - The four `CREATE INDEX ...` statements speed up the joins and date filters the questions use. Each primary key and `UNIQUE` rule already has its own index.
  - `COMMENT ON TABLE ...` statements: plain-English descriptions that `describe_schema` reads back.
  - `INSERT INTO categories ... SELECT DISTINCT org_id, category FROM staging.products_2nf` adds one row per category name.
  - `INSERT INTO customers ... SELECT DISTINCT ON (org_id, customer_email) ... ORDER BY org_id, customer_email, order_date DESC, order_no DESC` adds one row per customer email. When the orders disagree, the latest order wins, because that is the customer's current state. So Lahore Mart is now in **Gujranwala**, and Margalla Grocers keeps its usual spelling.
  - `INSERT INTO products ... JOIN categories ON ... c.name = p.category` looks up each product's new `category_id` by category name.
  - `INSERT INTO orders ... JOIN customers ON ... cu.email = o.customer_email` looks up each order's `customer_id` by email.
  - `INSERT INTO order_items ... row_number() OVER (PARTITION BY l.org_id, l.order_no ORDER BY l.product)` numbers the lines 1, 2, 3 within each order. It looks up `order_id` by order number and `product_id` by product name.

### The copy we keep on purpose: `order_items.unit_price`

3NF says to store each fact once, and a product's price already lives in `products.list_price`. We still keep `unit_price` on every order line, because it is a **different fact**: the price the line was sold at, not today's catalog price.

When rice went from 1,850 to 2,040 in July:

- `list_price` changed in one place.
- Every older line still says 1,850, so last year's invoices and monthly revenue don't change.
- If revenue were computed from `products.list_price`, the price rise would silently rewrite history.

The `price_changes` question shows this: Basmati Rice 5kg has a list price of 2,040 but was sold between 1,850 and 2,040.

## The migration runner

`npm run db:migrate` runs `scripts/migrate.ts`, which calls the shared core in `scripts/migration-runner.ts`. The tests use the same core.

- `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())` is the record of which files have run. `IF NOT EXISTS` makes it safe to repeat.
- **For each file, in name order:**
  - `BEGIN`: everything for this file happens in one transaction. It applies completely or not at all.
  - `SELECT pg_advisory_xact_lock($1)` takes a lock that only one migration run can hold at a time, so two runs can't apply the same file. It is released at `COMMIT`, and it works through Neon's connection pooler.
  - `SELECT checksum FROM schema_migrations WHERE name = $1` asks whether the file has already run.
    - If it has and its SHA-256 checksum matches, it is skipped.
    - If the checksum differs, someone edited an applied migration, so the run stops with an error. The fix is a new, higher-numbered file.
  - Otherwise the file's SQL runs, followed by `INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)` and `COMMIT`.
  - On any error the runner sends `ROLLBACK`, and nothing from that file stays.

Why our own runner:

- It is about 80 lines with no new dependency.
- Wrangler's migration command only works for D1.
- Step 6 reuses it per branch and step 7 per tenant database.

`npm run db:migrate -- --env-file <file>` points it at another branch through another git-ignored file. The scripts read the URL from that file and never print it.

## The tools and their SQL

Every query is fixed text written in `src/sales/`. Values arrive only as parameters (`$1`, `$2`, ...), and `$1` is always the company from the verified token. The model can pick a question, but it can never send SQL, a table name or a company.

**`answer_business_question`** (`src/sales/questions.ts`). Every query takes `$1` the company, `$2` and `$3` an optional date range, and `$4` the row limit.

- **`monthly_revenue`** groups order lines by `date_trunc('month', order_date)`, then counts orders and sums `quantity * unit_price`.
- **`top_products`** joins lines to products and categories, sums units and revenue per product, and sorts by revenue.
- **`top_customers`** joins orders to customers and lines, sums revenue per customer, and counts their orders.
- **`revenue_by_category`** totals units and revenue per category.
- **`revenue_by_city`** totals revenue per customer city, using each customer's current city from the `customers` table.
- **`average_order_value`** totals each order in a `WITH` step first, then averages those totals.
- **`customer_order_frequency`** shows each customer's order count and their first and last order dates.
- **`inactive_customers`** finds customers with `NOT EXISTS` an order in the period (default: the last 90 days), and shows their last order ever.
- **`price_changes`** lists products sold at more than one price (`HAVING min(unit_price) <> max(unit_price)`), with today's list price and the date it took effect.
- **`slow_moving_products`** starts from `products` with `LEFT JOIN`s, so a product that never sold still appears, with 0 units.

**`describe_schema`** (`src/sales/schema-info.ts`) reads Postgres's own catalog, so it can never drift from the real design:

- `pg_class` and `pg_attribute` give the tables and columns.
- `pg_constraint` with `pg_get_constraintdef` gives the keys and rules, worded the way Postgres would print them.
- A fixed `UNION ALL` of `count(*) ... WHERE org_id = $1` gives the row counts for the caller's company only.

**`compare_designs`** (`src/sales/compare.ts`) runs one question against `staging.flat_sales` and against the 3NF tables:

- **`customer_count`** counts distinct names, emails and email-plus-city pairs in the sheet, against `count(*)` of `customers`.
- **`customer_cities`** finds emails whose rows disagree about the city or name, against the single stored row.
- **`revenue_by_customer`** sums only the rows whose cells hold one number (a regular expression check inside `CASE`), and counts the rows it can't add up. The 3NF tables give the full total.

## Running it

- `npm run db:migrate`: applies new migrations to the dev branch in `.dev.vars`.
- `npm run db:seed -- --org <your company id>`: copies the demo company's sales into your company. To find the ID after you have signed in to the deployed server:
  ```powershell
  npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
  ```
- `npm test`: needs the local test Postgres running (Docker container `learn-mcp-pg`, Postgres 18 like Neon).
  - Each run creates its own database `learn_mcp_test_<time>_<random>`, applies every migration, runs the tests and drops the database.
  - The tests refuse any database host other than localhost.
  - The expected answers come from a small fixture whose numbers are worked out by hand in `test/sales-fixture.ts`.

## How clients answered

- `claude.png`: Claude listed November 2026's best customers.
- `claude_schema.png`: Claude explained the schema: the five tables and how their keys connect them.
- `chatgpt.png`: free ChatGPT explained the schema and listed November 2026's best customers.

Both clients' answers matched the expected values.

## Reflection

Learned: A messy spreadsheet repeats facts and causes update, insert and delete anomalies; normalizing to 3NF stores each fact once, and tools should run fixed SQL, never SQL written by the model.

Hard: Telling 2NF and 3NF apart was confusing at first. Seeing the anomaly queries on the flat table and where each column moved made it clear.

Next on my own: Practise writing my own SQL joins, and learn Hyperdrive and row-level security in step 6.
