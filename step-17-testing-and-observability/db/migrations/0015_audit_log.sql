-- Step 16: the audit log. Who called which tool, when, and how it ended.
--
-- ADDITIVE ONLY. Step 16 shares its Neon branches with deployed steps 10 to
-- 15 (NOTES.md), so this file only CREATES one new table, its index, policy
-- and grant. It never alters, renames or drops an existing table.
--
-- Never the arguments, the result, a name, an email or a secret. actor_id is
-- the person's internal ID (their name stays in the sign-in database), or the
-- name of the service for work with no person behind it.
--
-- APPEND-ONLY for the Worker: its role gets INSERT and nothing else, not even
-- SELECT. To read it, use the owner role in Neon's SQL editor (SECURITY.md).

CREATE TABLE audit_log (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  id           bigint      GENERATED ALWAYS AS IDENTITY,
  -- The database's clock, not a value the Worker sends.
  at           timestamptz NOT NULL DEFAULT now(),
  request_id   uuid        NOT NULL,
  actor_kind   text        NOT NULL CHECK (actor_kind IN ('user', 'service')),
  actor_id     text        NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 200),
  -- The OAuth client that made the call (for example Claude's). Null for a service.
  app          text        CHECK (length(app) <= 500),
  action       text        NOT NULL CHECK (length(action) BETWEEN 1 AND 64),
  outcome      text        NOT NULL CHECK (outcome IN ('ok', 'asked', 'declined', 'refused', 'rate_limited', 'invalid', 'error')),
  duration_ms  integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, id)
);

-- "What happened in this company last week?"
CREATE INDEX audit_log_by_time ON audit_log (org_id, at);

-- The same single policy as every other company table (migration 0006).
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT INSERT ON audit_log TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;
