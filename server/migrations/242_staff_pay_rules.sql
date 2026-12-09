-- Staff roadmap, step C points 9 + 11 (owner, 2026-12-07 / answers of 2026-12-09): ONE dated pay rule per person. A rule = salary,
-- % basis (collected / sales / none) and %, the visit rule (+ its own minimum %), paid days off. Every change starts on a DAY
-- (from_date); the pay of a day is the rule in force on that day: the latest rule that started on or before it (before the first rule:
-- the first rule). So a change never rewrites the days before its from date.
-- to_date stays NULL until custom periods (point 12) use it.
-- staff_members keeps the rule in force TODAY (what lists and other modules read); staff_salary_history (237) stays as it is and is
-- still written for salary / % at month level, so the previous app version keeps working after a rollback.
CREATE TABLE IF NOT EXISTS staff_pay_rules (
  id                     SERIAL PRIMARY KEY,
  staff_id               INTEGER NOT NULL REFERENCES staff_members(id) ON DELETE CASCADE,
  from_date              DATE NOT NULL,
  to_date                DATE,
  fixed_salary_amd       NUMERIC(14, 2) NOT NULL DEFAULT 0,
  commission_basis       TEXT NOT NULL DEFAULT 'none' CHECK (commission_basis IN ('none', 'collected', 'sales')),
  commission_pct         NUMERIC(6, 3) NOT NULL DEFAULT 0,
  visit_based            BOOLEAN NOT NULL DEFAULT false,
  min_visit_pct          INTEGER CHECK (min_visit_pct BETWEEN 1 AND 100),
  paid_dayoffs_per_month INTEGER NOT NULL DEFAULT 0 CHECK (paid_dayoffs_per_month BETWEEN 0 AND 31),
  changed_by             INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (to_date IS NULL OR to_date >= from_date)
);
CREATE UNIQUE INDEX IF NOT EXISTS staff_pay_rules_day_idx ON staff_pay_rules (staff_id, from_date) WHERE to_date IS NULL;

-- Backfill, so no day's pay changes: every month row of staff_salary_history becomes a rule from that month's 1st, with the person's
-- CURRENT basis, visit rule, minimum % and days off (until today those applied to every month, past ones included). A person without
-- history rows gets their current terms from their start month (or 2000-01-01), as payroll read them.
INSERT INTO staff_pay_rules (staff_id, from_date, fixed_salary_amd, commission_basis, commission_pct, visit_based, min_visit_pct, paid_dayoffs_per_month, changed_by, changed_at)
SELECT h.staff_id, h.effective_month, h.fixed_salary_amd, s.commission_basis, h.commission_pct, s.visit_based, s.min_visit_pct, s.paid_dayoffs_per_month, h.changed_by, h.changed_at
  FROM staff_salary_history h JOIN staff_members s ON s.id = h.staff_id
 WHERE NOT EXISTS (SELECT 1 FROM staff_pay_rules r WHERE r.staff_id = h.staff_id);

INSERT INTO staff_pay_rules (staff_id, from_date, fixed_salary_amd, commission_basis, commission_pct, visit_based, min_visit_pct, paid_dayoffs_per_month)
SELECT s.id, date_trunc('month', COALESCE(s.start_date, DATE '2000-01-01'))::date, s.fixed_salary_amd, s.commission_basis, COALESCE(s.commission_pct, 0),
       s.visit_based, s.min_visit_pct, s.paid_dayoffs_per_month
  FROM staff_members s
 WHERE NOT EXISTS (SELECT 1 FROM staff_pay_rules r WHERE r.staff_id = s.id);
