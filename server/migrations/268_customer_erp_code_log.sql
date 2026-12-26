-- Plan step X3b (docs/data-simplification-plan.md, Phase X; owner decision 2026-12-25): every customer with an order keeps needing an ERP
-- (Excel) code, also while the Excel is stopped. While the Excel is stopped the app suggests the next free code after an order is
-- submitted for a customer without one (customers/erpCode.js). Every code given or changed in the app is written here: who, when, the old
-- and the new code, from where ('order' = the sheet after an order / the draft's Submit, 'card' = the customer card's "Give a code",
-- 'customer_edit' = Account settings, 'create' = typed when the customer was added), and the order it was given for.
CREATE TABLE IF NOT EXISTS customer_erp_code_log (
  id          SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  old_code    TEXT,
  new_code    TEXT,
  source      TEXT NOT NULL CHECK (source IN ('order', 'card', 'customer_edit', 'create')),
  order_id    INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  suggested   TEXT, -- the code the app suggested at that moment (null when none was asked for)
  changed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  other_channel TEXT, -- the Excel customer's channel when a link to a customer of another channel was confirmed ("link anyway")
  changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_erp_code_log_customer_idx ON customer_erp_code_log (customer_id, changed_at DESC);
-- "An order waits for this customer's Excel code" (customers/erpCode.js notifyErpCodeNeeded) is sent once per customer per day: the check
-- reads only these rows.
CREATE INDEX IF NOT EXISTS notifications_erp_code_needed_idx ON notifications (url, created_at) WHERE type = 'erp_code_needed';
