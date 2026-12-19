-- Overhead items re-measured every month from the cash ledger (owner, 2026-12-19; docs/data-simplification-plan.md step B5).
-- Rules: server/src/products/overheadFromLedger.js (the job, the proposals), overheadMeasure.js (the maths), overheadState.js (mapping and
-- freeze). The values themselves stay in app_settings.cost_model and are only ever written by costModelStore.js setCostModel (one writer).
-- Additive only: nothing is dropped, renamed or rewritten.
--
-- Why its own tables and not more fields inside app_settings.cost_model: phones on the previous app send the WHOLE overhead list back on
-- every save (PUT /api/settings/cost-model); a flag stored inside that list would be wiped by an old phone. A freeze also must not count as
-- a change of the model (it would bump cost_model_version and refuse somebody's open edit with 409).

-- 1. Which cash-ledger categories make each overhead item: DATA, so it can be edited later (follow-up: an editing screen in Settings).
--    categories = lower-case category names. A name is looked up in cash_categories, else in cash_category_aliases (a renamed or merged
--    category leaves its old name there), so the mapping survives a rename or a merge. A mapped category counts with its subcategories.
--    An empty list = the item is not measured: it keeps the value typed by hand.
--    subtract_commission = the commissions the app pays are taken out of the spend (salaries are paid WITH the commission in them; the
--    cost model counts commissions separately).
--    frozen = the monthly job never changes this item (it is still measured and shown). A hand edit of a measured item freezes it.
CREATE TABLE IF NOT EXISTS cost_overhead_rules (
  item_id TEXT PRIMARY KEY,
  categories TEXT[] NOT NULL DEFAULT '{}',
  subtract_commission BOOLEAN NOT NULL DEFAULT false,
  frozen BOOLEAN NOT NULL DEFAULT false,
  frozen_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  frozen_at TIMESTAMPTZ,
  frozen_reason TEXT CHECK (frozen_reason IS NULL OR frozen_reason IN ('manual', 'hand_edit')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The owner's default mapping (2026-12-19). payroll_tax, ecology_fee and vehicle_dep are not measured (no ledger category of their own yet).
INSERT INTO cost_overhead_rules (item_id, categories, subtract_commission) VALUES
  ('payroll', ARRAY['salary'], true),
  ('payroll_tax', '{}', false),
  ('office', ARRAY['office', 'other'], false),
  ('marketing', ARRAY['marketing'], false),
  ('ecology_fee', '{}', false),
  ('finance', ARRAY['interest'], false),
  ('fuel', ARRAY['fuel'], false),
  ('maintenance', ARRAY['maintenance'], false),
  ('vehicle_dep', '{}', false)
ON CONFLICT (item_id) DO NOTHING;

-- 2. Every measurement: the 12 full months it covers, what was measured (per item: value, spend, categories), the denominators and the
--    commission per month (breakdown), and what happened to each item (outcome). trigger: schedule (the 1st) | manual ("Recalculate now").
--    status: done (measured: applied, proposed or nothing changed) | not_enough_data (measured, fewer than 12 months of ledger or sales:
--    nothing applied) | waiting_for_data (a scheduled run found last month not in yet -- no ledger row from its 25th on, or no sales
--    synced after it ended -- and measured nothing). Only a "done" scheduled run takes the window's slot: the other two are tried again
--    the next day, until the 7th.
CREATE TABLE IF NOT EXISTS cost_overhead_runs (
  id BIGSERIAL PRIMARY KEY,
  period_from DATE NOT NULL,
  period_to DATE NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  run_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  run_on DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Yerevan')::date), -- the Yerevan day the run counts for (a retry: once a day)
  status TEXT NOT NULL CHECK (status IN ('done', 'not_enough_data', 'waiting_for_data')),
  measured JSONB NOT NULL DEFAULT '{}'::jsonb,
  breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
  outcome JSONB NOT NULL DEFAULT '{}'::jsonb,
  note TEXT
);
CREATE INDEX IF NOT EXISTS cost_overhead_runs_at_idx ON cost_overhead_runs (ran_at DESC, id DESC);
-- the monthly run happens once per window, also with two server copies (only a run that measured: a retry is not blocked)
CREATE UNIQUE INDEX IF NOT EXISTS cost_overhead_runs_schedule_uq ON cost_overhead_runs (period_to) WHERE trigger = 'schedule' AND status = 'done';

-- 3. A measured value more than 25 % away from the current one waits here until admin, CEO or accountant confirms or rejects it.
--    At most one pending proposal per item: a newer run, a hand edit or a freeze closes the older one (status superseded).
--    A rejected row is remembered: no run proposes the same value for the same item and window again (overheadMeasure.js decideItems).
CREATE TABLE IF NOT EXISTS cost_overhead_proposals (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT NOT NULL REFERENCES cost_overhead_runs(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  old_value NUMERIC NOT NULL,
  new_value NUMERIC NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'superseded')),
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cost_overhead_proposals_pending_uq ON cost_overhead_proposals (item_id) WHERE status = 'pending';
