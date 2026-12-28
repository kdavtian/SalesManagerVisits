-- A person's cash expense recorded in Cashflow (docs/money-plan.md M4, owner 2026-12-28: "expenses connected to Cashflow"): the row that
-- records it, who recorded it and when. One row records one expense. row_made: the app made the row for it (it goes when the expense is taken
-- out of Cashflow); false = a row somebody typed was tied to it (it stays).
-- The row cannot disappear under the expense: Cashflow refuses to delete it (money/cashEntryStore.js), and so does the database.
ALTER TABLE cash_expenses
  ADD COLUMN IF NOT EXISTS cash_entry_id INTEGER REFERENCES cash_entries(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS row_made BOOLEAN,
  ADD COLUMN IF NOT EXISTS recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS cash_expenses_entry_uq ON cash_expenses (cash_entry_id) WHERE cash_entry_id IS NOT NULL;
