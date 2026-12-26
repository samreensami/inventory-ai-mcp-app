-- Step 13: sales reports built by the generate_sales_report Workflow
-- (start_sales_report, get_report_status, approve_report).
--
-- ADDITIVE ONLY. Step 13 shares its Neon branches with deployed steps 10 to
-- 12 (NOTES.md), so this file only CREATES three new tables, their index,
-- policies and grants. It never alters, renames or drops an existing table.
--
-- report_runs   one row per Workflow run (run_id = the Workflow instance ID):
--               who started it, the period, its status, the step it is on,
--               and why it stopped if it did. get_report_status reads it.
-- report_parts  one row per page of orders the Workflow has read: that page's
--               totals by month, product and customer. Steps pass only small
--               references (a page number and a cursor); the numbers live here.
--               Keyed by (org_id, run_id, page_no), so a retried page step
--               overwrites its own row instead of counting the page twice.
-- reports       the finished report, one per run, keyed by run ID and written
--               with an upsert, so a retried "compute totals" step leaves the
--               same single row.

CREATE TABLE report_runs (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  run_id        uuid        NOT NULL,
  -- The user who started it, from the tenant context (never from input).
  started_by    text        NOT NULL CHECK (started_by <> ''),
  period_from   date        NOT NULL,
  -- Exclusive end. At most a year (366 days, plus one for the exclusive end).
  period_to     date        NOT NULL CHECK (period_to > period_from AND period_to <= period_from + 367),
  status        text        NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step  text        NOT NULL DEFAULT 'starting' CHECK (length(current_step) BETWEEN 1 AND 100),
  -- Why it ended without publishing. NULL unless refused, expired or failed.
  error         text        CHECK (length(error) <= 500),
  approved_by   text        CHECK (approved_by <> ''),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  PRIMARY KEY (org_id, run_id),
  CHECK ((status IN ('refused', 'expired', 'failed')) = (error IS NOT NULL))
);

-- get_report_status with no run_id lists the company's latest runs.
CREATE INDEX report_runs_latest ON report_runs (org_id, created_at DESC);

CREATE TABLE report_parts (
  org_id       text          NOT NULL CHECK (org_id <> ''),
  run_id       uuid          NOT NULL,
  page_no      integer       NOT NULL CHECK (page_no BETWEEN 1 AND 1000),
  orders       integer       NOT NULL CHECK (orders >= 0),
  revenue      numeric(14,2) NOT NULL CHECK (revenue >= 0),
  -- [{month, orders, revenue}], [{product, quantity, revenue}], [{customer, orders, revenue}]
  by_month     jsonb         NOT NULL,
  by_product   jsonb         NOT NULL,
  by_customer  jsonb         NOT NULL,
  read_at      timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id, page_no),
  FOREIGN KEY (org_id, run_id) REFERENCES report_runs (org_id, run_id)
);

CREATE TABLE reports (
  org_id         text          NOT NULL CHECK (org_id <> ''),
  run_id         uuid          NOT NULL,
  -- The report belongs to the user who started the run.
  started_by     text          NOT NULL CHECK (started_by <> ''),
  period_from    date          NOT NULL,
  period_to      date          NOT NULL,
  orders         integer       NOT NULL CHECK (orders >= 0),
  revenue        numeric(14,2) NOT NULL CHECK (revenue >= 0),
  by_month       jsonb         NOT NULL,
  top_products   jsonb         NOT NULL,
  top_customers  jsonb         NOT NULL,
  created_at     timestamptz   NOT NULL DEFAULT now(),
  updated_at     timestamptz   NOT NULL DEFAULT now(),
  -- Set by the publish step, only after the approver's and starter's rights are re-checked.
  published_at   timestamptz,
  published_by   text          CHECK (published_by <> ''),
  PRIMARY KEY (org_id, run_id),
  FOREIGN KEY (org_id, run_id) REFERENCES report_runs (org_id, run_id),
  CHECK ((published_at IS NULL) = (published_by IS NULL))
);

-- The same single policy as every other company table (migration 0006).
ALTER TABLE report_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON report_runs
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE report_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON report_parts
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Inserted, upserted (INSERT ... ON CONFLICT DO UPDATE needs UPDATE) and read.
-- No DELETE anywhere: a run, its pages and its report stay as recorded.
GRANT SELECT, INSERT, UPDATE ON report_runs TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON report_parts TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON report_runs FROM CURRENT_USER;
REVOKE TRUNCATE ON report_parts FROM CURRENT_USER;
REVOKE TRUNCATE ON reports FROM CURRENT_USER;
