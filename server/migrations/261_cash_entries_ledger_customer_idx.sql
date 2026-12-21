-- The accountant's customer payments typed in the app's cash ledger lower the live debt (owner, 2026-12-21; money/liveDebt.js ledgerPairs).
-- The live debt looks them up by customer for every customer card, credit check and paper: an index on exactly that lookup (the trimmed
-- customer id, the app's own money-in rows), small because Excel rows are left out.
CREATE INDEX IF NOT EXISTS cash_entries_app_income_customer_idx
  ON cash_entries (btrim(erp_customer_id), entry_date)
  WHERE origin <> 'excel' AND amount_amd > 0;
