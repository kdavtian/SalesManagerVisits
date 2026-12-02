-- Timesheet for the accountant (owner, 2026-12-02).
-- 1. New day kinds: sick (not paid, does not use the paid-day-off allowance), vacation (paid), half_day (half the daily rate), extra (worked on a
--    Sunday / company holiday: one extra paid day). Only "extra" pays extra: an older "completed" on a Sunday / holiday (or on a day that becomes
--    a holiday later) keeps being ignored as before, so no past month changes. No data is changed here; existing marks stay valid.
ALTER TABLE staff_days DROP CONSTRAINT IF EXISTS staff_days_status_check;
ALTER TABLE staff_days ADD CONSTRAINT staff_days_status_check
  CHECK (status IN ('completed', 'dayoff', 'unpaid', 'birthday_off', 'sick', 'vacation', 'half_day', 'extra'));

-- 2. Pay terms by month: a salary (or commission %) change applies from the month it was made; earlier months keep what they had.
--    The terms of month M = the row with the latest effective_month <= M (before the first row: the first row). staff_members keeps the
--    current values (what the People form shows). Changes are still logged in staff_audit (pay_settings_changed), not here.
CREATE TABLE IF NOT EXISTS staff_salary_history (
  staff_id          INTEGER NOT NULL REFERENCES staff_members(id) ON DELETE CASCADE,
  effective_month   DATE NOT NULL CHECK (EXTRACT(DAY FROM effective_month) = 1),   -- the first day of the month the terms start
  fixed_salary_amd  NUMERIC(14, 2) NOT NULL,
  commission_pct    NUMERIC(6, 3) NOT NULL DEFAULT 0,
  changed_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, effective_month)
);

-- Backfill: everybody's current terms, in force from their start (so no month's pay changes today).
INSERT INTO staff_salary_history (staff_id, effective_month, fixed_salary_amd, commission_pct)
SELECT id, date_trunc('month', COALESCE(start_date, DATE '2000-01-01'))::date, fixed_salary_amd, COALESCE(commission_pct, 0)
FROM staff_members
ON CONFLICT (staff_id, effective_month) DO NOTHING;
