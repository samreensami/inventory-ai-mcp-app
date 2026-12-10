-- 0004: third normal form (3NF): the design the server uses.
--
-- Rule: no column depends on another NON-key column. Each fact is stored
-- once, in the table it describes.
--
-- What breaks it in the 2NF tables:
--   * In staging.orders_2nf, customer_name and customer_city depend on
--     customer_email, which is not the key (order_no is). So a customer's
--     city is stored once per order, and Lahore Mart ended up with two cities.
--   * In staging.products_2nf, category is a plain name typed on every
--     product. It already depends only on the key, but renaming a category
--     would mean editing every product in it, and a category can't exist
--     before it has a product. We give categories their own table too.
--
-- Fix: customers, categories, products, orders and order_items, in the
-- public schema. Every table carries org_id, and the company is part of every
-- primary key and every foreign key (book lesson 19.7), so a row can never
-- point at another company's row: the database itself refuses it.
--
-- Each table gets a short numeric ID (an "identity" column the database fills
-- in), and the business's own identifier (email, product name, order number)
-- stays unique per company with a UNIQUE constraint.

CREATE TABLE categories (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (trim(name) <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (trim(name) <> ''),
  email       text   NOT NULL CHECK (email LIKE '_%@_%'),
  city        text   NOT NULL CHECK (trim(city) <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  product_id  bigint        GENERATED ALWAYS AS IDENTITY,
  category_id bigint        NOT NULL,
  name        text          NOT NULL CHECK (trim(name) <> ''),
  -- What the product sells for today. Changing it never touches past sales.
  list_price  numeric(12,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  -- org_id is part of the foreign key: a product can only be in a category
  -- of its OWN company.
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  order_id    bigint GENERATED ALWAYS AS IDENTITY,
  order_no    text   NOT NULL CHECK (trim(order_no) <> ''),
  customer_id bigint NOT NULL,
  order_date  date   NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  order_id   bigint        NOT NULL,
  line_no    smallint      NOT NULL CHECK (line_no > 0),
  product_id bigint        NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- A COPY ON PURPOSE. This repeats the product's price, which 3NF says not
  -- to do, but it is a different fact: the price this line was SOLD at, not
  -- today's catalog price. If we looked the price up in products instead,
  -- July's price rise would silently change every older invoice and every
  -- past month's revenue.
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  -- The same product appears at most once per order; buy more by raising quantity.
  UNIQUE (org_id, order_id, product_id),
  -- Deleting an order deletes its lines; a line can't outlive its order.
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Indexes for the foreign keys the business questions join and filter on.
-- (Each primary key and UNIQUE constraint already has its own index.)
CREATE INDEX products_category_idx ON products (org_id, category_id);
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx ON orders (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Plain-English descriptions, which the describe_schema tool reads back.
COMMENT ON TABLE categories IS 'Product categories, one row per category per company.';
COMMENT ON TABLE customers IS 'The businesses a company sells to. Name and city are stored once, here.';
COMMENT ON TABLE products IS 'The catalog: each product, its category and its current list price.';
COMMENT ON TABLE orders IS 'One row per sales order: who bought, and when.';
COMMENT ON TABLE order_items IS
  'One row per product in an order: quantity and the unit price it was sold at (kept on purpose, so price changes never rewrite history).';

-- Move the data in, using the business identifiers to find each new ID.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category
FROM staging.products_2nf
ORDER BY org_id, category;

-- One row per customer. When the orders disagree (Lahore Mart's two cities,
-- Margalla Grocers' two spellings), we keep what the LATEST order says,
-- because that is the customer's current state.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_no DESC;

INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product, p.list_price
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.category
ORDER BY p.org_id, p.product;

INSERT INTO orders (org_id, order_no, customer_id, order_date)
SELECT o.org_id, o.order_no, cu.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS cu ON cu.org_id = o.org_id AND cu.email = o.customer_email
ORDER BY o.org_id, o.order_date, o.order_no;

-- Line numbers restart at 1 in each order (the 1NF split lost the
-- spreadsheet's own order of lines, so we number them by product name).
INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT
  l.org_id, o.order_id,
  row_number() OVER (PARTITION BY l.org_id, l.order_no ORDER BY l.product),
  p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN orders AS o ON o.org_id = l.org_id AND o.order_no = l.order_no
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product;
