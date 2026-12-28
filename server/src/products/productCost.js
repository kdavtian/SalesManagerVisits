// The product page's "Cost" card (owner, 2026-12-18; docs/data-simplification-plan.md step B3): what one piece of a product costs us and
// how that number is built -- the purchase price, freight, duties, excise, import VAT, clearance and other costs, where the figure comes
// from (Excel / Calculated / Estimated; Purchases from plan step C2), the net cost at the default wholesale price with its parts, and
// the product's cost history (productCostLog.js).
//
// NO formula of its own: the landing parts are costModel.js landingCost of exactly the pack landingCalc.js decides with (exactPack /
// estimatePack), at the company cost model's rates (costModelStore.js), and the net cost is costModel.js netCost with the same inputs as
// orders/discountPolicy.js netCostAtPrice (the number every list and discount check shows). The breakdown is computed on read, never stored.
// Phase C reuses this shape: a 'purchases' landing cost will carry its parts from the cost layers instead of the pack calculation.
import { pool } from "../db/pool.js";
import { landingCost, netCost, productLiters, brandKey } from "../../../client/public/js/costModel.js";
import { packFiguresChanged, packWeightProblem } from "../../../client/public/js/shared/packWeight.js";
import { costBasis, displayNetCost, shownNetCost } from "../orders/discountPolicy.js";
import { getCostModel } from "./costModelStore.js";
import { decideLanding, estimatePack, exactPack, getLandingSettings, landingRatesAt, OUTLIER_SHARE } from "./landingCalc.js";
import { COST_INPUT_FIELDS, listProductCostLog } from "./productCostLog.js";
import { excelLockedFields, getExcelSwitches } from "../erp/excelSwitches.js";
import { excelBeside } from "./costHistory.js";

/** Where a product's landing cost comes from, as the card says it ('purchases': the moving average of its purchases, plan step C2). */
export const COST_SOURCES = Object.freeze(["purchases", "excel", "calculated", "estimated", "none"]);
// opening: a corrected opening of the cost ledger put back by the switch off (plan step C4, costOpening.js)
const SOURCE_OF = Object.freeze({ workbook: "excel", calculated: "calculated", estimated: "estimated", purchases: "purchases", opening: "opening" });
/** The landing parts, in the order the card lists them (costModel.js landingCost's names). */
export const LANDING_PARTS = Object.freeze(["cost", "tLegal", "tReal", "eco", "customs", "excise", "vat", "handling", "other"]);

const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const round2 = (n) => Math.round(n * 100) / 100;
// a stored landing cost and a recalculated one are "the same" within half a dram (the stored value has 2 decimals)
const STALE_TOLERANCE_AMD = 0.5;

/**
 * Whole numbers that add up to `total` exactly (largest remainder): each value rounded down, then the units still missing go to the
 * values with the largest fractions (or, when the floors overshoot, are taken from those with the smallest). Pure.
 * The card shows whole AMD, and a list of parts must add up to the total it shows under them (rounding each part on its own does not).
 */
export function wholeParts(values, total) {
  const v = values.map((x) => (Number.isFinite(Number(x)) ? Number(x) : 0));
  const out = v.map((x) => Math.floor(x));
  let missing = Math.round(total) - out.reduce((a, b) => a + b, 0);
  if (!v.length || missing === 0) return out;
  const byFraction = v.map((x, i) => ({ i, f: x - Math.floor(x) })).sort((a, b) => b.f - a.f || a.i - b.i);
  const order = missing > 0 ? byFraction : byFraction.slice().reverse();
  const step = missing > 0 ? 1 : -1;
  for (let k = 0; missing !== 0; k = (k + 1) % order.length) {
    out[order[k].i] += step;
    missing -= step;
  }
  return out;
}

/**
 * The parts of one pack's landing cost per piece: [{ part, usd, amd, amd_exact }] + the total. Pure.
 * `amd` (each part and the total) is whole AMD as the card shows it, and the parts add up to the total exactly; `total` = the whole
 * figure the parts must add up to (the landing cost the card shows above them), else the calculation's own, rounded.
 */
export function landingParts(pack, rate, rates, { total = null } = {}) {
  const r = landingCost(pack, landingRatesAt(rate, rates));
  const exact = LANDING_PARTS.map((part) => r[part] * rate);
  const sum = Number.isFinite(total) && Math.abs(total - r.amd) < 1 ? total : Math.round(r.amd);
  const whole = wholeParts(exact, sum);
  return {
    parts: LANDING_PARTS.map((part, i) => ({ part, usd: Math.round(r[part] * 1e4) / 1e4, amd: whole[i], amd_exact: round2(exact[i]) })),
    usd: Math.round(r.usd * 1e4) / 1e4,
    amd: sum,
    amd_exact: round2(r.amd),
    netto_kg: Math.round(r.netto * 1e4) / 1e4,
  };
}

// Why a figure is an estimate (with what stands in for the missing figure), or why there is none: codes the card words (i18n pc_reason_*).
function costReasons(row, source) {
  if (!positive(row.pack_cost_usd)) return ["no_purchase_price"];
  const out = [];
  if (source === "estimated") {
    if (!positive(row.items_per_pack)) out.push("no_items_per_pack");
    if (!positive(row.pack_netto_kg)) out.push(positive(row.size_l) ? "weight_from_litres" : "no_weight_no_freight");
  } else {
    // a product from the Excel gets no estimate: only what is missing
    if (!positive(row.items_per_pack)) out.push("missing_items_per_pack");
    if (!positive(row.pack_netto_kg)) out.push("missing_pack_weight");
  }
  return out;
}

// The net cost the lists show: `net` IS discountPolicy.js shownNetCost of the same row (at the default wholesale price, no channel = the
// dearest commission, the raw stored landing cost, one rounding), so the card and the lists never differ by a dram. With the model, its
// parts in whole AMD that add up to `net` exactly (landing, commission, each overhead item, VAT, profit tax). With no selling price the net
// cost is the landing cost and has no parts. Excel's own net cost plays no part (plan step C5: basis "model" or "none" only).
function netCostPart(priced, model) {
  const basis = costBasis(priced);
  const priceKind = Number(priced.silver_price_amd) > 0 ? "silver" : Number(priced.bronze_price_amd) > 0 ? "bronze" : Number(priced.unit_price_amd) > 0 ? "unit" : null;
  const price = priceKind ? Number(priced[`${priceKind}_price_amd`]) : 0;
  if (basis === "none") return { basis, net: null, price: price || null, price_kind: priceKind, net_margin_pct: null };
  const net = shownNetCost(priced, model);
  const marginOf = (n) => (price > 0 ? Math.round(((price - n) / price) * 1000) / 10 : null);
  if (basis !== "model" || !(price > 0)) return { basis, net, net_exact: round2(displayNetCost(priced, model)), price: price || null, price_kind: priceKind, net_margin_pct: marginOf(net) };
  const landing = Number(priced.landing_cost_amd);
  const n = netCost({ landing, price, liters: productLiters(priced) }, model, { channel: null });
  // the landing line is the landing cost the card shows above; the other parts share what is left of the shown net cost
  const landingWhole = Math.round(landing);
  const rest = wholeParts([n.commission, ...n.items.map((i) => i.amount), n.vatTax, n.ptax], net - landingWhole);
  const items = n.items.map((i, k) => ({ id: i.id, label: i.label ?? null, labelKey: i.labelKey ?? null, kind: i.kind, value: i.value, amount: rest[1 + k], amount_exact: round2(i.amount) }));
  return {
    basis,
    net,
    net_exact: round2(n.net),
    price,
    price_kind: priceKind,
    mode: n.mode,
    liters: productLiters(priced),
    landing: landingWhole,
    commission_pct: n.commissionPct,
    commission: rest[0],
    overhead: items.reduce((a, i) => a + i.amount, 0),
    overhead_items: items,
    vat_tax: rest[rest.length - 2],
    vat_in: round2(n.vatIn),
    ptax: rest[rest.length - 1],
    profit: price - net,
    net_margin_pct: marginOf(net),
  };
}

/**
 * The breakdown of one products row (pure). settings = getLandingSettings(); model = getCostModel().
 * preview = true: the row holds inputs that are not saved yet; the landing cost shown is the one a save would store.
 * Returns { source, landing_amd, stored_landing_amd, breakdown, comparison, stale, recalculated_amd, estimated_reasons, notes, inputs,
 *           usd_rate, calc_enabled, net }.
 */
export function costBreakdownOf(row, settings, model, { preview = false } = {}) {
  // the landing cost is the moving average of the product's purchases (plan step C2, costLayers.js): the pack figures no longer decide it,
  // so an edit of them changes nothing here, and it is never "stale" against the formula; Excel's own figure is shown beside it (C-3)
  if (row.landing_source === "purchases") return purchasesBreakdownOf(row, settings, model);
  const decided = decideLanding(row, settings);
  const decidedAmd = decided.amount == null ? null : round2(Number(decided.amount));
  const storedAmd = positive(row.landing_cost_amd) ? round2(Number(row.landing_cost_amd)) : null;
  const landing = preview ? positive(decidedAmd) : storedAmd;
  // the row the figures are read from: as stored, or with the landing cost a save would store (the raw figure, never re-rounded)
  const priced = preview ? { ...row, landing_cost_amd: landing ? decided.amount : null } : row;
  const landingWhole = landing ? Math.round(Number(priced.landing_cost_amd)) : null;
  const rawSource = preview ? decided.source : row.landing_source ?? (storedAmd ? decided.source : null);
  const source = landing ? (SOURCE_OF[rawSource] ?? "none") : "none";
  const exact = exactPack(row);
  const rate = settings.rate;
  // stale: the stored figure is not what the rules give today (a changed rate whose recalculation failed, data written around the rules);
  // said, never silently shown as two numbers
  const stale =
    !preview &&
    settings.enabled &&
    (storedAmd === null ? decidedAmd !== null : decidedAmd === null || Math.abs(storedAmd - decidedAmd) > STALE_TOLERANCE_AMD || (row.landing_source ?? null) !== (decided.source ?? null));
  // the parts add up to the landing cost shown above them (when they are its parts: not stale)
  const partsTotal = stale ? null : landingWhole;
  let breakdown = null;
  let comparison = null;
  const notes = [];
  if (source === "calculated" && exact) breakdown = landingParts(exact, rate, settings.rates, { total: partsTotal });
  else if (source === "estimated") {
    const pack = estimatePack(row);
    if (pack) breakdown = landingParts(pack, rate, settings.rates, { total: partsTotal });
  } else if (source === "excel" && exact) {
    // Excel's own figure stays; the app's calculation from the same pack figures is shown beside it, for comparison only. Why:
    // the calculation is off, the product has no litres, today's rules would replace it (stale: recalculated at the next change), or
    // the calculation is too far from the workbook's (an outlier)
    const calc = landingParts(exact, rate, settings.rates);
    const why = !settings.enabled ? "calc_off" : !positive(row.size_l) ? "no_litres" : stale && decided.source === "calculated" ? "stale" : "outlier";
    comparison = { ...calc, reason: why, outlier_share: OUTLIER_SHARE };
  }
  if (breakdown && !positive(row.size_l)) notes.push("no_litres_no_clearance");
  if (!settings.enabled) notes.push("calc_off");
  return {
    source,
    landing_amd: landing,
    landing_whole_amd: landingWhole,
    stored_landing_amd: storedAmd,
    workbook_amd: positive(row.landing_workbook_amd) ? round2(Number(row.landing_workbook_amd)) : null,
    breakdown,
    comparison,
    stale,
    recalculated_amd: stale ? decidedAmd : null,
    estimated_reasons: source === "estimated" || source === "none" ? costReasons(row, source) : [],
    notes,
    inputs: {
      ...Object.fromEntries(COST_INPUT_FIELDS.map((f) => [f, positive(row[f])])),
      brand: row.brand ?? null,
      brand_key: brandKey(row.brand),
      excel_product: row.erp_product_id != null,
    },
    usd_rate: rate,
    calc_enabled: settings.enabled,
    net: netCostPart(priced, model),
  };
}

// The card of a product whose landing cost comes from its purchases (C2: the figure, the source, Excel's figure beside it, the net cost;
// C3 adds "how this cost was built" from the layers).
function purchasesBreakdownOf(row, settings, model) {
  const storedAmd = positive(row.landing_cost_amd) ? round2(Number(row.landing_cost_amd)) : null;
  return {
    source: storedAmd ? "purchases" : "none",
    landing_amd: storedAmd,
    landing_whole_amd: storedAmd ? Math.round(Number(row.landing_cost_amd)) : null,
    stored_landing_amd: storedAmd,
    workbook_amd: positive(row.landing_workbook_amd) ? round2(Number(row.landing_workbook_amd)) : null,
    breakdown: null,
    comparison: null,
    stale: false,
    recalculated_amd: null,
    estimated_reasons: [],
    notes: ["from_purchases"],
    inputs: {
      ...Object.fromEntries(COST_INPUT_FIELDS.map((f) => [f, positive(row[f])])),
      brand: row.brand ?? null,
      brand_key: brandKey(row.brand),
      excel_product: row.erp_product_id != null,
    },
    usd_rate: settings.rate,
    calc_enabled: settings.enabled,
    net: netCostPart(row, model),
  };
}

async function loadProduct(productId, db) {
  const { rows } = await db.query("SELECT * FROM products WHERE id = $1", [productId]);
  return rows[0] ?? null;
}

/** The Cost card of one product: the breakdown, the Excel-locked inputs and the newest history rows. null when there is no such product. */
export async function productCostBreakdown(productId, { db = pool, history = true } = {}) {
  const row = await loadProduct(productId, db);
  if (!row) return null;
  const [settings, model, switches, log, beside] = await Promise.all([
    getLandingSettings(db),
    getCostModel(),
    getExcelSwitches(db),
    history ? listProductCostLog(row.id, { db }) : Promise.resolve([]),
    // Excel's figure beside a landing cost from purchases, for 2 months from the first receipt (C-3; costHistory.js, one rule)
    excelBeside(row, { db }),
  ]);
  return {
    product_id: row.id,
    active: row.active,
    ...costBreakdownOf(row, settings, model),
    excel_beside_amd: beside.excel_beside_amd,
    excel_beside_until: beside.excel_beside_until,
    excel_locked: excelLockedFields("product", row, switches).filter((f) => COST_INPUT_FIELDS.includes(f)),
    history: log,
  };
}

/** Thrown for a typed value the product edit would refuse too (400). */
export class CostInputError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

/**
 * What the card would show after a save of `inputs` ({ field: number | null } for COST_INPUT_FIELDS), without saving anything: the live
 * preview while the figures are typed. A field the Excel sync is in charge of keeps its stored value (the save would refuse it).
 */
export async function previewProductCost(productId, inputs, { db = pool } = {}) {
  const row = await loadProduct(productId, db);
  if (!row) return null;
  const [settings, model, switches] = await Promise.all([getLandingSettings(db), getCostModel(), getExcelSwitches(db)]);
  const locked = excelLockedFields("product", row, switches);
  const next = { ...row };
  for (const field of COST_INPUT_FIELDS) {
    if (!inputs || !Object.hasOwn(inputs, field) || locked.includes(field)) continue;
    const raw = inputs[field];
    if (raw === null || raw === "") next[field] = null;
    else {
      const n = Number(raw);
      // the same limits as the product edit (routes/products.js PATCH)
      if (!(Number.isFinite(n) && n > 0 && n < 1e9)) throw new CostInputError(`${field} must be a positive number or empty`);
      next[field] = n;
    }
  }
  if (packFiguresChanged(row, next)) next.cost_inputs_checked_at = packWeightProblem(next) ? null : new Date(); // as the save does
  return { product_id: row.id, ...costBreakdownOf(next, settings, model, { preview: true }) };
}
