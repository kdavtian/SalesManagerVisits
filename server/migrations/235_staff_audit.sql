-- Improvement plan 1.8 (owner, 2026-11-29: "log only"): who may edit pay stays as it is (admin, CEO, accountant), but every change to a
-- person's pay settings and every premium / bonus / deduction added or removed is written here: who, when, before, after, and the reason
-- when one is given. Admin and the CEO read it in the "History" sheet of the person's Staff page (team/staffAudit.js).
-- staff_id has no foreign key on purpose: the history of a person outlives the person's row (a deleted person keeps their log).
CREATE TABLE IF NOT EXISTS staff_audit (
  id          SERIAL PRIMARY KEY,
  staff_id    INTEGER,                                         -- NULL for a company-wide rule (min visit %)
  staff_name  TEXT,                                            -- the person's name at the time, kept when the person is deleted
  action      TEXT NOT NULL,                                   -- person_created | pay_settings_changed | person_deleted | item_added | item_deleted | pay_key_linked | rules_changed
  item_id     INTEGER,                                         -- the staff_pay_items row, for item_added / item_deleted
  before      JSONB,
  after       JSONB,
  reason      TEXT,
  actor_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_name  TEXT,                                            -- kept when the user is deleted
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS staff_audit_staff_idx ON staff_audit (staff_id, created_at DESC);

-- A removed premium / bonus / deduction is kept (hidden from the month's pay, still in the log) instead of being erased.
ALTER TABLE staff_pay_items ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE staff_pay_items ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE staff_pay_items ADD COLUMN IF NOT EXISTS delete_reason TEXT;

-- "Not a duplicate" (owner, 2026-11-29): admin / CEO mark a flagged bonus claim as a separate real bonus, so payroll counts it even when a
-- hand-typed bonus of the same amount exists. The mark and its undo are logged in staff_audit.
ALTER TABLE bonus_reward_claims ADD COLUMN IF NOT EXISTS payroll_not_duplicate BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE bonus_reward_claims ADD COLUMN IF NOT EXISTS payroll_not_duplicate_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE bonus_reward_claims ADD COLUMN IF NOT EXISTS payroll_not_duplicate_at TIMESTAMPTZ;
