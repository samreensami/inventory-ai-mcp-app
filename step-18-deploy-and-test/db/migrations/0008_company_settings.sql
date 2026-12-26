-- Step 7: each company's own settings (book lesson 19.11): rules and numbers
-- that differ per company, kept as data, so no company needs its own code.
--
-- Stored where the company's other data is: the shared database for the
-- shared tier, the company's own Neon project for an enterprise company (the
-- tenant router decides). Cached in Workers KV under org:<orgId>:settings.
--
-- A company with no row uses the defaults below; the row is written the first
-- time an admin changes a setting.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id <> ''),
  -- ISO 4217 code that money is reported in, e.g. PKR, USD.
  currency                char(3)       NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's fiscal year starts: 1 = January ... 7 = July (Pakistan's).
  fiscal_year_start_month smallint      NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order total at or above this counts as a large sale. 0 = no threshold.
  sales_threshold         numeric(14,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The user who last changed them (from the tenant context, never from input).
  updated_by              text
);

-- The same single policy as every other company table (migration 0006).
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read by every member; written (insert the first time, update after) only
-- by update_company_settings, which checks the admin role itself. Row-level
-- security keeps both to the caller's own company. No DELETE.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;
