-- "Take Excel's value" for single records (owner, 2026-12-17; docs/data-simplification-plan.md step A3). On the differences screen of an
-- Excel sync switch (Settings > Excel sync) an admin or the CEO can take Excel's stored value for one record at a time, whether the
-- switch is on or off. This is the trace: who took which records (product ids, or customer ids for customer_tier) of which switch, when,
-- and what changed: `changes` = [{ id, fields: [{ field, from, to }] }], the app's value before and Excel's value taken, per record.
-- A table of its own: excel_sync_switch_log holds on / off changes of the switches (the screen reads its newest row per key as "turned
-- on / off by"), a take is neither. Additive only; nothing existing changes.
CREATE TABLE IF NOT EXISTS excel_take_log (
  id BIGSERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  record_ids INTEGER[] NOT NULL,
  changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  taken_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  taken_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS excel_take_log_key_idx ON excel_take_log (key, taken_at DESC);
