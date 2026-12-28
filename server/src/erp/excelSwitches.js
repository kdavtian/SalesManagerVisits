// Excel sync switches (owner, 2026-12-17; docs/data-simplification-plan.md step A1, migration 251). The owner decides, per kind of data,
// whether Excel or the app is in charge. ON (the default) = the Excel sync writes that data as before. OFF = the sync skips it and the
// app is the only editor. Excel's latest value is still kept in an erp_* side column (products.erp_name ..., customers.erp_tier), so the
// screen can count where the two differ, and turning a switch back on applies Excel's stored values at once, in the same transaction as
// the switch itself (the pattern of products/tierFromExcel.js). Rules only here; the routes and the sync call these functions.
//
// Stored in app_settings.excel_sync_switches (a key with false = off, a missing key = on). Two switches are older than this module and
// keep their own store, so there is ONE place for each: product_prices = app_settings.tier_prices_from_excel (tierFromExcel.js) and
// product_retail = app_settings.retail_from_excel (landingCalc.js). Each keeps the value it had before this module.
import { pool } from "../db/pool.js";
import { lockProductsInOrder } from "../products/productLocks.js";
import { switchTierPricesIn, tierPriceDifferences } from "../products/tierFromExcel.js";
import { applyLandingCosts, applyExcelRetailTo, retailDifferences, setLandingSetting } from "../products/landingCalc.js";
import { readCostInputs } from "../products/productCostLog.js";
import { notifyTelegram, escapeHtml } from "../shared/telegram.js";
import { getSyncPause } from "./erpSyncPause.js";

// In the order of the screen. group: products | customers | raw (the Excel mirror tables). risk: what turning it off costs today.
// `label` is the plain name for the Telegram notice (the app's own texts are in i18n/<lang>/settings.js, key exs_<key>).
export const EXCEL_SWITCHES = [
  { key: "product_identity", group: "products", risk: "low", label: "ապրանքի անվանում, բրենդ, չափ, շարք" },
  { key: "product_prices", group: "products", risk: "low", label: "ապրանքի գներ (բազային, Bronze, Silver, Gold)" },
  { key: "product_retail", group: "products", risk: "low", label: "մանրածախ գին" },
  { key: "product_active", group: "products", risk: "low", label: "ապրանքի ակտիվ / ոչ ակտիվ" },
  { key: "product_codes", group: "products", risk: "medium", label: "ՀԾ կոդ և SKU" },
  { key: "product_pack", group: "products", risk: "medium", label: "տուփի գին (USD), քանակ, քաշ, լիտր" },
  { key: "product_stock", group: "products", risk: "high", label: "պահեստի մնացորդ" },
  { key: "customer_tier", group: "customers", risk: "low", label: "հաճախորդի կարգավիճակ" },
  { key: "customer_region_legal", group: "customers", risk: "low", label: "հաճախորդի մարզ, ՀՎՀՀ, իրավաբանական տվյալներ" },
  { key: "customer_debt", group: "raw", risk: "high", label: "հաճախորդների պարտք (Excel)" },
  { key: "sales_lines", group: "raw", risk: "high", label: "վաճառքի տողեր (Excel)" },
  { key: "customer_payments", group: "raw", risk: "medium", label: "հաճախորդների վճարումներ (Excel)" },
  { key: "cash_ledger", group: "raw", risk: "high", label: "դրամական հոսք (Cashflow թերթ)" },
  { key: "sales_results", group: "raw", risk: "medium", label: "վաճառքի արդյունքներ (վաճառք, հավաքագրում, բյուջե)" },
  { key: "brand_volume", group: "raw", risk: "medium", label: "բրենդների ծավալ" },
  { key: "purchases", group: "raw", risk: "medium", label: "գնումներ (Purchase_IN)" },
  { key: "daily_report", group: "raw", risk: "low", label: "օրական հաշվետվություն" },
];
const BY_KEY = new Map(EXCEL_SWITCHES.map((s) => [s.key, s]));
export const isExcelSwitchKey = (key) => BY_KEY.has(key);

// Turning these off needs the explicit "I understand" (confirm_risk): every raw-data switch (the app cannot yet replace that data) and stock.
export const needsRiskConfirm = (key) => BY_KEY.get(key)?.group === "raw" || key === "product_stock";

// THE LINKED BOOKS (review 2026-12-17). Debt, sales lines, payments, the Cashflow sheet and the stock are calculated from each other: the live
// debt (money/liveDebt.js) is Excel's debt plus the app's orders and payments Excel does not hold yet, the stock the app shows
// (orders/appStock.js) is Excel's stock minus the app's deliveries Excel does not hold yet, and "does Excel hold it" is read from the
// sales lines and the payments. One of them frozen while the others move gives a wrong debt or a wrong stock, so these five are ONE
// decision: switching any of them switches all five, in the same transaction.
export const LINKED_BOOKS = ["customer_debt", "sales_lines", "customer_payments", "cash_ledger", "product_stock"];
// The keys that switch together with `key` (itself included); a switch outside the set stands alone.
export const linkedKeys = (key) => (LINKED_BOOKS.includes(key) ? LINKED_BOOKS : [key]);

// The switches the main sync (POST /api/erp-sync) obeys; the other three belong to their own bot endpoints.
export const MAIN_SYNC_KEYS = EXCEL_SWITCHES.map((s) => s.key).filter((k) => !["cash_ledger", "purchases", "daily_report"].includes(k));

function fromRow(row) {
  const stored = row?.excel_sync_switches ?? {};
  const out = {};
  for (const { key } of EXCEL_SWITCHES) out[key] = stored[key] !== false;
  out.product_prices = row?.tier_prices_from_excel ?? true;
  out.product_retail = row?.retail_from_excel ?? false;
  return out;
}

// { key: true | false } for every switch. The sync reads it once per run.
export async function getExcelSwitches(db = pool) {
  const { rows } = await db.query("SELECT excel_sync_switches, tier_prices_from_excel, retail_from_excel FROM app_settings WHERE id = 1");
  return fromRow(rows[0]);
}

export async function isExcelSwitchOn(key, db = pool) {
  return (await getExcelSwitches(db))[key] !== false;
}

// ---- the sync's side: Excel's values are kept beside the app's on every upload, whichever source is in charge ---------------------------
// Exactly what the row says, like storeExcelTierPrices: a blank cell is stored blank, and a blank never counts as a difference and is
// never applied (the sync itself never lets a blank stock, status or code change the app's value).
// A product that is NOT in this upload (it left the workbook) loses EVERY stored Excel value (identity, codes, stock, status, the four
// prices, the retail price, the pack data): the side columns must say what the LAST upload said, nothing older. Or turning the status
// switch on would bring back a product the app switched off after it left Excel, turning the stock on would date an old quantity as
// today's, and the "from Excel" lock below would keep a product locked that no sync writes any more (review 2026-12-17).
// A blank side value is never a difference and is never applied (DIFFERS, tierPriceDifferences, retailDifferences).
const PRODUCT_SIDE_COLUMNS = [
  "erp_name", "erp_brand", "erp_unit", "erp_family", "erp_stock_qty", "erp_active", "erp_hc_code", "erp_sku",
  "erp_unit_price_amd", "erp_bronze_price_amd", "erp_silver_price_amd", "erp_gold_price_amd", "erp_retail_price_amd",
  "erp_pack_cost_usd", "erp_items_per_pack", "erp_pack_netto_kg", "erp_size_l",
];
export async function clearExcelValuesOfAbsentProducts(client, erpIds) {
  await client.query(
    `UPDATE products SET ${PRODUCT_SIDE_COLUMNS.map((c) => `${c} = NULL`).join(", ")}
      WHERE erp_product_id IS NOT NULL AND NOT (erp_product_id = ANY($1::text[]))
        AND (${PRODUCT_SIDE_COLUMNS.map((c) => `${c} IS NOT NULL`).join(" OR ")})`,
    [erpIds]
  );
}
export async function storeExcelProductValues(client, { erpIds, names, brands, units, families, stockQtys, actives, hcCodes, skus }) {
  await clearExcelValuesOfAbsentProducts(client, erpIds);
  await client.query(
    `UPDATE products p SET erp_name = t.name, erp_brand = t.brand, erp_unit = t.unit, erp_family = t.family,
            erp_stock_qty = t.stock_qty, erp_active = t.active, erp_hc_code = t.hc_code, erp_sku = t.sku
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::boolean[], $8::text[], $9::text[])
         AS t(erp_product_id, name, brand, unit, family, stock_qty, active, hc_code, sku)
      WHERE p.erp_product_id = t.erp_product_id
        AND (p.erp_name, p.erp_brand, p.erp_unit, p.erp_family, p.erp_stock_qty, p.erp_active, p.erp_hc_code, p.erp_sku)
            IS DISTINCT FROM (t.name, t.brand, t.unit, t.family, t.stock_qty, t.active, t.hc_code, t.sku)`,
    [erpIds, names, brands, units, families, stockQtys, actives, hcCodes, skus]
  );
}

export async function storeExcelPackValues(client, { erpIds, packCostUsd, itemsPerPack, packNettoKg, sizeL }) {
  await client.query(
    `UPDATE products p SET erp_pack_cost_usd = t.pack_cost_usd, erp_items_per_pack = t.items_per_pack, erp_pack_netto_kg = t.pack_netto_kg, erp_size_l = t.size_l
       FROM unnest($1::text[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[]) AS t(erp_product_id, pack_cost_usd, items_per_pack, pack_netto_kg, size_l)
      WHERE p.erp_product_id = t.erp_product_id
        AND (p.erp_pack_cost_usd, p.erp_items_per_pack, p.erp_pack_netto_kg, p.erp_size_l) IS DISTINCT FROM (t.pack_cost_usd, t.items_per_pack, t.pack_netto_kg, t.size_l)`,
    [erpIds, packCostUsd, itemsPerPack, packNettoKg, sizeL]
  );
}

// `erpIds` = EVERY customer of the upload, `tiers` = its tier or null (a blank or unknown tier): a customer whose tier Excel no longer
// gives must not keep an old stored one. (A customer linked to another Excel customer loses it too: trigger in migration 251.)
// A linked customer that is NOT in this upload (it left the workbook) loses its stored tier as well: no sync writes it any more, so it
// must not stay "from Excel" (the lock below), count as a difference or be applied when the switch is turned on.
export async function storeExcelCustomerTiers(client, { erpIds, tiers }) {
  await client.query(
    "UPDATE customers SET erp_tier = NULL WHERE erp_tier IS NOT NULL AND erp_customer_id IS NOT NULL AND NOT (erp_customer_id = ANY($1::text[]))",
    [erpIds]
  );
  await client.query(
    `UPDATE customers c SET erp_tier = t.tier
       FROM unnest($1::text[], $2::text[]) AS t(erp_customer_id, tier)
      WHERE c.erp_customer_id = t.erp_customer_id AND c.erp_tier IS DISTINCT FROM t.tier`,
    [erpIds, tiers]
  );
}

// ---- where app and Excel differ, and "take Excel's" --------------------------------------------------------------------------------------
// ONE condition per switch, used for the count on the screen AND for the update when the switch is turned on, so "N differ" is exactly
// what turning it on changes. They follow the sync's own rules: name / brand / unit of a product edited by hand stay the app's (the sync
// never overwrites those, manually_edited_at), family, stock, status, codes and pack data follow Excel for every product. Only ACTIVE
// products (a product no longer sold may have left the workbook, its stored Excel copy can be old), except the status switch itself.
const DIFFERS = (col, side = `erp_${col}`) => `(${side} IS NOT NULL AND ${col} IS DISTINCT FROM ${side})`;
// Per switch: `base` (which products), `fields` (field -> "this field differs AND turning the switch on would change it") and `set`.
// `where` = base AND any of the fields, so the count, the differences list (excelDifferences.js, plan step A3), "take Excel's" for one
// record and turning the switch on all read the SAME condition and their numbers always agree.
const LINKED_ACTIVE = "active AND erp_product_id IS NOT NULL";
const byHand = (col) => `(manually_edited_at IS NULL AND ${DIFFERS(col)})`;
const rule = ({ base, fields, set }) => ({ base, fields, set, where: `${base} AND (${Object.values(fields).join(" OR ")})` });
export const PRODUCT_RULES = {
  product_identity: rule({
    base: LINKED_ACTIVE,
    fields: { name: byHand("name"), brand: byHand("brand"), unit: byHand("unit"), family: DIFFERS("family") },
    set: `name = CASE WHEN manually_edited_at IS NULL THEN COALESCE(erp_name, name) ELSE name END,
          brand = CASE WHEN manually_edited_at IS NULL THEN COALESCE(erp_brand, brand) ELSE brand END,
          unit = CASE WHEN manually_edited_at IS NULL THEN COALESCE(erp_unit, unit) ELSE unit END,
          family = COALESCE(erp_family, family), updated_at = now()`,
  }),
  product_stock: rule({
    base: LINKED_ACTIVE,
    fields: { stock_qty: DIFFERS("stock_qty") },
    set: "stock_qty = erp_stock_qty, stock_changed_at = now(), updated_at = now()",
  }),
  product_active: rule({
    base: "erp_product_id IS NOT NULL",
    fields: { active: DIFFERS("active") },
    set: "active = erp_active, updated_at = now()",
  }),
  product_codes: rule({
    base: LINKED_ACTIVE,
    fields: { hc_code: DIFFERS("hc_code"), sku: DIFFERS("sku") },
    set: "hc_code = COALESCE(erp_hc_code, hc_code), sku = COALESCE(erp_sku, sku), updated_at = now()",
  }),
  product_pack: rule({
    base: LINKED_ACTIVE,
    fields: { pack_cost_usd: DIFFERS("pack_cost_usd"), items_per_pack: DIFFERS("items_per_pack"), pack_netto_kg: DIFFERS("pack_netto_kg"), size_l: DIFFERS("size_l") },
    set: `pack_cost_usd = COALESCE(erp_pack_cost_usd, pack_cost_usd), items_per_pack = COALESCE(erp_items_per_pack, items_per_pack),
          pack_netto_kg = COALESCE(erp_pack_netto_kg, pack_netto_kg), size_l = COALESCE(erp_size_l, size_l), cost_inputs_checked_at = NULL, updated_at = now()`,
  }),
};
// Competitors are never touched (as in the sync); only customers linked to an Excel customer.
export const TIER_DIFFERS = `c.erp_customer_id IS NOT NULL AND c.erp_tier IS NOT NULL AND c.customer_tier IS DISTINCT FROM c.erp_tier AND c.customer_tier IS DISTINCT FROM 'competitor'`;

// How many records differ from Excel for a switch; null = nothing to compare (raw data, and the customer fields Excel only fills when empty).
export async function countExcelDifferences(key, db = pool) {
  if (key === "product_prices") return (await tierPriceDifferences(db)).length;
  if (key === "product_retail") return (await retailDifferences(db)).length;
  if (PRODUCT_RULES[key]) return (await db.query(`SELECT count(*)::int AS n FROM products WHERE ${PRODUCT_RULES[key].where}`)).rows[0].n;
  if (key === "customer_tier") return (await db.query(`SELECT count(*)::int AS n FROM customers c WHERE ${TIER_DIFFERS}`)).rows[0].n;
  return null;
}

// Excel's stored values are applied where they differ (inside the caller's transaction): for every record when a switch is turned on, or
// only for `ids` (product ids / customer ids) when a person takes Excel's value for single records on the differences screen
// (excelDifferences.js). Returns the ids of the records changed; none for the switches with nothing stored (the next sync refills them).
export async function applyExcelValues(client, key, { userId = null, ids = null, reason = "Tier from ERP workbook (Excel sync switched on)" } = {}) {
  if (PRODUCT_RULES[key]) {
    // only as a whole: the stock is never taken for single records (see below)
    if (key === "product_stock" && ids) throw new Error("the stock follows Excel only as a whole");
    // the pack data before Excel's, for the product's cost history (plan step B3; written by applyLandingCosts below, one insert)
    const packBefore = key === "product_pack" ? await readCostInputs(client, { productIds: ids }) : null;
    // the products in id order first, as the cost ledger takes them (productLocks.js; review of plan step C2: no deadlock with a posting)
    await lockProductsInOrder(client, ids);
    const { rows } = await client.query(
      `UPDATE products SET ${PRODUCT_RULES[key].set} WHERE (${PRODUCT_RULES[key].where}) AND ($1::int[] IS NULL OR id = ANY($1)) RETURNING id, erp_product_id`,
      [ids]
    );
    // products.synced_at is "the moment of the Excel stock" (orders/appStock.js reads it to know which returns Excel already holds). The
    // quantities now in charge are those of the last sync that carried products, so that is their moment -- for every product whose stored
    // Excel quantity is current (also the ones that did not differ), never moved backwards. A single product's quantity
    // cannot carry that moment, which is why the stock is never taken record by record.
    if (key === "product_stock") {
      await client.query(
        `UPDATE products p SET synced_at = last.at
           FROM (SELECT MAX(at) AS at FROM erp_sync_runs WHERE jsonb_typeof(counts->'products') = 'number') last
          WHERE p.active AND p.erp_product_id IS NOT NULL AND p.erp_stock_qty IS NOT NULL
            AND last.at IS NOT NULL AND (p.synced_at IS NULL OR p.synced_at < last.at)`
      );
    }
    // the pack data decides the landing cost (landingCalc.js): recalculated for the products that changed, as the sync does
    // (the brand and, for antifreeze, the name and the group decide it too)
    if ((key === "product_pack" || key === "product_identity") && rows.length) {
      await applyLandingCosts(client, rows.map((r) => r.erp_product_id), { source: ids ? "take_excel" : "excel_sync", userId, inputsBefore: packBefore });
    }
    return rows.map((r) => r.id);
  }
  if (key === "customer_tier") {
    const { rows } = await client.query(
      `WITH changes AS (
         SELECT c.id, c.customer_tier AS old_tier, c.erp_tier AS new_tier FROM customers c WHERE ${TIER_DIFFERS} AND ($3::int[] IS NULL OR c.id = ANY($3))
       ), upd AS (
         UPDATE customers c SET customer_tier = ch.new_tier FROM changes ch WHERE c.id = ch.id RETURNING c.id
       )
       INSERT INTO customer_level_audit (customer_id, old_tier, new_tier, reason, changed_by)
       SELECT id, old_tier, new_tier, $2, $1 FROM changes RETURNING customer_id`,
      [userId, reason, ids]
    );
    return rows.map((r) => r.customer_id);
  }
  return [];
}

// Saves one switch -- or, for one of the LINKED_BOOKS, all five. Everything in ONE transaction with the app_settings row locked (two taps
// or a parallel request cannot apply twice): the value(s), Excel's stored values on a real off -> on change, and one log row per key that
// really changed. A failure leaves all of it as it was. One Telegram notice for the whole change.
// Returns { key, on, changed, was, keys } (changed = records Excel changed; was = the value of `key` before; keys = every key switched).
export async function setExcelSwitch(key, on, { userId = null } = {}) {
  if (!isExcelSwitchKey(key)) throw new Error(`unknown Excel sync switch ${key}`);
  if (typeof on !== "boolean") throw new Error("on must be true or false");
  const keys = linkedKeys(key);
  const client = await pool.connect();
  let before;
  let changed = 0;
  const flipped = [];
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    const { rows } = await client.query("SELECT excel_sync_switches, tier_prices_from_excel, retail_from_excel FROM app_settings WHERE id = 1 FOR UPDATE");
    before = fromRow(rows[0]);
    // a product switch rewrites many products: in id order first, as the cost ledger takes them (productLocks.js; review of plan step C2)
    if (keys.some((k) => k.startsWith("product_"))) await lockProductsInOrder(client);
    for (const k of keys) {
      let applied = 0;
      if (k === "product_prices") {
        applied = await switchTierPricesIn(client, on, { userId });
      } else if (k === "product_retail") {
        // as PATCH /api/settings always did: while it is (turned) on, Excel's retail prices apply at once
        await setLandingSetting("retailFromExcel", on, client);
        // (exactly the products of the differences list, so "N differ" is what changes; the sync's own step keeps its own rule)
        if (on) applied = (await applyExcelRetailTo(client, { listedOnly: true })).length;
      } else {
        await client.query("UPDATE app_settings SET excel_sync_switches = excel_sync_switches || jsonb_build_object($1::text, $2::boolean) WHERE id = 1", [k, on]);
        if (on && !before[k]) applied = (await applyExcelValues(client, k, { userId })).length;
      }
      changed += applied;
      if (on !== before[k]) {
        flipped.push(k);
        await client.query("INSERT INTO excel_sync_switch_log (key, value, changed_by, applied_count) VALUES ($1, $2, $3, $4)", [k, on, userId, on ? applied : null]);
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  if (flipped.length) tellOwner(flipped, on, changed, userId).catch((err) => console.error("Excel sync switch notice failed:", err.message));
  return { key, on, changed, was: before[key], keys };
}

// One message to the Telegram alert chats (the same chats the big-drop guard writes to): who switched what (the linked five in one message).
// `who` is already escaped. Exported for the test: the text is the only part of the notice a test can read.
export function excelSwitchNotice(keys, on, changed, who = "") {
  const names = keys.map((k) => escapeHtml(BY_KEY.get(k).label));
  const list = keys.length > 1 ? `${names.map((n) => `• ${n}`).join("\n")}\nԱյս տվյալները հաշվարկվում են մեկը մյուսից, ուստի փոխվում են միասին։` : `${names[0]}։`;
  return on
    ? `🔄 <b>Excel համաժամացում՝ միացվեց</b>${who}\n${list}\nExcel-ը նորից թարմացնում է այս տվյալը${changed > 0 ? ` (փոխվեց ${changed} գրառում)` : ""}։`
    : `⏸ <b>Excel համաժամացում՝ անջատվեց</b>${who}\n${list}\nExcel-ը այլևս չի փոխում այս տվյալը, այն փոխվում է միայն հավելվածում։`;
}

async function tellOwner(keys, on, changed, userId) {
  const { rows } = await pool.query("SELECT name FROM users WHERE id = $1", [userId]);
  await notifyTelegram(excelSwitchNotice(keys, on, changed, rows[0]?.name ? ` (${escapeHtml(rows[0].name)})` : ""));
}

// The Settings screen: every switch with its state, the differences count and its last change.
export async function listExcelSwitches(db = pool) {
  const [state, { rows: log }, { rows: runs }, pause] = await Promise.all([
    getExcelSwitches(db),
    db.query(
      `SELECT DISTINCT ON (l.key) l.key, l.changed_at, u.name AS changed_by_name
         FROM excel_sync_switch_log l LEFT JOIN users u ON u.id = l.changed_by ORDER BY l.key, l.changed_at DESC, l.id DESC`
    ),
    db.query("SELECT MAX(at) AS at FROM erp_sync_runs"),
    getSyncPause(db),
  ]);
  const last = new Map(log.map((r) => [r.key, r]));
  // the products whose prices are set in the app (an approved price proposal, plan step B6; listed on the prices switch's sheet)
  const appSet = (await db.query("SELECT count(*)::int AS n FROM products WHERE NOT prices_from_excel OR NOT retail_price_from_excel")).rows[0].n;
  const switches = [];
  for (const s of EXCEL_SWITCHES) {
    switches.push({
      key: s.key,
      group: s.group,
      risk: s.risk,
      needs_confirm: needsRiskConfirm(s.key),
      linked: LINKED_BOOKS.includes(s.key) ? LINKED_BOOKS : undefined,
      on: state[s.key],
      differences: await countExcelDifferences(s.key, db),
      ...(s.key === "product_prices" ? { app_set: appSet } : {}),
      changed_at: last.get(s.key)?.changed_at ?? null,
      changed_by_name: last.get(s.key)?.changed_by_name ?? null,
    });
  }
  return { switches, last_sync_at: runs[0]?.at ?? null, paused: pause.paused };
}

// ---- the "from Excel" lock (plan step A2) ---------------------------------------------------------------------------------------------------
// While a switch is ON, the fields the next Excel sync would overwrite cannot be edited in the app (the edit forms show them as "from
// Excel"); while it is OFF they are editable as before. ONE rule: every writer of these fields asks here (the product PATCH and
// deactivate, the bulk price edit, the HC code list, the price-list import, the purchase price alert, the customer PATCH and the
// customer edit requests), and the same list goes to the forms as `excel_locked` on the product / customer they load.
// A field is locked exactly when the sync writes it:
//  - only for a record linked to Excel (products.erp_product_id / customers.erp_customer_id): the sync never writes the others;
//  - where the sync never lets a blank Excel cell change the app's value (prices, retail, status, codes, stock, family, the customer's
//    tier), only while Excel holds a value for it (the erp_* side column the sync keeps on every upload);
//  - a record that left the workbook has no stored Excel value any more (the sync clears them: storeExcelProductValues,
//    storeExcelCustomerTiers), so nothing of it is locked;
//  - the pack data is written as the workbook has it, blank cells too, so all four pack fields are locked together while Excel holds
//    any pack value for the product (it was in the last upload and the uploads carry pack data);
//  - a competitor's tier is never touched by the sync, so marking a customer as competitor is always allowed (`free`).
// name / brand / unit are NOT locked: a hand edit of those is a supported correction that sticks (products.manually_edited_at;
// POST /products/:id/resync undoes it).
const holds = (side) => (row) => row[side] !== null && row[side] !== undefined && String(row[side]).trim() !== "";
// the sync skips a product's prices when the workbook row has no base price, and a product an approved price proposal took out of Excel's
// price sync (products.prices_from_excel / retail_price_from_excel false, plan step B6): the app is in charge of its prices, whatever the switch
const holdsPrice = (side) => (row) => row.prices_from_excel !== false && Number(row.erp_unit_price_amd) > 0 && holds(side)(row);
const holdsPack = (row) => ["erp_pack_cost_usd", "erp_items_per_pack", "erp_pack_netto_kg", "erp_size_l"].some((side) => holds(side)(row));
const LOCK_RULES = {
  product: {
    linked: (row) => holds("erp_product_id")(row),
    fields: {
      family: { key: "product_identity", when: holds("erp_family") },
      unit_price_amd: { key: "product_prices", when: holdsPrice("erp_unit_price_amd") },
      bronze_price_amd: { key: "product_prices", when: holdsPrice("erp_bronze_price_amd") },
      silver_price_amd: { key: "product_prices", when: holdsPrice("erp_silver_price_amd") },
      gold_price_amd: { key: "product_prices", when: holdsPrice("erp_gold_price_amd") },
      retail_price_amd: { key: "product_retail", when: (row) => row.retail_price_from_excel !== false && Number(row.erp_retail_price_amd) > 0 },
      active: { key: "product_active", when: holds("erp_active") },
      hc_code: { key: "product_codes", when: holds("erp_hc_code") },
      sku: { key: "product_codes", when: holds("erp_sku") },
      pack_cost_usd: { key: "product_pack", when: holdsPack },
      items_per_pack: { key: "product_pack", when: holdsPack },
      pack_netto_kg: { key: "product_pack", when: holdsPack },
      size_l: { key: "product_pack", when: holdsPack },
      stock_qty: { key: "product_stock", when: holds("erp_stock_qty") },
    },
  },
  customer: {
    linked: (row) => holds("erp_customer_id")(row),
    fields: {
      customer_tier: { key: "customer_tier", when: (row) => holds("erp_tier")(row) && row.customer_tier !== "competitor", free: (proposed) => proposed === "competitor" },
    },
  },
};

// The fields of this product / customer row the Excel sync is in charge of now. `row` = the stored row (with its erp_* columns),
// `switches` = getExcelSwitches(). kind: "product" | "customer".
export function excelLockedFields(kind, row, switches) {
  const rules = LOCK_RULES[kind];
  if (!rules || !row || !rules.linked(row)) return [];
  return Object.entries(rules.fields)
    .filter(([, rule]) => switches[rule.key] !== false && (!rule.when || rule.when(row)))
    .map(([field]) => field);
}

// "The same value": what an edit form sends back for a field nobody touched. AMD prices are whole numbers on screen (a workbook price of
// 6363.6364 comes back as 6364), numbers arrive as text or number, an emptied text field is null or "".
const AMD_FIELDS = new Set(["unit_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd", "retail_price_amd"]);
const NUMBER_FIELDS = new Set(["pack_cost_usd", "items_per_pack", "pack_netto_kg", "size_l", "stock_qty"]);
const blank = (v) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
function sameValue(field, current, proposed) {
  if (blank(current) || blank(proposed)) return blank(current) && blank(proposed);
  if (AMD_FIELDS.has(field)) return Number.isFinite(Number(proposed)) && Math.round(Number(current)) === Math.round(Number(proposed));
  if (NUMBER_FIELDS.has(field)) return Number.isFinite(Number(proposed)) && Math.abs(Number(current) - Number(proposed)) < 1e-9;
  if (typeof current === "boolean") return current === proposed;
  // text: spaces at the ends aside (a SKU is stored without any: productSku.js cleanSku)
  const text = (v) => (field === "sku" ? String(v).replace(/\s+/g, "") : String(v).trim());
  return text(current) === text(proposed);
}

// The locked fields a request would really change (`changes` = { field: proposed value }; a field left out or sent with its current
// value is no change: old phones send whole forms). Not empty = the request is refused whole.
export function excelLockedChanges(kind, row, changes, switches) {
  const free = (field) => LOCK_RULES[kind].fields[field].free?.(changes[field]) === true;
  // A customer is judged by its Excel link AFTER the request: unlinked, or linked to another Excel customer (its stored Excel tier is
  // cleared by the trigger of migration 251), in the same request = no longer written by the sync.
  if (kind === "customer" && row && changes.erp_customer_id !== undefined) {
    const linkAfter = String(changes.erp_customer_id ?? "").trim();
    if (linkAfter !== String(row.erp_customer_id ?? "").trim()) row = { ...row, erp_customer_id: linkAfter || null, erp_tier: null };
  }
  return excelLockedFields(kind, row, switches).filter((field) => changes[field] !== undefined && !free(field) && !sameValue(field, row[field], changes[field]));
}

// The 409 body every writer answers with. The text is for an app older than the lock (it shows `error` as it is); the app of today
// reads `code` + `fields` and says it in the person's language (api/core.js).
export function excelLockedBody(fields) {
  return {
    error: `This data comes from Excel and cannot be changed in the app while its Excel sync is on: ${fields.join(", ")}. Admin or CEO: Settings > Excel sync.`,
    code: "excel_locked",
    fields,
  };
}

// ---- for the routes that take Excel data outside the main sync ---------------------------------------------------------------------------
// The bot's own endpoints (Cashflow sheet, Purchase_IN, daily report): while the switch is off the push is answered 200 "skipped" and
// nothing changes, so the bot raises no alarm and keeps no failure in its journal.
export function skipWhenSwitchedOff(key) {
  return async (_req, res, next) => {
    try {
      if (!(await isExcelSwitchOn(key))) return res.json({ ok: true, skipped: true, reason: "switched_off" });
    } catch (err) {
      return next(err);
    }
    next();
  };
}

// A person uploading the same Excel data by hand (Cashflow workbook, Purchase_IN): refused with a plain reason while the switch is off.
export function refuseWhenSwitchedOff(key) {
  return async (_req, res, next) => {
    try {
      if (!(await isExcelSwitchOn(key))) {
        return res.status(409).json({ error: "Excel sync is switched off for this data (Settings > Excel sync). Turn it on to upload the Excel file.", code: "excel_switch_off", key });
      }
    } catch (err) {
      return next(err);
    }
    next();
  };
}
