// Tier prices from Excel (owner, 2026-12-10, migration 247): who is the source of a product's base price (unit_price_amd) and its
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

// Saves the switch. Turning it ON (only a real off -> on change) applies Excel's stored prices in the SAME transaction, with the
// app_settings row locked so two taps or a parallel request cannot apply twice; a failure leaves both the switch and the prices as they
// were. Returns { value, changed } (changed = products whose prices changed, 0 unless it was turned on).
export async function setTierPricesFromExcel(value, { userId = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const changed = await switchTierPricesIn(client, value, { userId });
    await client.query("COMMIT");
    return { value, changed };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// The same change inside the caller's transaction (the Excel sync switches, erp/excelSwitches.js, log the change in that transaction too):
// locks the app_settings row, saves the value and, on a real off -> on change, applies Excel's stored prices. Returns the products changed.
export async function switchTierPricesIn(client, value, { userId = null } = {}) {
  await client.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  const { rows } = await client.query("SELECT tier_prices_from_excel FROM app_settings WHERE id = 1 FOR UPDATE");
  const was = rows[0]?.tier_prices_from_excel ?? true;
  await client.query("UPDATE app_settings SET tier_prices_from_excel = $1 WHERE id = 1", [value]);
  return value && !was ? applyExcelTierPrices(client, { userId }) : 0;
}

// The sync keeps Excel's own prices beside the app's on every upload, whichever source is in charge: exactly what the row says (a blank
// Silver / Gold cell is stored blank, so the copy never holds a price Excel no longer has). Rows without a base price are skipped, as
// the price steps of the sync skip them.
export async function storeExcelTierPrices(client, { erpIds, unit, bronze, silver, gold }) {
  await client.query(
    `UPDATE products p SET
       erp_unit_price_amd = t.unit_price_amd, erp_bronze_price_amd = t.bronze_price_amd,
       erp_silver_price_amd = t.silver_price_amd, erp_gold_price_amd = t.gold_price_amd
     FROM unnest($1::text[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[])
       AS t(erp_product_id, unit_price_amd, bronze_price_amd, silver_price_amd, gold_price_amd)
     WHERE p.erp_product_id = t.erp_product_id AND t.unit_price_amd > 0`,
    [erpIds, unit, bronze, silver, gold]
  );
}

// A product an approved price proposal took out of Excel's price sync (products.prices_from_excel false, plan step B6) is never changed or
// listed here: its prices are the app's until it is handed back on the differences screen (erp/excelDifferences.js handBackToExcel).
// Turning the switch on: every ACTIVE product takes Excel's stored prices (a price Excel leaves blank keeps the app's, as the sync does
// for a hand-edited product). Inactive products (no longer sold, maybe no longer in the workbook) keep theirs: their stored Excel copy
// can be old, and the differences list never showed them. Bronze / Silver / Gold changes go to the price history under the admin.
export async function applyExcelTierPrices(db, options = {}) {
  return (await applyExcelTierPricesTo(db, options)).length;
}

// The same, returning the ids of the products changed. `productIds` narrows it to those products ("take Excel's" for single records on
// the differences screen, erp/excelDifferences.js); `note` is the line of the price history.
export async function applyExcelTierPricesTo(db, { userId = null, productIds = null, note = "Tier prices from Excel: on" } = {}) {
  const { rows: ids } = await db.query(
    "SELECT erp_product_id FROM products WHERE active AND prices_from_excel AND erp_product_id IS NOT NULL AND erp_unit_price_amd > 0 AND ($1::int[] IS NULL OR id = ANY($1))",
    [productIds]
  );
  const erpIds = ids.map((r) => r.erp_product_id);
  if (!erpIds.length) return [];
  const before = await snapshotTierPrices(db, erpIds);
  const { rows } = await db.query(
    `UPDATE products SET
       unit_price_amd = COALESCE(erp_unit_price_amd, unit_price_amd),
       bronze_price_amd = COALESCE(erp_bronze_price_amd, bronze_price_amd),
       silver_price_amd = COALESCE(erp_silver_price_amd, silver_price_amd),
       gold_price_amd = COALESCE(erp_gold_price_amd, gold_price_amd),
       updated_at = now()
     WHERE erp_product_id = ANY($1) AND prices_from_excel AND active AND (
       unit_price_amd IS DISTINCT FROM COALESCE(erp_unit_price_amd, unit_price_amd)
       OR bronze_price_amd IS DISTINCT FROM COALESCE(erp_bronze_price_amd, bronze_price_amd)
       OR silver_price_amd IS DISTINCT FROM COALESCE(erp_silver_price_amd, silver_price_amd)
       OR gold_price_amd IS DISTINCT FROM COALESCE(erp_gold_price_amd, gold_price_amd))
     RETURNING id`,
    [erpIds]
  );
  await logTierPriceChanges(db, before, erpIds, { changedBy: userId, note });
  return rows.map((r) => r.id);
}

// Where the app's prices and Excel's differ (the list shown before the switch is turned off, and while it is off): one row per active
// product, app and Excel value per price. A price Excel leaves blank is not a difference.
// The SAME products applyExcelTierPricesTo changes (active, linked to Excel, Excel has a base price, a price Excel gives differs), so the
// count on the switch is what turning it on changes.
export async function tierPriceDifferences(db = pool) {
  const { rows } = await db.query(
    `SELECT id, name, brand, unit,
            unit_price_amd::float8 AS app_unit, erp_unit_price_amd::float8 AS excel_unit,
            bronze_price_amd::float8 AS app_bronze, erp_bronze_price_amd::float8 AS excel_bronze,
            silver_price_amd::float8 AS app_silver, erp_silver_price_amd::float8 AS excel_silver,
            gold_price_amd::float8 AS app_gold, erp_gold_price_amd::float8 AS excel_gold
       FROM products
      WHERE active AND prices_from_excel AND erp_product_id IS NOT NULL AND erp_unit_price_amd > 0 AND (
        unit_price_amd IS DISTINCT FROM erp_unit_price_amd
        OR (erp_bronze_price_amd IS NOT NULL AND bronze_price_amd IS DISTINCT FROM erp_bronze_price_amd)
        OR (erp_silver_price_amd IS NOT NULL AND silver_price_amd IS DISTINCT FROM erp_silver_price_amd)
        OR (erp_gold_price_amd IS NOT NULL AND gold_price_amd IS DISTINCT FROM erp_gold_price_amd))
      ORDER BY brand, name, unit`
  );
  return rows;
}
