-- The audit library (owner, 2026-12-28: "a logs library where all logs are recorded for audit purposes", kept apart in the admin panel).
-- What no history table held: sign-ins, people and their roles, settings, deletions, downloads, cash expenses. The page reads it together with
-- the histories that exist already (server/src/system/auditLibrary.js). No foreign keys: a line outlives the person and the thing it is about.
CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id     INTEGER,
  user_name   TEXT,
  area        TEXT NOT NULL CHECK (area IN ('money', 'orders', 'customers', 'products', 'team', 'security', 'settings', 'files', 'other')),
  action      TEXT NOT NULL,
  entity      TEXT,
  entity_id   TEXT,
  label       TEXT,
  amount_amd  NUMERIC(16, 2),
  before      JSONB,
  after       JSONB,
  reason      TEXT,
  ip          TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC, id DESC);

-- A line once written stays as it is: the database refuses to change, delete or empty it, whoever asks (also this app).
CREATE OR REPLACE FUNCTION audit_log_is_final() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log lines are never changed or deleted';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_log_no_change ON audit_log;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_is_final();
DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_final();

-- an order deleted by admin takes its status history with it: the history is kept with the deletion (a payment's already is)
ALTER TABLE deleted_orders_log ADD COLUMN IF NOT EXISTS history JSONB;

-- The histories are read newest first by the page: an index on their time (they had one per payment / order / product only).
CREATE INDEX IF NOT EXISTS payment_status_history_at_idx ON payment_status_history (changed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS cash_entry_log_at_idx ON cash_entry_log (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS cash_handoff_events_at_idx ON cash_handoff_events (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS order_status_history_at_idx ON order_status_history (changed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS product_price_history_at_idx ON product_price_history (changed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS product_cost_log_at_idx ON product_cost_log (changed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS staff_audit_at_idx ON staff_audit (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS purchase_log_at_idx ON purchase_log (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS customer_level_audit_at_idx ON customer_level_audit (changed_at DESC, id DESC);
