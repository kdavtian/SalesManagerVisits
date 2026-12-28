// Landing cost calculated by the app (owner, 2026-10-19): the Excel Products sheet gives the supplier price of a pack in USD
// (+ items per pack, kg, litres) and the app applies the cost model of the Products-page calculator (costModel.js: per-brand
// legal transport and real freight, ecology, customs, excise, import VAT, clearance) at the USD rate set in App configuration.
// The workbook's own Landing Cost AMD (rate 377.5, Excel formulas) stays in landing_workbook_amd: the fallback for a product
// without pack data and for an outlier, and the reference the Data quality check compares with.
import { inTransaction, pool } from "../db/pool.js";
import { lockProductsInOrder } from "./productLocks.js";
import { COST_MODEL_FIELDS, COST_RATES_DEFAULT, LANDING_RATE_KEYS, landingCost, isExciseFree } from "../../../client/public/js/costModel.js";
import { getCostModel, setCostModel } from "./costModelStore.js";
import { costInputChanges, writeCostLog } from "./productCostLog.js";

// A calculated value more than this far from the workbook's is not trusted (wrong pack data in Excel is far likelier than a real
// 20 % difference: the model reproduces the workbook within about 3 % at the same rate); the workbook's value stays and Data quality lists it.
export const OUTLIER_SHARE = 0.2;

// The landing-cost rates (freight, declared transport, customs, ecology, excise, import VAT, clearance) with the range each may take.
// They are part of the company cost model (costModelStore.js, the one place they are stored); the ranges are the model's own
// (costModel.js COST_MODEL_FIELDS). Kept under this name for the older App configuration fields (PATCH /api/settings landing_rates).
export const LANDING_RATE_FIELDS = Object.freeze(Object.fromEntries(LANDING_RATE_KEYS.map((k) => [k, COST_MODEL_FIELDS[k]])));

const roundRate = (n) => Math.round(n * 1e6) / 1e6;

// What the screen shows: the same numbers rounded alike, so a rate nobody changed equals its default (and shows as empty).
export const displayRates = (effective) => Object.fromEntries(Object.keys(LANDING_RATE_FIELDS).map((k) => [k, roundRate(effective[k])]));

export const landingRateDefaults = () => Object.fromEntries(Object.keys(LANDING_RATE_FIELDS).map((k) => [k, roundRate(COST_RATES_DEFAULT[k])]));

// rate and rates come from the company cost model; the two switches are their own settings.
export async function getLandingSettings(db = pool) {
  const { rows } = await db.query("SELECT landing_calc_enabled, retail_from_excel FROM app_settings WHERE id = 1");
  const model = await getCostModel(db);
  return {
    enabled: rows[0]?.landing_calc_enabled ?? true,
    rate: model.rate,
    retailFromExcel: rows[0]?.retail_from_excel ?? false,
    rates: Object.fromEntries(LANDING_RATE_KEYS.map((k) => [k, model[k]])),
  };
}

// The two switches (the USD rate is part of the cost model: costModelStore.js setCostModel).
export async function setLandingSetting(field, value, db = pool) {
  const column = { enabled: "landing_calc_enabled", retailFromExcel: "retail_from_excel" }[field];
  if (!column) throw new Error(`unknown landing setting ${field}`);
  await db.query(`INSERT INTO app_settings (id, ${column}) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET ${column} = EXCLUDED.${column}`, [value]);
}

// The older App configuration fields (a phone on the previous app): input = { key: number | null } for any of LANDING_RATE_FIELDS
// (null or "" = back to the built-in value). Saved through the one writer of the cost model, so there is one store and one history.
// Throws an Error whose message names the first bad entry; nothing is saved then. Returns the rates now in use.
export async function setLandingRates(input, { userId = null } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("landing_rates must be an object");
  const patch = Object.create(null);
  for (const [key, raw] of Object.entries(input)) {
    if (!Object.hasOwn(LANDING_RATE_FIELDS, key)) throw new Error(`unknown landing rate ${String(key).slice(0, 40)}`);
    patch[key] = raw === "" ? null : raw;
  }
  const { model } = await setCostModel(patch, { userId, source: "settings" });
  return displayRates(model);
}

const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

// The pack a products row is calculated with (costModel.js landingCost takes it): the EXACT pack figures (purchase price, items per pack,
// pack weight), or null when one of them is missing. Litres are NOT needed (owner, 2026-12-18: a filter, merch and other items without
// litres need no litres field): without them the per-litre clearance adds nothing, everything else is computed as for any product.
// The Cost card (productCost.js) breaks down exactly this pack, so its parts always add up to the figure stored here.
export function exactPack(row) {
  const packCostUsd = positive(row.pack_cost_usd);
  const items = positive(row.items_per_pack);
  const packKg = positive(row.pack_netto_kg);
  if (!packCostUsd || !items || !packKg) return null;
  return { brand: row.brand, size: positive(row.size_l) ?? 0, items, packKg, packCostUsd, ...(isExciseFree(row) && { noExcise: true }) };
}

// Oil weighs about 0.9 kg a litre: the weight of a pack when the product card leaves it empty (owner 2026-12-10: weight optional)
export const KG_PER_LITER_ESTIMATE = 0.9;

// The pack of a product whose card has the purchase price but not every pack figure (a product added in the app, not in the Excel): one
// item per pack stands in for a missing count; a missing weight is ~0.9 kg a litre, or no weight at all for a product without litres
// (freight and excise by weight are then 0: the estimate is the price with customs, ecology and import VAT). null only without a purchase
// price: never "no landing cost" because the litres are missing.
export function estimatePack(row) {
  const packCostUsd = positive(row.pack_cost_usd);
  if (!packCostUsd) return null;
  const size = positive(row.size_l);
  const items = positive(row.items_per_pack) ?? 1;
  const packKg = positive(row.pack_netto_kg) ?? (size ? Math.round(size * items * KG_PER_LITER_ESTIMATE * 1000) / 1000 : 0);
  return { brand: row.brand, size: size ?? 0, items, packKg, packCostUsd, ...(isExciseFree(row) && { noExcise: true }) };
}

/** The rates landingCost takes: the company's landing rates at the USD rate `rate`. */
export const landingRatesAt = (rate, rates = null) => ({ ...COST_RATES_DEFAULT, ...(rates ?? {}), rate });

/** The landing cost of a pack in AMD per item, rounded as it is stored (2 decimals), or null when it is not a positive number. */
export function landingAmdOf(pack, rate, rates = null) {
  if (!pack) return null;
  const { amd } = landingCost(pack, landingRatesAt(rate, rates));
  return Number.isFinite(amd) && amd > 0 ? Math.round(amd * 100) / 100 : null;
}

// Landing cost in AMD per item for one products row from its exact pack figures, or null when one of them is missing.
export function calculatedLandingAmd(row, rate, rates = null) {
  return landingAmdOf(exactPack(row), rate, rates);
}

// The landing cost of a product added in the app from its purchase price when a pack figure is missing (estimatePack).
export function estimatedLandingAmd(row, rate, rates = null) {
  return landingAmdOf(estimatePack(row), rate, rates);
}

/** The product card's live figures (form preview): the landing cost AMD from the purchase price, and whether it is an estimate. */
// `excel`: the product comes from the Excel (no estimate for it, as applyLandingCosts). `hasWorkbook`: it has the workbook's own landing
// cost (an app that does not say is taken to have one): without litres that figure stays, as in decideLanding. Calculation switched off: nothing.
export async function landingPreview(row, db = pool, { excel = false, hasWorkbook = excel } = {}) {
  const settings = await getLandingSettings(db);
  if (!settings.enabled) return { landing_cost_amd: null, estimated: false, usd_rate: settings.rate };
  const exact = hasWorkbook && !positive(row.size_l) ? null : calculatedLandingAmd(row, settings.rate, settings.rates);
  const amd = exact ?? (excel ? null : estimatedLandingAmd(row, settings.rate, settings.rates));
  return { landing_cost_amd: amd, estimated: amd != null && exact == null, usd_rate: settings.rate };
}

/**
 * The landing cost of one products row and where it comes from (pure; applyLandingCosts writes it): { amount, source }.
 * row: { brand, pack_cost_usd, items_per_pack, pack_netto_kg, size_l, landing_workbook_amd, erp_product_id, landing_cost_amd, landing_source };
 * settings: { enabled, rate, rates } (getLandingSettings).
 *  - exact pack figures -> 'calculated' (unless it is an outlier against the workbook's figure);
 *  - a product with the workbook's figure but NO litres keeps the workbook's figure, as before litres became optional (plan step B2:
 *    no Excel product's landing cost changes; before, a row without litres was never calculated);
 *  - a product added in the app with a purchase price but a figure missing -> 'estimated';
 *  - otherwise the workbook's figure, or nothing.
 */
export function decideLanding(row, settings) {
  const workbook = positive(row.landing_workbook_amd);
  const appMade = row.erp_product_id == null;
  const keepsWorkbook = workbook && !positive(row.size_l);
  const calc = settings.enabled && !keepsWorkbook ? calculatedLandingAmd(row, settings.rate, settings.rates) : null;
  // The workbook computes at its own rate (377.5), so the comparison is made at that rate: only a data error shows as a big gap. Antifreeze is
  // compared with excise too (the workbook has it) as well as without (once it is corrected there).
  const far = (noExcise) => Math.abs(landingAmdOf({ ...exactPack(row), noExcise }, 377.5) / workbook - 1) > OUTLIER_SHARE;
  // pack figures a person corrected or confirmed (cost_inputs_checked_at) are not judged by the Excel's old cost: it had the same mistakes
  const outlier = !row.cost_inputs_checked_at && calc && workbook && far(false) && (!isExciseFree(row) || far(true));
  if (calc && !outlier) return { amount: calc, source: "calculated" };
  if (!workbook && appMade && settings.enabled) {
    // only a product added in the app: an Excel product without its pack figures keeps the workbook's answer (the estimate's
    // "1 piece a box" would make a 12-piece box's price the cost of one piece)
    const estimate = estimatedLandingAmd(row, settings.rate, settings.rates);
    if (estimate) return { amount: estimate, source: "estimated" };
  }
  // the calculation is switched off: an app-made product keeps the landing cost it has (nothing else would give it one)
  if (!workbook && appMade && !settings.enabled) return { amount: row.landing_cost_amd ?? null, source: row.landing_source ?? null };
  return { amount: workbook, source: workbook ? "workbook" : null };
}

/** The landing source of a product whose landing cost is the moving average of its purchases (plan step C2, costLayers.js). */
export const PURCHASES_SOURCE = "purchases";

// Decides landing_cost_amd + landing_source for products (all, the given ERP ids, or the given product ids) and writes them.
// A product with no workbook figure (added in the app) gets an estimate from its purchase price when a pack figure is missing
// (landing_source 'estimated'). `db` is a pool or a transaction client. Returns { calculated, workbook, log }.
// The product's cost history (plan step B3, productCostLog.js) is written here, in ONE insert: every landing cost the UPDATE really
// changed (its RETURNING old/new, so two recalculations of the same change at once log it once) and, when the caller hands `inputsBefore`
// (readCostInputs: the products' cost inputs before its own update), every cost input that changed.
// `source` / `userId` say why and who (edit, excel_sync, cost_model, take_excel; recalc for anything else).
// `history: false` = the rows are only returned (`log`), for a caller that writes them itself (the Excel sync, in an optional step).
// `newErpIds` = products this call's caller has just created (the Excel sync): their first landing row has no old value, and is
// logged once even when the creating insert already stored the final figure.
export async function applyLandingCosts(
  db = pool,
  erpIds = null,
  { productIds = null, source = "recalc", userId = null, inputsBefore = null, history = true, newErpIds = null } = {}
) {
  const settings = await getLandingSettings(db);
  const { rows } = await db.query(
    `SELECT id, name, family, brand, pack_cost_usd, items_per_pack, pack_netto_kg, size_l, landing_workbook_amd, erp_product_id, landing_cost_amd, landing_source, cost_inputs_checked_at
       FROM products WHERE ($1::text[] IS NULL OR erp_product_id = ANY($1)) AND ($2::int[] IS NULL OR id = ANY($2))`,
    [erpIds, productIds]
  );
  const ids = [];
  const amounts = [];
  const sources = [];
  const log = [];
  const created = new Set(newErpIds ?? []);
  const createdRows = new Map();
  for (const row of rows) {
    // a product whose landing cost the purchases set (plan step C2: the moving average, costLayers.js) is left alone: Excel's figure still
    // lands in landing_workbook_amd (the Excel sync), its cost inputs are still logged below, the cost ledger is its only landing writer
    if (row.landing_source === PURCHASES_SOURCE) {
      for (const c of costInputChanges(inputsBefore?.get(row.id), row)) log.push({ product_id: row.id, field: c.field, old_value: c.old, new_value: c.new });
      continue;
    }
    const decided = decideLanding(row, settings);
    ids.push(row.id);
    amounts.push(decided.amount);
    sources.push(decided.source);
    for (const c of costInputChanges(inputsBefore?.get(row.id), row)) log.push({ product_id: row.id, field: c.field, old_value: c.old, new_value: c.new });
    if (row.erp_product_id != null && created.has(row.erp_product_id)) createdRows.set(row.id, { row, decided });
  }
  let changed = [];
  if (ids.length) {
    // in id order first, as the cost ledger takes them (productLocks.js; review of plan step C2): no deadlock with a posting
    await lockProductsInOrder(db, ids);
    // s = the rows as they were: what is logged is what this UPDATE changed, nothing a concurrent one already did
    ({ rows: changed } = await db.query(
      `UPDATE products p SET landing_cost_amd = t.amount, landing_source = t.source
         FROM unnest($1::int[], $2::numeric[], $3::text[]) AS t(id, amount, source),
              (SELECT id, landing_cost_amd AS old FROM products) s
        WHERE p.id = t.id AND s.id = p.id AND (p.landing_cost_amd IS DISTINCT FROM t.amount OR p.landing_source IS DISTINCT FROM t.source)
          -- re-checked on the row as it is when its lock is free: one the cost ledger took over meanwhile stays the ledger's
          AND p.landing_source IS DISTINCT FROM '${PURCHASES_SOURCE}'
        RETURNING p.id, s.old::float8 AS old_value, p.landing_cost_amd::float8 AS new_value, p.landing_source`,
      [ids, amounts, sources]
    ));
  }
  const loggedLanding = new Set();
  for (const r of changed) {
    const isNew = createdRows.has(r.id);
    if (!isNew && sameAmount(r.old_value, r.new_value)) continue; // only the source changed: no cost change to show
    if (isNew && r.new_value === null) continue;
    log.push({ product_id: r.id, field: "landing_cost_amd", old_value: isNew ? null : r.old_value, new_value: r.new_value, landing_source: r.landing_source });
    loggedLanding.add(r.id);
  }
  // a new product whose creating insert already stored the final figure: its first landing cost is still a row of its history
  for (const [id, { row, decided }] of createdRows) {
    if (loggedLanding.has(id) || row.landing_cost_amd === null) continue;
    log.push({ product_id: id, field: "landing_cost_amd", old_value: null, new_value: Number(row.landing_cost_amd), landing_source: decided.source });
  }
  if (history) await writeCostLog(db, log, { source, userId });
  return { calculated: sources.filter((s) => s === "calculated").length, workbook: sources.filter((s) => s === "workbook").length, log };
}

/**
 * At every start (index.js): the antifreeze and coolants whose stored cost still holds excise get the cost without it, logged in their cost
 * history like any recalculation. Nothing is written once they are right. One whose cost is the Excel's own figure (pack data missing) keeps it.
 */
export async function recalcExciseFree() {
  const { rows } = await pool.query("SELECT id, name, family FROM products");
  const ids = rows.filter(isExciseFree).map((r) => r.id);
  if (!ids.length) return null;
  return inTransaction(async (client) => {
    await lockProductsInOrder(client, ids); // before the figures are read: an edit saved in the same moment is not overwritten by an older cost
    return applyLandingCosts(client, null, { productIds: ids });
  });
}

const sameAmount = (a, b) => (a === null ? b === null : b !== null && Math.abs(a - b) < 1e-9);

// Retail prices from Excel (owner, 2026-10-19: "yes, from Excel"): while retail_from_excel is on, every product whose workbook
// Retail Price differs from the app's takes it (like bronze/silver/gold, a hand edit does not freeze it). Changes go to the price
// history. Returns the number of products changed.
export async function applyExcelRetail(db = pool, erpIds = null) {
  return (await applyExcelRetailTo(db, { erpIds })).length;
}

// Where the app's retail price and Excel's differ, as the differences list shows it (retailDifferences below): an ACTIVE product linked
// to Excel whose price on screen (its retail price, or its standard price while it has none) is not Excel's. `p` = the products alias.
// A product whose retail price an approved price proposal set (retail_price_from_excel false, plan step B6) is the app's: never listed or applied.
const RETAIL_LISTED = (p) =>
  `${p}.active AND ${p}.retail_price_from_excel AND ${p}.erp_product_id IS NOT NULL AND ${p}.erp_retail_price_amd > 0 AND COALESCE(${p}.retail_price_amd, ${p}.unit_price_amd) IS DISTINCT FROM ${p}.erp_retail_price_amd`;

// The same, returning the ids of the products changed.
//  - the Excel sync's own path (erpIds = the products of the upload): every product of the upload whose stored retail price is not
//    Excel's, as always;
//  - `listedOnly` (a person: the switch turned on, or "take Excel's" for `productIds` on the differences screen, erp/excelDifferences.js):
//    EXACTLY the records of the differences list, so "N differ" is what changes. `changedBy` / `note` name the person in the price
//    history; `firstPriceToo` also writes the history line of a product that had no retail price of its own (old value empty).
export async function applyExcelRetailTo(db = pool, { erpIds = null, productIds = null, listedOnly = false, changedBy = null, note = "ERP sync", firstPriceToo = false } = {}) {
  const { rows } = await db.query(
    `UPDATE products p SET retail_price_amd = p.erp_retail_price_amd, updated_at = now()
       FROM (SELECT id, retail_price_amd AS old FROM products) s
      WHERE p.id = s.id AND ${listedOnly ? RETAIL_LISTED("p") : "p.retail_price_from_excel AND p.erp_retail_price_amd > 0 AND p.retail_price_amd IS DISTINCT FROM p.erp_retail_price_amd"}
        AND ($1::text[] IS NULL OR p.erp_product_id = ANY($1)) AND ($2::int[] IS NULL OR p.id = ANY($2))
      RETURNING p.id, s.old AS old_value, p.retail_price_amd AS new_value`,
    [erpIds, productIds]
  );
  for (const r of rows) {
    if (r.old_value === null ? !firstPriceToo : Number(r.old_value) === Number(r.new_value)) continue;
    await db.query(
      `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note) VALUES ($1, 'retail', $2, $3, $4, $5)`,
      [r.id, r.old_value, r.new_value, changedBy, note]
    );
  }
  return rows.map((r) => r.id);
}

// Where the app's retail price and Excel's differ (the differences list, and what turning "Retail price from Excel" on changes).
export async function retailDifferences(db = pool) {
  const { rows } = await db.query(
    `SELECT id, name, brand, unit, COALESCE(retail_price_amd, unit_price_amd)::float8 AS app_retail, erp_retail_price_amd::float8 AS excel_retail
       FROM products p
      WHERE ${RETAIL_LISTED("p")}
      ORDER BY brand, name, unit`
  );
  return rows;
}
