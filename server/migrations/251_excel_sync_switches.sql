-- Excel sync switches (owner, 2026-12-17; docs/data-simplification-plan.md step A1). One switch per kind of data the Excel sync writes:
-- ON (the default for every key, so nothing changes with this migration) = the sync writes that data as before; OFF = the sync skips it
-- and the app is the only editor. A key stored with false = off; a missing key = on. Two older switches keep their own columns and are
-- only shown with the others: product_prices = tier_prices_from_excel (migration 247), product_retail = retail_from_excel.
-- Rules: server/src/erp/excelSwitches.js. Additive only.
ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS excel_sync_switches JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Excel's latest value beside the app's (like erp_*_price_amd, migration 247): written by every sync whatever the switch says, so the
-- screen can count where the two differ and turning a switch back on applies Excel's values at once. NULL = Excel has sent no value yet.
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS erp_name TEXT,
  ADD COLUMN IF NOT EXISTS erp_brand TEXT,
  ADD COLUMN IF NOT EXISTS erp_unit TEXT,
  ADD COLUMN IF NOT EXISTS erp_family TEXT,
  ADD COLUMN IF NOT EXISTS erp_stock_qty INTEGER,
  ADD COLUMN IF NOT EXISTS erp_active BOOLEAN,
  ADD COLUMN IF NOT EXISTS erp_hc_code TEXT,
  ADD COLUMN IF NOT EXISTS erp_sku TEXT,
  ADD COLUMN IF NOT EXISTS erp_pack_cost_usd NUMERIC,
  ADD COLUMN IF NOT EXISTS erp_items_per_pack NUMERIC,
  ADD COLUMN IF NOT EXISTS erp_pack_netto_kg NUMERIC,
  ADD COLUMN IF NOT EXISTS erp_size_l NUMERIC;

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS erp_tier TEXT;

-- Who turned which switch on or off, and how many records Excel changed when it was turned back on.
CREATE TABLE IF NOT EXISTS excel_sync_switch_log (
  id BIGSERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  value BOOLEAN NOT NULL,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_count INTEGER
);
CREATE INDEX IF NOT EXISTS excel_sync_switch_log_key_idx ON excel_sync_switch_log (key, changed_at DESC);

-- customers.erp_tier is the tier Excel gave for the Excel customer this row is linked to. Linked to another Excel customer, or unlinked
-- (customer edit, the order screen's "link to ERP", an approved edit request, any later writer): the stored tier is no longer this
-- customer's, so it is cleared; the next sync stores the right one. A trigger, so no writer of erp_customer_id can forget it.
CREATE OR REPLACE FUNCTION customers_clear_erp_tier_on_relink() RETURNS trigger AS $$
BEGIN
  NEW.erp_tier := NULL;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS customers_clear_erp_tier_on_relink ON customers;
CREATE TRIGGER customers_clear_erp_tier_on_relink
  BEFORE UPDATE OF erp_customer_id ON customers
  FOR EACH ROW
  WHEN (OLD.erp_customer_id IS DISTINCT FROM NEW.erp_customer_id)
  EXECUTE FUNCTION customers_clear_erp_tier_on_relink();
