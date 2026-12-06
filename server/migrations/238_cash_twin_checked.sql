-- Cashflow "possibly entered twice" (owner, 2026-12-06: "user should also be able to mark checked, everything is ok").
-- A row made in the app that Excel holds too is listed as a possible duplicate until it is deleted. Sometimes both are real (two equal
-- payments of one customer on one day): the person says so once, and the row is not listed again.
ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS twin_checked_at TIMESTAMPTZ;
ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS twin_checked_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
-- how many Excel rows matched when it was checked: one more later (the second payment typed into Excel too) lists the row again
ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS twin_checked_n INTEGER;

ALTER TABLE cash_entry_log DROP CONSTRAINT IF EXISTS cash_entry_log_action_check;
ALTER TABLE cash_entry_log ADD CONSTRAINT cash_entry_log_action_check
  CHECK (action IN ('create', 'update', 'delete', 'request', 'approve', 'reject', 'twin_ok'));
