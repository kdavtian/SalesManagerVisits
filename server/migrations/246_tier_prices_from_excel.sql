-- Tier prices from Excel (owner, 2026-12-10: "cut products prices from excel ... step by step"). A switch in App configuration, like
-- "Retail price from Excel" (retail_from_excel): ON (the default, today's behaviour) = every Excel upload writes the base price and the
-- Bronze / Silver / Gold prices into products; OFF = the app is the price source, an upload never changes those four prices of a product
-- that already exists (a NEW product still starts from Excel's prices). Excel's values are always stored in the erp_* columns below so
-- the switch can list where app and Excel differ. Reversible: turning it on again applies Excel's stored prices at once.
ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS tier_prices_from_excel BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS erp_unit_price_amd NUMERIC,
  ADD COLUMN IF NOT EXISTS erp_bronze_price_amd NUMERIC,
  ADD COLUMN IF NOT EXISTS erp_silver_price_amd NUMERIC,
  ADD COLUMN IF NOT EXISTS erp_gold_price_amd NUMERIC;

-- While the switch has been on, every Excel product's prices ARE Excel's: start the stored Excel values from them, so the differences
-- list is right before the next upload (which refreshes them anyway).
UPDATE products
   SET erp_unit_price_amd = unit_price_amd, erp_bronze_price_amd = bronze_price_amd,
       erp_silver_price_amd = silver_price_amd, erp_gold_price_amd = gold_price_amd
 WHERE erp_product_id IS NOT NULL AND erp_unit_price_amd IS NULL AND unit_price_amd > 0;
