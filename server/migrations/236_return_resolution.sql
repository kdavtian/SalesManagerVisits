-- What happens to a return (owner, 2026-12-02: "After return the total amount is not changing. It should suggest change total amount or schedule
-- new product supply to fill the order."). The person asks each time:
--   credit      -- the total is reduced: the return's credit_amd lowers what the customer owes (the behaviour before this migration)
--   replacement -- the same goods are delivered again: approving the return creates a new order for the same customer with the returned lines
--                  at the return's own unit price (unit_credit_amd), so its total equals credit_amd; credit and new order cancel each other.
-- orders.total_amd is never changed (Excel stays the money truth; the ERP match compares totals). orderReturns.js / returnReplacement.js.
ALTER TABLE order_returns ADD COLUMN IF NOT EXISTS resolution TEXT NOT NULL DEFAULT 'credit' CHECK (resolution IN ('credit', 'replacement'));
ALTER TABLE order_returns ADD COLUMN IF NOT EXISTS replacement_order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL;

-- The replacement order points back at its return; at most one order per return (the database guard behind the idempotent approval).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS replacement_for_return_id INTEGER REFERENCES order_returns(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_replacement_for_return_uidx ON orders (replacement_for_return_id) WHERE replacement_for_return_id IS NOT NULL;
