-- Step 14: reports may cover up to three years (generate_sales_report asks
-- the user to confirm any period over a year first).
--
-- ADDITIVE ONLY. Step 14 shares its Neon branches with deployed steps 10 to
-- 13 (NOTES.md). This file only WIDENS one check: report_runs.period_to may
-- now be up to 1,100 days after period_from instead of 367. Every row the
-- older steps write still passes, and no status value is added, because
-- step 13's get_report_status reads these same rows and knows only its own
-- six statuses. Nothing is renamed or dropped apart from the old check.

DO $$
DECLARE
  old_check text;
BEGIN
  -- 0012 declared the check inline, so Postgres named it; find it by its text.
  SELECT conname INTO old_check
  FROM pg_constraint
  WHERE conrelid = 'report_runs'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%period_from + 367%';
  IF old_check IS NOT NULL THEN
    EXECUTE format('ALTER TABLE report_runs DROP CONSTRAINT %I', old_check);
  END IF;
END $$;

ALTER TABLE report_runs
  ADD CONSTRAINT report_runs_period_check
  CHECK (period_to > period_from AND period_to <= period_from + 1100);
