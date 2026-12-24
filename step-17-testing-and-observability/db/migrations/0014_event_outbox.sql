-- Step 15: the transactional outbox for events (order.created and
-- sales.threshold_reached).
--
-- ADDITIVE ONLY. Step 15 shares its Neon branches with deployed steps 10 to
-- 14 (NOTES.md), so this file only CREATES two new tables, their index,
-- policies and grants. It never alters, renames or drops an existing table.
--
-- event_outbox  one row per event, inserted in the SAME transaction as the
--               order that caused it. A rolled-back order leaves no row, so
--               it never sends an event; a committed order always has its
--               row, so a failed queue send after the commit loses nothing:
--               the next create_order in the company sends rows still
--               unpublished after a minute again.
--
-- event_id is the event's unique ID (a UUID made by the server): subscribers
-- ignore an ID they have already seen, so a queue delivering a message twice
-- delivers the event once. dedup_key stops a second row for the same fact
-- (one order.created per order, one threshold event per month and threshold).
-- The tenant envelope is on every row: org_id, actor_user_id and request_id.
--
-- company_event_settings  each company's monthly sales target. A table of its
--               own, not company_settings.sales_threshold: that is the
--               large-ORDER limit, still used by steps 10 to 14 and the
--               monthly-sales-review skill, and its meaning must not change.

CREATE TABLE event_outbox (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  -- The order events are listed in (list_recent_events' cursor).
  seq            bigint      GENERATED ALWAYS AS IDENTITY,
  event_id       uuid        NOT NULL,
  name           text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  dedup_key      text        NOT NULL CHECK (length(dedup_key) BETWEEN 1 AND 200),
  -- Small by design (src/events/types.ts).
  payload        jsonb       NOT NULL CHECK (octet_length(payload::text) <= 2000),
  -- The tenant envelope: who caused it, in which request.
  actor_user_id  text        NOT NULL CHECK (actor_user_id <> ''),
  request_id     uuid        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- Set by the queue consumer once it has offered the event to every subscriber.
  published_at   timestamptz,
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, dedup_key),
  UNIQUE (org_id, seq)
);

-- The relay looks for rows the queue never processed.
CREATE INDEX event_outbox_unpublished ON event_outbox (org_id, created_at) WHERE published_at IS NULL;

-- The same single policy as every other company table (migration 0006).
ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Inserted by the order tools, read by list_recent_events and the consumer,
-- and only published_at is ever updated. No DELETE.
GRANT SELECT, INSERT ON event_outbox TO stockroom_connector;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_connector;

CREATE TABLE company_event_settings (
  org_id                text          PRIMARY KEY CHECK (org_id <> ''),
  -- sales.threshold_reached is sent when a month's sales reach this. 0 = off.
  monthly_sales_target  numeric(14,2) NOT NULL DEFAULT 0 CHECK (monthly_sales_target >= 0),
  updated_at            timestamptz   NOT NULL DEFAULT now(),
  updated_by            text
);

ALTER TABLE company_event_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_event_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_event_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Written only by update_company_settings, which checks the admin role. No DELETE.
GRANT SELECT, INSERT, UPDATE ON company_event_settings TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON event_outbox FROM CURRENT_USER;
REVOKE TRUNCATE ON company_event_settings FROM CURRENT_USER;
