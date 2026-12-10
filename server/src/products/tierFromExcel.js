// Tier prices from Excel (owner, 2026-12-10, migration 246): who is the source of a product's base price (unit_price_amd) and its
// Bronze / Silver / Gold prices. ON (default, the behaviour before the switch) = every Excel upload writes them; OFF = the app is the
// source and an upload leaves an existing product's four prices alone (a new product still starts from Excel's). Excel's values are
// always kept in products.erp_*_price_amd, so the switch can show where the two differ before it is turned off, and turning it on again
// applies Excel's prices at once. Everything that reads prices (orders, pricelist PDF, KAD OS Bronze list, website sync, reports) reads
// the products columns, so it follows whichever source is in charge.
import { pool } from "../db/pool.js";
import { snapshotTierPrices, logTierPriceChanges } from "./priceSyncLog.js";

export async function getTierPricesFromExcel(db = pool) {
  const { rows } = await db.query("SELECT tier_prices_from_excel FROM app_settings WHERE id = 1");
  return rows[0]?.tier_prices_from_excel ?? true;
}

export async function setTierPricesFromExcel(value, db = pool) {
  await db.query(
    "INSERT INTO app_settings (id, tier_prices_from_excel) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET tier_prices_from_excel = EXCLUDED.tier_prices_from_excel",
    [value]
  );
}

// Turning the switch on: every product takes Excel's stored prices (a blank Excel value never wipes the app's, as in the sync). The
// Bronze / Silver / Gold changes go to the price history like a sync's. Returns the number of products whose prices changed.
export async function applyExcelTierPrices(db = pool) {
  const { rows: ids } = await db.query("SELECT erp_product_id FROM products WHERE erp_product_id IS NOT NULL AND erp_unit_price_amd > 0");
  const erpIds = ids.map((r) => r.erp_product_id);
  if (!erpIds.length) return 0;
  const before = await snapshotTierPrices(db, erpIds);
  const { rowCount } = await db.query(
    `UPDATE products SET
       unit_price_amd = COALESCE(erp_unit_price_amd, unit_price_amd),
       bronze_price_amd = COALESCE(erp_bronze_price_amd, bronze_price_amd),
       silver_price_amd = COALESCE(erp_silver_price_amd, silver_price_amd),
       gold_price_amd = COALESCE(erp_gold_price_amd, gold_price_amd),
       updated_at = now()
     WHERE erp_product_id = ANY($1) AND (
       unit_price_amd IS DISTINCT FROM COALESCE(erp_unit_price_amd, unit_price_amd)
       OR bronze_price_amd IS DISTINCT FROM COALESCE(erp_bronze_price_amd, bronze_price_amd)
       OR silver_price_amd IS DISTINCT FROM COALESCE(erp_silver_price_amd, silver_price_amd)
       OR gold_price_amd IS DISTINCT FROM COALESCE(erp_gold_price_amd, gold_price_amd))`,
    [erpIds]
  );
  await logTierPriceChanges(db, before, erpIds);
  return rowCount;
}

// Where the app's prices and Excel's differ (the list shown before the switch is turned off, and while it is off): one row per active
// product, app and Excel value per price. A price Excel leaves blank is not a difference.
export async function tierPriceDifferences(db = pool) {
  const { rows } = await db.query(
    `SELECT id, name, brand, unit,
            unit_price_amd::float8 AS app_unit, erp_unit_price_amd::float8 AS excel_unit,
            bronze_price_amd::float8 AS app_bronze, erp_bronze_price_amd::float8 AS excel_bronze,
            silver_price_amd::float8 AS app_silver, erp_silver_price_amd::float8 AS excel_silver,
            gold_price_amd::float8 AS app_gold, erp_gold_price_amd::float8 AS excel_gold
       FROM products
      WHERE active AND erp_unit_price_amd > 0 AND (
        unit_price_amd IS DISTINCT FROM erp_unit_price_amd
        OR (erp_bronze_price_amd IS NOT NULL AND bronze_price_amd IS DISTINCT FROM erp_bronze_price_amd)
        OR (erp_silver_price_amd IS NOT NULL AND silver_price_amd IS DISTINCT FROM erp_silver_price_amd)
        OR (erp_gold_price_amd IS NOT NULL AND gold_price_amd IS DISTINCT FROM erp_gold_price_amd))
      ORDER BY brand, name, unit`
  );
  return rows;
}
