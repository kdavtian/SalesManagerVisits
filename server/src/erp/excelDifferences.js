// The differences screen of the Excel sync switches (owner, 2026-12-17; docs/data-simplification-plan.md step A3, migration 252):
// per switch, the records where the app and Excel differ, Excel's value next to the app's, and "take Excel's value" for single records.
// The conditions are the ones of the switches themselves (excelSwitches.js PRODUCT_RULES / TIER_DIFFERS, tierFromExcel.js
// tierPriceDifferences, landingCalc.js retailDifferences), so the list is exactly the records the count on the switch counts and turning
// the switch on would change, and a field is listed only when it differs AND would be changed (the name of a product edited by hand is
// the app's; a competitor's tier is never touched).
// Taking a record works whether its switch is on or off and never changes the switch. The stock is view-only here: stock, debt, sales
// lines, payments and the cash ledger are linked books (LINKED_BOOKS) and products.synced_at dates the whole Excel stock, so the stock
// follows Excel only as a whole (its switch).
import { pool } from "../db/pool.js";
import { applyExcelTierPricesTo, tierPriceDifferences } from "../products/tierFromExcel.js";
import { applyExcelRetailTo, retailDifferences } from "../products/landingCalc.js";
import { PRODUCT_RULES, TIER_DIFFERS, applyExcelValues, countExcelDifferences } from "./excelSwitches.js";

export const COMPARABLE_KEYS = ["product_identity", "product_prices", "product_retail", "product_active", "product_codes", "product_pack", "product_stock", "customer_tier"];
export const isComparableKey = (key) => COMPARABLE_KEYS.includes(key);
// "take Excel's" per record is refused for these (see the head of the file)
export const canTakeExcelValues = (key) => isComparableKey(key) && key !== "product_stock";
export const MAX_PAGE = 200;

const NUMBER_FIELDS = new Set(["stock_qty", "pack_cost_usd", "items_per_pack", "pack_netto_kg", "size_l"]);
const productLabel = (p) => [p.brand, p.name, p.unit].filter((v) => v !== null && v !== undefined && String(v).trim() !== "").join(" ");
const LABEL = "concat_ws(' ', NULLIF(btrim(brand), ''), NULLIF(btrim(name), ''), NULLIF(btrim(unit), ''))";
const byLabel = (a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : a.id - b.id);
const PRICES = [
  ["unit_price_amd", "unit"],
  ["bronze_price_amd", "bronze"],
  ["silver_price_amd", "silver"],
  ["gold_price_amd", "gold"],
];

// Every field a switch's list can name (the screen needs a label for each: test/excelDifferenceLabels.test.js).
export const COMPARABLE_FIELDS = {
  ...Object.fromEntries(Object.entries(PRODUCT_RULES).map(([key, r]) => [key, Object.keys(r.fields)])),
  product_prices: PRICES.map(([field]) => field),
  product_retail: ["retail_price_amd"],
  customer_tier: ["customer_tier"],
};

// The differing records of one switch, in the order of the screen (label, then id). `ids` narrows it to those records (a take reads
// what it is about to change); limit / offset page it.
async function differingItems(key, db, { ids = null, limit = null, offset = 0 } = {}) {
  if (key === "product_prices" || key === "product_retail") {
    // (their own lists are not paged in SQL; a catalogue is a few thousand products)
    const rows = key === "product_retail" ? await retailDifferences(db) : await tierPriceDifferences(db);
    const all = rows
      .filter((p) => !ids || ids.includes(p.id))
      .map((p) => ({
        id: p.id,
        label: productLabel(p),
        fields:
          key === "product_retail"
            ? [{ field: "retail_price_amd", app: p.app_retail, excel: p.excel_retail }]
            : // a price Excel leaves blank is not a difference and is never applied
              PRICES.filter(([, k]) => p[`excel_${k}`] !== null && p[`app_${k}`] !== p[`excel_${k}`]).map(([field, k]) => ({ field, app: p[`app_${k}`], excel: p[`excel_${k}`] })),
      }))
      .sort(byLabel);
    return limit === null ? all.slice(offset) : all.slice(offset, offset + limit);
  }
  if (key === "customer_tier") {
    const { rows } = await db.query(
      `SELECT c.id, c.name AS label, c.customer_tier AS app, c.erp_tier AS excel
         FROM customers c WHERE ${TIER_DIFFERS} AND ($3::int[] IS NULL OR c.id = ANY($3)) ORDER BY c.name COLLATE "C", c.id LIMIT $1 OFFSET $2`,
      [limit, offset, ids]
    );
    return rows.map((r) => ({ id: r.id, label: r.label, fields: [{ field: "customer_tier", app: r.app, excel: r.excel }] }));
  }
  const { fields, where } = PRODUCT_RULES[key];
  const names = Object.keys(fields);
  const cast = (f) => (NUMBER_FIELDS.has(f) ? "::float8" : "");
  const { rows } = await db.query(
    `SELECT id, ${LABEL} AS label,
            ${names.map((f) => `${f}${cast(f)} AS app_${f}, erp_${f}${cast(f)} AS excel_${f}, ${fields[f]} AS differs_${f}`).join(", ")}
       FROM products WHERE (${where}) AND ($3::int[] IS NULL OR id = ANY($3)) ORDER BY (${LABEL}) COLLATE "C", id LIMIT $1 OFFSET $2`,
    [limit, offset, ids]
  );
  return rows.map((r) => ({ id: r.id, label: r.label, fields: names.filter((f) => r[`differs_${f}`]).map((f) => ({ field: f, app: r[`app_${f}`], excel: r[`excel_${f}`] })) }));
}

// { total, items: [{ id, label, fields: [{ field, app, excel }] }] } for one of COMPARABLE_KEYS; null for any other key.
// total = countExcelDifferences(key). Stable order: label, then id.
export async function listExcelDifferences(key, { limit = MAX_PAGE, offset = 0 } = {}, db = pool) {
  if (!isComparableKey(key)) return null;
  return { total: await countExcelDifferences(key, db), items: await differingItems(key, db, { limit, offset }) };
}

// Excel's stored values for ONLY these records (product ids; customer ids for customer_tier), by the same rules and with the same side
// effects as turning the switch on: price history, landing cost for pack data, the customer's tier audit. One transaction with the
// app_settings row locked, like setExcelSwitch (two taps, a parallel take or a switch being turned on cannot apply twice), and the
// records themselves locked, so what is read as "the app's value before" is what the update replaces. Only records of the list are
// touched; an id that does not differ (any more) is left alone. The trace row (excel_take_log) says who took which records and, per
// record, each field's value before and after. Returns { changed, ids } (the records changed).
export async function takeExcelValues(key, ids, { userId = null } = {}) {
  if (!canTakeExcelValues(key)) throw new Error(`Excel's values cannot be taken record by record for ${key}`);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    await client.query("SELECT id FROM app_settings WHERE id = 1 FOR UPDATE");
    await client.query(`SELECT id FROM ${key === "customer_tier" ? "customers" : "products"} WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [ids]);
    const listed = await differingItems(key, client, { ids });
    const listedIds = listed.map((item) => item.id);
    let changed = [];
    if (!listedIds.length) changed = [];
    else if (key === "product_prices") changed = await applyExcelTierPricesTo(client, { userId, productIds: listedIds, note: "Tier prices from Excel: taken on the differences screen" });
    else if (key === "product_retail") {
      changed = await applyExcelRetailTo(client, { productIds: listedIds, listedOnly: true, changedBy: userId, note: "Retail price from Excel: taken on the differences screen", firstPriceToo: true });
    } else changed = await applyExcelValues(client, key, { userId, ids: listedIds, reason: "Tier from ERP workbook (taken on the differences screen)" });
    if (changed.length) {
      const changes = listed.filter((item) => changed.includes(item.id)).map((item) => ({ id: item.id, fields: item.fields.map((f) => ({ field: f.field, from: f.app, to: f.excel })) }));
      await client.query("INSERT INTO excel_take_log (key, record_ids, changes, taken_by) VALUES ($1, $2::int[], $3::jsonb, $4)", [key, changed, JSON.stringify(changes), userId]);
    }
    await client.query("COMMIT");
    return { changed: changed.length, ids: changed };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
