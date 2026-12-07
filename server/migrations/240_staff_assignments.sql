-- Staff roadmap, step B (docs/staff-roadmap.md points 4 and 7; owner, 2026-12-06): ONE dated list says whose a sales direction (later:
-- a single client) is. Pay counts a payment or a sale for the person whose row covers its day.
CREATE TABLE IF NOT EXISTS staff_assignments (
  id              SERIAL PRIMARY KEY,
  staff_id        INTEGER NOT NULL REFERENCES staff_members(id) ON DELETE CASCADE,
  channel_code    TEXT,          -- sales_channels.code (the Sales Rep text of the Excel rows)
  erp_customer_id TEXT,          -- a single client given to the person (point 6)
  from_date       DATE NOT NULL,
  to_date         DATE,          -- NULL = still theirs
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((channel_code IS NOT NULL) <> (erp_customer_id IS NOT NULL)),
  CHECK (to_date IS NULL OR to_date >= from_date)
);
CREATE INDEX IF NOT EXISTS staff_assignments_staff_idx ON staff_assignments (staff_id);
CREATE INDEX IF NOT EXISTS staff_assignments_channel_idx ON staff_assignments (lower(channel_code)) WHERE channel_code IS NOT NULL;

-- Everybody keeps exactly the directions their % is counted from today (the typed list), from their first day on: no pay changes.
-- The old column stays as it was (nothing reads it any more).
-- A typed list always won over the "all" flag; a row holding both (not reachable from the app) keeps being paid from its list.
UPDATE staff_members SET commission_all_channels = false WHERE commission_all_channels AND COALESCE(cardinality(commission_channels), 0) > 0;
INSERT INTO staff_assignments (staff_id, channel_code, from_date)
SELECT s.id, ch, COALESCE(s.start_date, DATE '2000-01-01')
  FROM staff_members s, LATERAL (SELECT DISTINCT ON (lower(trim(x))) trim(x) AS ch FROM unnest(s.commission_channels) AS x WHERE trim(x) <> '' ORDER BY lower(trim(x))) c
 WHERE NOT EXISTS (SELECT 1 FROM staff_assignments a WHERE a.staff_id = s.id);
