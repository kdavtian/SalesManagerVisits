-- Corrections of a cash hand-over (owner, 2026-12-27: "admin should be able to return back if something done by mistake ... with notes").
-- One row per hand-over touched: what was changed, from which amount to which, why and by whom. money/handoffCorrections.js.
--   amount         the payment's real amount (a part was collected, or a typing mistake)
--   not_collected  the money was never collected: the payment is refused, the customer owes it again
--   not_handed     collected, but still with the person who collected it: the payment leaves the hand-over
--   undo           the hand-over's confirmation was a mistake: it waits for its receiver again
CREATE TABLE IF NOT EXISTS cash_handoff_corrections (
  id            SERIAL PRIMARY KEY,
  handoff_id    INTEGER NOT NULL REFERENCES cash_handoffs(id) ON DELETE CASCADE,
  payment_id    INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  action        TEXT NOT NULL CHECK (action IN ('amount', 'not_collected', 'not_handed', 'undo')),
  old_amd       NUMERIC(14, 2),
  new_amd       NUMERIC(14, 2),
  customer_name TEXT,
  reason        TEXT NOT NULL,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cash_handoff_corrections_handoff_idx ON cash_handoff_corrections (handoff_id, id);

-- The accounting group already has this sheet's number (posted_at is emptied when a corrected sheet is to go out again): when it no longer
-- stands, it is called back there.
ALTER TABLE cash_sheets ADD COLUMN IF NOT EXISTS was_posted BOOLEAN NOT NULL DEFAULT false;
