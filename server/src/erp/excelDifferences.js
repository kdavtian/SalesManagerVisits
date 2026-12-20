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
import { lockProductsInOrder } from "../products/productLocks.js";
import { applyExcelTierPricesTo, tierPriceDifferences } from "../products/tierFromExcel.js";
import { applyExcelRetailTo, retailDifferences } from "../products/landingCalc.js";
import { logPriceChanges } from "../products/productPriceWriter.js";
import { PRODUCT_RULES, TIER_DIFFERS, applyExcelValues, countExcelDifferences, getExcelSwitches } from "./excelSwitches.js";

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
// product_prices also lists `app_set`: the products whose prices are set in the app (appSetPriceProducts below), a list of their own --
// they are not differences of the switch (turning it on does not change them), an app older than plan step B6 ignores the field.
export async function listExcelDifferences(key, { limit = MAX_PAGE, offset = 0 } = {}, db = pool) {
  if (!isComparableKey(key)) return null;
  const out = { total: await countExcelDifferences(key, db), items: await differingItems(key, db, { limit, offset }) };
  if (key === "product_prices") out.app_set = await appSetPriceProducts(db);
  return out;
}

// ---- prices set in the app (plan step B6) -------------------------------------------------------------------------------------------------
// An approved price proposal (products/priceProposals.js) takes ONE product out of Excel's price sync: products.prices_from_excel (unit,
// Bronze, Silver, Gold) and, when it set the retail price, retail_price_from_excel. The sync, the "from Excel" lock and turning the switch on
// leave such a product alone, so it is not a difference of the switch: it is listed here, with the app's price next to Excel's stored one,
// and the same people (admin, CEO) can hand it back to Excel.
const APP_SET = "(NOT p.prices_from_excel OR NOT p.retail_price_from_excel)";
const APP_PRICES = [...PRICES, ["retail_price_amd", "retail"]];
// [{ id, label, prices_from_excel, retail_price_from_excel, set_at, set_by_name, fields: [{ field, app, excel }] }]: every price the app holds for
// the product instead of Excel (the four while prices_from_excel is off, the retail price while retail_price_from_excel is off), Excel's stored
// value beside it (null: Excel has none). `ids` narrows it. Order: label, then id.
export async function appSetPriceProducts(db = pool, { ids = null } = {}) {
  const { rows } = await db.query(
    `SELECT p.id, concat_ws(' ', NULLIF(btrim(p.brand), ''), NULLIF(btrim(p.name), ''), NULLIF(btrim(p.unit), '')) AS label, p.prices_from_excel, p.retail_price_from_excel,
            ${APP_PRICES.map(([f]) => `p.${f}::float8 AS app_${f}, p.erp_${f}::float8 AS excel_${f}`).join(", ")},
            l.changed_at AS set_at, u.name AS set_by_name
       FROM products p
       LEFT JOIN LATERAL (SELECT changed_at, changed_by FROM product_price_source_log WHERE product_id = p.id ORDER BY changed_at DESC, id DESC LIMIT 1) l ON true
       LEFT JOIN users u ON u.id = l.changed_by
      WHERE ${APP_SET} AND ($1::int[] IS NULL OR p.id = ANY($1))
      ORDER BY concat_ws(' ', NULLIF(btrim(p.brand), ''), NULLIF(btrim(p.name), ''), NULLIF(btrim(p.unit), '')) COLLATE "C", p.id`,
    [ids]
  );
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    prices_from_excel: r.prices_from_excel,
    retail_price_from_excel: r.retail_price_from_excel,
    set_at: r.set_at,
    set_by_name: r.set_by_name,
    fields: APP_PRICES.filter(([f]) => (f === "retail_price_amd" ? !r.retail_price_from_excel : !r.prices_from_excel))
      .filter(([f]) => r[`app_${f}`] !== null || r[`excel_${f}`] !== null)
      .map(([f]) => ({ field: f, app: r[`app_${f}`], excel: r[`excel_${f}`] })),
  }));
}

// Hands these products' prices back to Excel: the product follows the company-wide switches again (both overrides on, each change logged
// in product_price_source_log), and where that switch is ON Excel's stored prices are taken now, by the rules of the take below (price
// history, excel_take_log). With the switch off nothing is taken: the app stays in charge of every product's prices, this one included.
// One transaction with the app_settings row and the products locked (two taps, a sync's switch change or a parallel take cannot interleave).
// Only products set in the app are touched. Returns { changed, ids } (changed = products handed back).
export async function handBackToExcel(productIds, { userId = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    await client.query("SELECT id FROM app_settings WHERE id = 1 FOR UPDATE");
    // the products in id order, FOR NO KEY UPDATE, as every other writer of many products takes them (productLocks.js; 2nd review of C2)
    await lockProductsInOrder(client, productIds);
    const listed = await appSetPriceProducts(client, { ids: productIds });
    if (!listed.length) {
      await client.query("COMMIT");
      return { changed: 0, ids: [] };
    }
    const ids = listed.map((p) => p.id);
    const { rows: beforeRows } = await client.query("SELECT * FROM products WHERE id = ANY($1::int[])", [ids]);
    const retailIds = listed.filter((p) => !p.retail_price_from_excel).map((p) => p.id);
    await client.query("UPDATE products SET prices_from_excel = true, retail_price_from_excel = true, updated_at = now() WHERE id = ANY($1::int[])", [ids]);
    for (const id of ids) {
      await client.query("INSERT INTO product_price_source_log (product_id, prices_from_excel, retail_price_from_excel, reason, changed_by) VALUES ($1, true, true, 'handed_back', $2)", [id, userId]);
    }
    const switches = await getExcelSwitches(client);
    const note = "Prices handed back to Excel (differences screen)";
    const tiers = switches.product_prices ? await applyExcelTierPricesTo(client, { userId, productIds: ids, note }) : [];
    const retail = switches.product_retail && retailIds.length ? await applyExcelRetailTo(client, { productIds: retailIds, listedOnly: true, changedBy: userId, note, firstPriceToo: true }) : [];
    // the price history of every price the hand-back changed: Bronze / Silver / Gold and retail are written by the takes above (as the
    // Excel sync writes them); the base (standard) price, and a tier that had no price before, here -- under the person, with the same note
    const { rows: afterRows } = await client.query("SELECT * FROM products WHERE id = ANY($1::int[])", [ids]);
    const was = new Map(beforeRows.map((r) => [r.id, r]));
    for (const now of afterRows) {
      const old = was.get(now.id);
      const types = { unit_price_amd: "standard" };
      for (const [f, type] of [["bronze_price_amd", "bronze"], ["silver_price_amd", "silver"], ["gold_price_amd", "gold"]]) if (!(Number(old[f]) > 0)) types[f] = type;
      await logPriceChanges(old, now, userId, note, client, types);
    }
    const taken = new Set([...tiers, ...retail]);
    if (taken.size) {
      const changes = listed
        .filter((p) => taken.has(p.id))
        .map((p) => ({ id: p.id, fields: p.fields.filter((f) => f.excel !== null && (f.field === "retail_price_amd" ? retail.includes(p.id) : tiers.includes(p.id))).map((f) => ({ field: f.field, from: f.app, to: f.excel })) }));
      await client.query("INSERT INTO excel_take_log (key, record_ids, changes, taken_by) VALUES ('product_prices', $1::int[], $2::jsonb, $3)", [[...taken], JSON.stringify(changes), userId]);
    }
    await client.query("COMMIT");
    return { changed: ids.length, ids };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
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
    // products in id order, FOR NO KEY UPDATE, as every other writer of many products (productLocks.js; 2nd review of C2)
    if (key === "customer_tier") await client.query("SELECT id FROM customers WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE", [ids]);
    else await lockProductsInOrder(client, ids);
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
