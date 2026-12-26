-- 0003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends on the
-- WHOLE key, not on part of it.
--
-- What breaks it in staging.order_lines_1nf, whose key is (order_no, product)
-- within a company:
--   * order_date, customer_name, customer_email and customer_city depend on
--     order_no alone. They are facts about the ORDER, repeated on every line.
--   * category depends on product alone. It is a fact about the PRODUCT,
--     repeated on every line that sells it.
--   * quantity and unit_price need both parts: how many of THIS product, at
--     what price, in THIS order. They stay on the line.
--
-- Fix: move each group of facts to a table whose key it depends on.

-- Facts about an order: key (org_id, order_no).
CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

COMMENT ON TABLE staging.orders_2nf IS
  '2NF: one row per order. The customer''s name and city still depend on the email, not on the order (fixed in 3NF).';

-- Facts about a product: key (org_id, product).
CREATE TABLE staging.products_2nf (
  org_id     text          NOT NULL,
  product    text          NOT NULL,
  category   text          NOT NULL,
  -- The catalog price: what the product sells for TODAY. The spreadsheet has
  -- no catalog, so we take the price of the product's most recent sale.
  list_price numeric(12,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product)
);

COMMENT ON TABLE staging.products_2nf IS '2NF: one row per product, with its category and current catalog price.';

-- Facts that need the whole key: key (org_id, order_no, product).
CREATE TABLE staging.order_lines_2nf (
  org_id     text          NOT NULL,
  order_no   text          NOT NULL,
  product    text          NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- The price this line was SOLD at. It depends on the order and the product
  -- together (prices changed in July), so it stays here. See 0004.
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product) REFERENCES staging.products_2nf (org_id, product)
);

COMMENT ON TABLE staging.order_lines_2nf IS '2NF: one row per product in an order: quantity and the price it sold at.';

-- One row per order. Every line of an order carries the same order facts, so
-- DISTINCT ON keeps one of them; ORDER BY makes the choice repeatable.
INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_no)
  org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf
ORDER BY org_id, order_no, product;

-- One row per product, with the price of its latest sale as the catalog price.
INSERT INTO staging.products_2nf (org_id, product, category, list_price)
SELECT DISTINCT ON (org_id, product)
  org_id, product, category, unit_price
FROM staging.order_lines_1nf
ORDER BY org_id, product, order_date DESC, order_no DESC;

-- The lines keep only what depends on the whole key.
INSERT INTO staging.order_lines_2nf (org_id, order_no, product, quantity, unit_price)
SELECT org_id, order_no, product, quantity, unit_price
FROM staging.order_lines_1nf;
