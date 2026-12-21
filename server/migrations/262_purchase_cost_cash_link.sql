-- Real landed cost, step C6 (owner 2026-12-21; docs/data-simplification-plan.md Phase C). An extra cost of a purchase (freight, unloading,
-- customs ...) is linked to the Cashflow row that paid it, so the money is typed once: on the Cashflow screen ("For purchase") or on the
-- purchase ("Paid now from" / "Link a Cashflow row"). A correction on either side changes both in one save (money/purchaseCashLink.js).
-- Only app rows (origin manual / bank) are linked: the Excel rows are deleted and inserted again at every Excel sync.
-- Additive only: nothing is dropped, renamed or rewritten. A deleted Cashflow row leaves its cost unpaid (ON DELETE SET NULL).
ALTER TABLE purchase_costs ADD COLUMN IF NOT EXISTS cash_entry_id INTEGER REFERENCES cash_entries(id) ON DELETE SET NULL;
-- one Cashflow row pays one cost
CREATE UNIQUE INDEX IF NOT EXISTS purchase_costs_cash_entry_uq ON purchase_costs (cash_entry_id) WHERE cash_entry_id IS NOT NULL;
