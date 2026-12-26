-- Step 12: background order imports (bulk_import_orders, the queue consumer
-- and get_import_status).
--
-- ADDITIVE ONLY. Step 12 shares its Neon branches with deployed steps 10 and
-- 11 (NOTES.md), so this file only CREATES two new tables, their indexes,
-- policies and grants. It never alters, renames or drops an existing table:
-- orders and order_items are untouched, so steps 10 and 11 run as before.
--
-- imports       one row per import: who started it, how many rows, and
--               whether it is still running, finished, or was stopped.
-- import_rows   one row per CSV row once it has been processed: imported
--               (with the order it created) or failed (with a reason).
--               Its primary key (org_id, import_id, row_no) is what makes the
--               consumer idempotent: a queue message delivered twice finds
--               its rows already there and creates no second order.

CREATE TABLE imports (
  org_id          text        NOT NULL CHECK (org_id <> ''),
  import_id       uuid        NOT NULL,
  -- The user who started it, from the tenant context (never from input).
  -- get_import_status shows a user only their own imports.
  started_by      text        NOT NULL CHECK (started_by <> ''),
  total_rows      integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  batches         integer     NOT NULL CHECK (batches BETWEEN 1 AND 20),
  status          text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'stopped')),
  -- Why an import was stopped (the user was removed or demoted, or the queue
  -- refused it). NULL unless status = 'stopped'.
  stopped_reason  text        CHECK (length(stopped_reason) <= 500),
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK ((status = 'stopped') = (stopped_reason IS NOT NULL))
);

-- get_import_status with no ID lists the user's latest imports.
CREATE INDEX imports_by_user ON imports (org_id, started_by, created_at DESC);

CREATE TABLE import_rows (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  import_id   uuid        NOT NULL,
  row_no      integer     NOT NULL CHECK (row_no BETWEEN 1 AND 1000),
  status      text        NOT NULL CHECK (status IN ('imported', 'failed')),
  -- The order this row created. No foreign key to orders on purpose: that
  -- would tie the existing orders table to this one (and step 10/11's
  -- deletes, if any, to step 12's rows).
  order_id    bigint,
  error       text        CHECK (length(error) <= 300),
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  CHECK ((status = 'imported' AND order_id IS NOT NULL AND error IS NULL)
      OR (status = 'failed' AND order_id IS NULL AND error IS NOT NULL))
);

-- The same single policy as every other company table (migration 0006).
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- bulk_import_orders inserts the import; the consumer updates its status and
-- inserts its rows; get_import_status reads both. No DELETE, and import_rows
-- are never updated: a processed row stays as it was recorded.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_connector;
GRANT SELECT, INSERT ON import_rows TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON imports FROM CURRENT_USER;
REVOKE TRUNCATE ON import_rows FROM CURRENT_USER;
