-- 0002: first normal form (1NF).
--
-- Rule: every cell holds ONE value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: 12 rows put a whole order in one row,
-- so `product`, `category`, `quantity` and `unit_price` hold lists such as
-- 'Moong Dal 1kg, Green Tea 25 bags, Chana Dal 1kg'. You can't sum a quantity
-- of '7, 1, 7' or find every order of Green Tea with a simple WHERE.
--
-- Fix: one row per product per order, each value in its own typed column.
-- The key becomes (org_id, order_no, product): one line per product in an order.

CREATE TABLE staging.order_lines_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product        text          NOT NULL,
  category       text          NOT NULL,
  -- Now that a cell holds one value, it can have a real type and a rule.
  quantity       integer       NOT NULL CHECK (quantity > 0),
  unit_price     numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product)
);

COMMENT ON TABLE staging.order_lines_1nf IS
  '1NF: one product per row and one value per cell. Customer and product details still repeat.';

-- Split every list cell into its parts. unnest() with several arrays walks
-- them side by side, so the 1st product goes with the 1st category, the 1st
-- quantity and the 1st price. A row with a single value is a list of one,
-- so the same statement handles both kinds of row.
INSERT INTO staging.order_lines_1nf
  (org_id, order_no, order_date, customer_name, customer_email, customer_city,
   product, category, quantity, unit_price)
SELECT
  f.org_id, f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
  trim(part.product), trim(part.category), trim(part.quantity)::integer, trim(part.unit_price)::numeric(12,2)
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product, ','),
  string_to_array(f.category, ','),
  string_to_array(f.quantity, ','),
  string_to_array(f.unit_price, ',')
) AS part(product, category, quantity, unit_price);
