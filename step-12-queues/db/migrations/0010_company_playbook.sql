-- Step 10: each company's playbook, the data behind its company-playbook skill
-- (src/skills/company-playbook.ts): its sales targets, its terms for particular
-- products, and the sign-off steps an order goes through.
--
-- Plain data, never instructions: a company admin writes it with the
-- update_company_playbook tool, and the server renders it into the skill as
-- quoted JSON under a heading that says so. The tool's input schema sets the
-- tight per-item limits (lengths, characters); the checks below are the
-- database's own backstop on shape and total size.
--
-- Stored where the company's other data is: the shared database for the
-- shared tier, the company's own Neon project for an enterprise company (the
-- tenant router decides). A company with no row has an empty playbook.

CREATE TABLE company_playbooks (
  org_id         text        PRIMARY KEY CHECK (org_id <> ''),
  -- [{ "metric": "revenue", "period": "month", "amount": 500000 }, ...]
  sales_targets  jsonb       NOT NULL DEFAULT '[]'
                 CHECK (jsonb_typeof(sales_targets) = 'array' AND jsonb_array_length(sales_targets) <= 6
                        AND length(sales_targets::text) <= 2000),
  -- [{ "product": "Rice 5kg", "terms": "Minimum order 10 bags." }, ...]
  product_terms  jsonb       NOT NULL DEFAULT '[]'
                 CHECK (jsonb_typeof(product_terms) = 'array' AND jsonb_array_length(product_terms) <= 20
                        AND length(product_terms::text) <= 12000),
  -- ["Orders over the sales threshold need the sales manager's approval.", ...]
  signoff_steps  jsonb       NOT NULL DEFAULT '[]'
                 CHECK (jsonb_typeof(signoff_steps) = 'array' AND jsonb_array_length(signoff_steps) <= 8
                        AND length(signoff_steps::text) <= 3000),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed it (from the tenant context, never from input).
  updated_by     text
);

-- The same single policy as every other company table (migration 0006).
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read for every member's skills/list, skills/get and resources/read; written
-- (insert the first time, update after) only by update_company_playbook,
-- which checks the admin role itself. Row-level security keeps both to the
-- caller's own company. No DELETE.
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON company_playbooks FROM CURRENT_USER;
