-- The product's cost history (owner, 2026-12-18; docs/data-simplification-plan.md step B3: the product page "Cost" card). Who changed
-- which cost input of a product (purchase price per box, pieces per box, box weight, litres), when, from what to what, and every change
-- of the stored landing cost that followed (from a hand edit, the Excel sync, the company cost model or "take Excel's" on the
-- differences screen). Before this step only the selling prices had a history (product_price_history); a cost input or the landing
-- cost changed without a trace. Rules: server/src/products/productCostLog.js. Additive only; nothing existing changes.
--
-- field  = pack_cost_usd | items_per_pack | pack_netto_kg | size_l | landing_cost_amd
-- source = edit (the product's own edit) | excel_sync (the Excel sync, or an Excel switch turned on) | cost_model (the company cost
--          model changed) | take_excel (taken on the differences screen) | recalc (any other recalculation) |
--          purchases (reserved for plan step C2: the moving average from purchases)
CREATE TABLE IF NOT EXISTS product_cost_log (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  field TEXT NOT NULL CHECK (field IN ('pack_cost_usd', 'items_per_pack', 'pack_netto_kg', 'size_l', 'landing_cost_amd')),
  old_value NUMERIC,
  new_value NUMERIC,
  -- the landing cost's source after the change ('workbook' | 'calculated' | 'estimated' | NULL), only on landing_cost_amd rows
  landing_source TEXT,
  source TEXT NOT NULL CHECK (source IN ('edit', 'excel_sync', 'cost_model', 'take_excel', 'recalc', 'purchases')),
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_cost_log_product_idx ON product_cost_log (product_id, changed_at DESC, id DESC);
