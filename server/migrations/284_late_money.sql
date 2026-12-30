-- Plan D1c4 (reach), docs/data-simplification-plan.md: money a rep collected while the customer was still his, sent after the hand-over.
-- Additive only.

-- 1. Whose customer it was by assignment, by date. customers.assigned_manager_id is the rule while "owner by channel" is off and kept no
--    history, so "was he the rep on that day" could not be answered. Every change is noted from now on (earlier changes are not known).
--    Plain numbers for the people: a line outlives a deleted login and never blocks deleting one.
CREATE TABLE IF NOT EXISTS customer_manager_changes (
  id             BIGSERIAL PRIMARY KEY,
  customer_id    INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  old_manager_id INTEGER,
  new_manager_id INTEGER,
  changed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_manager_changes_customer_idx ON customer_manager_changes (customer_id, id);

CREATE OR REPLACE FUNCTION note_customer_manager_change() RETURNS trigger AS $$
BEGIN
  INSERT INTO customer_manager_changes (customer_id, old_manager_id, new_manager_id) VALUES (NEW.id, OLD.assigned_manager_id, NEW.assigned_manager_id);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS customers_manager_change ON customers;
CREATE TRIGGER customers_manager_change AFTER UPDATE OF assigned_manager_id ON customers
  FOR EACH ROW WHEN (OLD.assigned_manager_id IS DISTINCT FROM NEW.assigned_manager_id) EXECUTE FUNCTION note_customer_manager_change();

-- Was the customer assigned to this person at any moment of that day (Yerevan)? The day of a hand-over belongs to both. -> until when he
-- had it ('infinity' = still), or NULL: he was not its rep that day.
CREATE OR REPLACE FUNCTION customer_manager_until(p_customer INTEGER, p_user INTEGER, p_day DATE) RETURNS TIMESTAMPTZ AS $$
  WITH spans AS (
    -- each change ends its old manager's time, which began with the change before it (none known = from the start)
    SELECT c.old_manager_id AS manager_id, lag(c.changed_at) OVER (ORDER BY c.id) AS from_at, c.changed_at AS to_at
      FROM customer_manager_changes c WHERE c.customer_id = p_customer
    UNION ALL
    SELECT k.assigned_manager_id, (SELECT max(c.changed_at) FROM customer_manager_changes c WHERE c.customer_id = p_customer), 'infinity'::timestamptz
      FROM customers k WHERE k.id = p_customer
  )
  SELECT max(to_at) FROM spans
   WHERE manager_id = p_user
     AND (from_at IS NULL OR (from_at AT TIME ZONE 'Asia/Yerevan')::date <= p_day)
     AND (to_at = 'infinity' OR (to_at AT TIME ZONE 'Asia/Yerevan')::date >= p_day)
$$ LANGUAGE sql STABLE;

-- The same while "owner by channel" is on: the person who held the customer's channel that day by the dated periods (customer_rep_was_on,
-- migration 282), and the start of the first later day it was somebody else's. For the last days only (the caller asks a week back at most).
CREATE OR REPLACE FUNCTION customer_channel_rep_until(p_customer INTEGER, p_user INTEGER, p_day DATE) RETURNS TIMESTAMPTZ AS $$
  SELECT CASE WHEN customer_rep_was_on(p_customer, p_day) = p_user THEN COALESCE(
    (SELECT min(d)::timestamp AT TIME ZONE 'Asia/Yerevan' FROM generate_series(p_day + 1, (now() AT TIME ZONE 'Asia/Yerevan')::date, '1 day') d
      WHERE customer_rep_was_on(p_customer, d::date) IS DISTINCT FROM p_user), 'infinity'::timestamptz) END
$$ LANGUAGE sql STABLE;

-- 2. A payment taken although the customer was not the rep's any more (money/lateMoney.js), and whose it was when it was entered (null =
--    nobody's). Shown to the people who approve it.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS late BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS late_rep_name TEXT;

-- 3. "Was this refusal told already?" and "what became of it?" are asked by the item's key on every retry of a phone.
CREATE INDEX IF NOT EXISTS audit_log_money_refused_idx ON audit_log (entity_id, action) WHERE action IN ('money_refused', 'money_settled');
