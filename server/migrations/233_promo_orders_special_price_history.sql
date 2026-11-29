-- Plan 1.1 (owner, 2026-11-29): an order line charged at a "special period" (promo) price remembers which promo it was and the price the
-- customer would otherwise have paid, so the order screens can tag it "Promo" and the accountant sees why the price is lower.
ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS promo_id INTEGER REFERENCES product_promos(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS regular_price_amd NUMERIC;

-- Plan 1.2 (owner, 2026-11-29): every change of a Gold customer's special price, with who, when, and what the product cost us at that
-- moment (net cost at the new price, landing cost). customer_product_prices keeps only the current value.
CREATE TABLE IF NOT EXISTS customer_product_price_history (
  id BIGSERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  old_price_amd NUMERIC(14,2),            -- null = there was no special price (the list price applied)
  new_price_amd NUMERIC(14,2),            -- null = the special price was removed (back to the list price)
  net_cost_amd NUMERIC(14,2),             -- net cost at the new price (old price when removed), the customer's channel
  landing_cost_amd NUMERIC(14,2),
  list_price_amd NUMERIC(14,2),           -- the Gold list price (= Silver) at that moment
  source TEXT NOT NULL,                   -- 'pricelist' (Special pricelist screen) | 'order' (price typed on an order) | 'before_history'
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_product_price_history_cp_idx ON customer_product_price_history (customer_id, product_id, changed_at DESC);

-- The prices that exist today get one starting row (who set the current value and when), so the history is not empty for them.
INSERT INTO customer_product_price_history (customer_id, product_id, old_price_amd, new_price_amd, source, changed_by, changed_at)
SELECT cpp.customer_id, cpp.product_id, NULL, cpp.price_amd, 'before_history', cpp.set_by, cpp.updated_at
  FROM customer_product_prices cpp
 WHERE NOT EXISTS (SELECT 1 FROM customer_product_price_history h WHERE h.customer_id = cpp.customer_id AND h.product_id = cpp.product_id);
