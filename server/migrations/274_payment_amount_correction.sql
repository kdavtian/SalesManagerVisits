-- A payment's amount may be corrected while the cash is still with the person who collected it, in no hand-over (owner, 2026-12-27:
-- "the rep too"; money/handoffCorrections.js correctOwnAmount). Its line in the corrections then has no hand-over.
ALTER TABLE cash_handoff_corrections ALTER COLUMN handoff_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS cash_handoff_corrections_payment_idx ON cash_handoff_corrections (payment_id);
