// The cost model of the Castrol workbook (Products sheet, 2.1.0) as pure functions, shared by the Products-page
// calculator (costCalculator.js) and the server (discountPolicy.js: discount approvals) so both always agree.
// Since plan step B1 (1.674.0) the RATES are one company setting kept by the server (costModelStore.js): the built-in values,
// the allowed range of each value (COST_MODEL_FIELDS) and how a stored model is read (normalizeCostModel) are defined here once.
// Version 2 (owner, 2026-10-17): per-brand freight (real) and legal transport, commissions by sales channel, the old
// "790 AMD per litre" replaced by cost items measured from the cash ledger, and an optional VAT-payer method.
//
// LANDING COST (what a pack costs once it is in our warehouse), per ITEM, USD -> AMD:
//   supplier price + legal transport + ecology + customs duty + excise + import VAT + real freight + clearance costs.
//   The LEGAL transport (invoice value declared to customs) is part of the customs value, so it feeds duty, ecology and VAT;
//   the REAL freight is what the carrier is actually paid and is not part of the customs value.
//
// NET COST (landing + what the sale itself costs us), per PACK at a given selling price:
//   method "workbook": landing (import VAT inside it) + commissions + overhead + 20 % "VAT tax" on the margin + 18 % profit
//     tax on the rest of the margin -- the workbook's way, kept as an option;
//   method "payer": KAD is a VAT payer, so import VAT is only advanced (it is credited against the VAT collected from
//     customers) -- net cost = landing + VAT to the state (price/6 - import VAT) + commissions + overhead + profit tax on the
//     real profit (revenue without VAT - landing without VAT - commissions - overhead). Prices are VAT-inclusive.
// Both are PER PACK (the workbook's 2.1.0 formula mixed a per-litre landing cost into a per-pack price, a bug).

// Channels that pay no commission at all (owner, 2026-10-17); every other channel pays the director's share, and channels
// run by a field sales manager ("SM ...") pay the rep's share as well: SM YVN 4 %, CVO/PCO/OEM 2 %, KF and CAS 0 %.
export const COMMISSION_FREE_CHANNELS = Object.freeze(["KF", "CAS"]);
// Since 2026-11-12 every direction carries its own commission kind (sales_channels.commission_kind, set in the admin panel): 'rep' = the
// director's and the sales manager's share, 'trade' = the director's only, 'none' = no commission. The server and the phone both load the
// directions into this map (uppercase code -> kind); a code missing from it keeps the rule above.
let CHANNEL_COMMISSION_KINDS = {};
export function setChannelCommissionKinds(map) {
  CHANNEL_COMMISSION_KINDS = { ...(map ?? {}) };
}
export const BRAND_KEYS = Object.freeze(["Castrol", "Royal", "Lotos", "Other"]);

// Overhead items measured from the cash ledger (Cashflow sheet), 12 months to 2026-09: 320.1 M AMD of sales (1,537 orders,
// 89,581 L). pct = % of the selling price, liter = AMD per litre, pack = AMD per pack. Fixed monthly costs are spread as a
// share of the PRICE (a 9,000 AMD litre of Castrol carries more than a 2,400 AMD litre of Lotos); vehicle running costs
// follow the litres. `labelKey` names a built-in item; custom items carry their own `label`.
export const DEFAULT_COST_ITEMS = Object.freeze([
  Object.freeze({ id: "payroll", labelKey: "cc_item_payroll", kind: "pct", value: 8.22, on: true }),
  Object.freeze({ id: "payroll_tax", labelKey: "cc_item_payroll_tax", kind: "pct", value: 1.43, on: true }),
  Object.freeze({ id: "office", labelKey: "cc_item_office", kind: "pct", value: 4.61, on: true }),
  Object.freeze({ id: "marketing", labelKey: "cc_item_marketing", kind: "pct", value: 2.46, on: true }),
  Object.freeze({ id: "ecology_fee", labelKey: "cc_item_ecology", kind: "pct", value: 0.54, on: true }),
  Object.freeze({ id: "finance", labelKey: "cc_item_finance", kind: "pct", value: 0.23, on: true }),
  Object.freeze({ id: "fuel", labelKey: "cc_item_fuel", kind: "liter", value: 34.26, on: true }),
  Object.freeze({ id: "maintenance", labelKey: "cc_item_maintenance", kind: "liter", value: 6.57, on: true }),
  Object.freeze({ id: "vehicle_dep", labelKey: "cc_item_vehicle", kind: "liter", value: 9.07, on: true }),
]);

export const COST_RATES_DEFAULT = Object.freeze({
  rate: 366, // USD -> AMD: the market rate in the cash ledger (owner, 2026-10-18; the workbook's Products!A1 still says 377.5)
  // legal transport = the freight value declared on the customs invoice, USD per kg (customs value, hence duty/VAT base)
  tLegalCastrol: 2007 / 9280, // a 2,007 USD truck of 9,280 kg
  tLegalRoyal: 0.35,
  tLegalLotos: 0.35, // Orlen comes from the same factory: same freight, same legal value
  tLegalOther: 0.35,
  // real freight actually paid to carriers, USD per kg (cash ledger, 2025-2026 shipments)
  tRealCastrol: 0.252, // Sole Trans (all 2026 shipments average 0.251)
  tRealRoyal: 0.4, // Luk Oil trucks
  tRealLotos: 0.325, // Orlen Oil truck (Mira Trans)
  tRealOther: 0.252,
  eco: 2, // % of customs value (cost + legal transport)
  customs: 5, // % of customs value
  excise: 682, // AMD per kg netto (550 x 1.24 indexation in 2026)
  vat: 20, // import VAT, and the VAT inside a selling price, %
  handling: 157000 / 377.5 / 25000, // clearance, USD per litre (Products!U1)
  otherUsd: 0, // other costs, USD per item
  commDirector: 2, // % of the selling price: sales director, every channel except KF and CAS
  commRep: 2, // % of the selling price: the sales manager of an "SM ..." channel, own channel only
  vatMode: "payer", // "workbook" | "payer" -- KAD is a VAT payer (owner, 2026-10-18)
  vatTax: 20, // workbook method: % of the margin
  ptax: 18, // profit tax, %
  vatShare: 0.16, // payer method with a landing cost taken from the Excel: import VAT is ~16 % of landing cost
});

// The market USD rate the cash ledger shows (366-370 AMD in 2026-06..09) -- the default rate since 1.359.0 (owner's decision);
// the workbook's Products!A1 still says 377.5, so the settings button stays for a phone that saved another rate.
export const RATE_MARKET_HINT = Object.freeze({ value: 366, asOf: "2026-09" });

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// Freight and legal values are kept per factory: Orlen = Lotos, anything that is not Castrol/Royal/Lotos/Orlen = Other.
export function brandKey(brand) {
  const b = String(brand ?? "").trim().toLowerCase();
  if (b === "castrol") return "Castrol";
  if (b === "royal") return "Royal";
  if (b === "lotos" || b === "orlen") return "Lotos";
  return "Other";
}

// Commission in % of the selling price for a sales channel. Without a channel (a product's own net cost) it is the dearest
// case: the director's share plus the rep's (SM YVN).
export function commissionPct(channel, rates = COST_RATES_DEFAULT) {
  const r = { ...COST_RATES_DEFAULT, ...rates };
  if (channel == null || String(channel).trim() === "") return num(r.commDirector) + num(r.commRep);
  const c = String(channel).trim().toUpperCase();
  const kind = CHANNEL_COMMISSION_KINDS[c];
  if (kind === "none") return 0;
  if (kind === "trade") return num(r.commDirector);
  if (kind === "rep") return num(r.commDirector) + num(r.commRep);
  if (COMMISSION_FREE_CHANNELS.includes(c)) return 0;
  return num(r.commDirector) + (/^SM(\s|$)/.test(c) ? num(r.commRep) : 0);
}

/**
 * No excise is paid on antifreeze and coolants (owner, 2026-12-28); on oils and fluids it is, by weight. Known by the product's group, or by
 * its name when the group says something else. EV fluids (Castrol ON) are not antifreeze.
 */
const EV_FAMILIES = ["ON", "EV FLUIDS"];
export const isExciseFree = (p) => {
  const family = String(p?.family ?? "").trim().toUpperCase();
  if (family === "ANTIFREEZE") return true;
  const name = String(p?.name ?? p?.product_name ?? "");
  return /antifreeze|coolant|radicool|antifriz|антифриз|անտիֆրիզ|հակասառ/i.test(name) && !EV_FAMILIES.includes(family) && !/\b(ON|EV)\b|e-thermal/i.test(name);
};

// pack: { brand, size (L per item), items (per pack), packKg, packCostUsd, noExcise (isExciseFree) }
export function landingCost(pack, rates = COST_RATES_DEFAULT) {
  const r = { ...COST_RATES_DEFAULT, ...rates };
  const key = brandKey(pack.brand);
  const items = num(pack.items);
  const netto = items > 0 ? num(pack.packKg) / items : 0;
  const cost = items > 0 ? num(pack.packCostUsd) / items : 0;
  const tLegal = netto * num(r[`tLegal${key}`]);
  const tReal = netto * num(r[`tReal${key}`]);
  const eco = ((cost + tLegal) * r.eco) / 100;
  const customs = ((cost + tLegal) * r.customs) / 100;
  const excise = r.rate && !pack.noExcise ? (netto * r.excise) / r.rate : 0;
  const vat = ((cost + tLegal + customs + excise) * r.vat) / 100;
  const handling = num(pack.size) * r.handling;
  const other = r.otherUsd;
  const usd = cost + tLegal + tReal + eco + customs + excise + vat + handling + other;
  return { netto, cost, tLegal, tReal, eco, customs, excise, vat, handling, other, usd, amd: usd * r.rate };
}

// The cost items that count (all on, or only the ones switched on).
function activeItems(rates, withFixed) {
  if (!withFixed) return [];
  const list = Array.isArray(rates.items) ? rates.items : DEFAULT_COST_ITEMS;
  return list.filter((i) => i && i.on !== false && num(i.value) !== 0);
}

// % of the price, AMD per litre, AMD per pack -> the three coefficients the formulas need
function itemTotals(items, liters) {
  let pctOfPrice = 0;
  let fixedAmd = 0;
  for (const i of items) {
    const v = num(i.value);
    if (i.kind === "pct") pctOfPrice += v / 100;
    else if (i.kind === "liter") fixedAmd += v * num(liters);
    else fixedAmd += v; // per pack
  }
  return { pctOfPrice, fixedAmd };
}

// landing = AMD per pack, price = AMD per pack (VAT inclusive), liters = litres in the pack.
// opts: withFixed=false leaves the overhead items out (variable cost only: commissions and taxes remain);
//       channel = sales channel for the commission (default: dearest case); vatIn = import VAT inside `landing`
//       (payer method; default landing x vatShare).
export function netCost({ landing, price, liters }, rates = COST_RATES_DEFAULT, { withFixed = true, channel = null, vatIn = null } = {}) {
  const r = { ...COST_RATES_DEFAULT, ...rates };
  const L = num(landing);
  const p = num(price);
  const c = commissionPct(channel, r) / 100;
  const items = activeItems(r, withFixed);
  const { pctOfPrice, fixedAmd } = itemTotals(items, liters);
  const commission = p * c;
  const itemAmounts = items.map((i) => ({
    id: i.id,
    label: i.label,
    labelKey: i.labelKey,
    kind: i.kind,
    value: num(i.value),
    amount: i.kind === "pct" ? (p * num(i.value)) / 100 : i.kind === "liter" ? num(i.value) * num(liters) : num(i.value),
  }));
  const overhead = p * pctOfPrice + fixedAmd;
  let vatTax;
  let ptax;
  let vatInAmd = 0;
  if (r.vatMode === "payer") {
    const k = 1 / (1 + num(r.vat) / 100);
    vatInAmd = Math.min(L, vatIn != null ? num(vatIn) : L * num(r.vatShare));
    const Lx = L - vatInAmd;
    const revenueEx = p * k;
    vatTax = p - revenueEx - vatInAmd; // VAT paid to the state after crediting the import VAT
    ptax = (Math.max(0, revenueEx - Lx - commission - overhead) * r.ptax) / 100;
  } else {
    const margin = Math.max(0, p - L); // no tax refund below landing cost
    vatTax = (margin * r.vatTax) / 100;
    ptax = ((margin - vatTax) * r.ptax) / 100;
  }
  const net = L + commission + overhead + vatTax + ptax;
  return {
    mode: r.vatMode === "payer" ? "payer" : "workbook",
    landing: L,
    price: p,
    commissionPct: c * 100,
    commission,
    items: itemAmounts,
    overhead,
    vatTax,
    vatIn: vatInAmd,
    ptax,
    net,
    profit: p - net,
    margin: p > 0 ? (p - L) / p : null,
    netMargin: p > 0 ? (p - net) / p : null,
  };
}

// The selling price at which the net margin ((price - net cost) / price) equals `targetPct` percent. The net cost is linear in
// the price on each side of its kink (landing cost / zero profit), so this is closed form. 0 % = break-even. null when no
// price can reach it. Same options as netCost.
export function priceForNetMargin({ landing, liters }, targetPct, rates = COST_RATES_DEFAULT, { withFixed = true, channel = null, vatIn = null } = {}) {
  const r = { ...COST_RATES_DEFAULT, ...rates };
  const L = num(landing);
  const g = num(targetPct) / 100;
  const items = activeItems(r, withFixed);
  const { pctOfPrice, fixedAmd: F } = itemTotals(items, liters);
  const co = commissionPct(channel, r) / 100 + pctOfPrice; // everything that is a share of the price
  const t = num(r.ptax) / 100;
  if (r.vatMode === "payer") {
    const k = 1 / (1 + num(r.vat) / 100);
    const Lx = L - Math.min(L, vatIn != null ? num(vatIn) : L * num(r.vatShare));
    // profit above zero: P(1 - g - A) = (Lx + F)(1 - t),  A = (1 - k) + co(1 - t) + t k
    const A = 1 - k + co * (1 - t) + t * k;
    if (1 - g - A > 0) {
      const p = ((Lx + F) * (1 - t)) / (1 - g - A);
      if (p * k - Lx - co * p - F >= -1e-9) return p;
    }
    // no profit tax to pay: P(1 - g - (1 - k) - co) = Lx + F
    const B = 1 - g - (1 - k) - co;
    if (B > 0) {
      const p = (Lx + F) / B;
      if (p * k - Lx - co * p - F <= 1e-9) return p;
    }
    return null;
  }
  const v = num(r.vatTax) / 100;
  const a = co + v + t * (1 - v);
  const b = L * (1 - v - t * (1 - v)) + F;
  const above = 1 - g - a;
  if (above > 0) {
    const p = b / above;
    if (p >= L) return p;
  }
  const below = 1 - g - co;
  if (below > 0) {
    const p = (L + F) / below;
    if (p <= L) return p;
  }
  return null;
}

// Litres: the one rule lives in shared/liters.js (litersOfUnit, productLiters, lineLiters), re-exported here for the old importers.
export { litersOfUnit, productLiters, lineLiters } from "./shared/liters.js";

// ---- margin and markup (plan step B4: one definition, honest names) ----------------------------------------------------------------------
// Margin % = (price - cost) / price: the share of the selling price that is left. Markup % = (price - cost) / cost: how much is put on top
// of the cost. Both are fractions here (0.25 = 25 %); null when the base is not a positive number. Every label names the cost it is
// measured against (landing cost or net cost).
export function marginOf(price, cost) {
  const p = Number(price);
  const c = Number(cost);
  return Number.isFinite(p) && Number.isFinite(c) && p > 0 ? (p - c) / p : null;
}
export function markupOf(price, cost) {
  const p = Number(price);
  const c = Number(cost);
  return Number.isFinite(p) && Number.isFinite(c) && c > 0 ? (p - c) / c : null;
}

// ---- input limits (plan step B4): the calculator, the product's Cost card and the server's product edit all check these -------------------
// min / max inclusive unless minOpen / maxOpen; int = a whole number. The USD rate and the other company rates take COST_MODEL_FIELDS
// (the server's validateCostModelPatch bounds), an overhead item 0..COST_ITEM_MAX of its unit.
export const INPUT_LIMITS = Object.freeze({
  price: Object.freeze({ min: 0, max: 100000000, minOpen: true }), // a selling price, AMD per item
  landing: Object.freeze({ min: 0, max: 100000000, minOpen: true }), // a landing cost typed in the calculator, AMD per item
  pack_cost_usd: Object.freeze({ min: 0, max: 1000000, minOpen: true }), // purchase price, USD per box
  items_per_pack: Object.freeze({ min: 1, max: 10000, int: true }), // pieces per box
  pack_netto_kg: Object.freeze({ min: 0, max: 10000, minOpen: true }), // box weight, kg
  size_l: Object.freeze({ min: 0, max: 1000, minOpen: true }), // litres in one piece (a 1,000 L IBC tank is the largest pack)
  target_pct: Object.freeze({ min: 0, max: 100, maxOpen: true }), // a target margin, % (100 % can never be reached)
});

/** A number as people type it: "1 234,5" / "1234.5" -> 1234.5; "" -> null; anything else -> NaN. */
export function parseDecimal(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw ?? "").trim().replace(/[\s\u00a0]/g, "");
  if (!s) return null;
  if (!/^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(s)) return NaN;
  return Number(s.replace(",", "."));
}

/**
 * One typed value against its limits: { value, error } where error is null, "number" (not a number), "range" (outside min..max) or
 * "whole" (must be a whole number). An empty field is { value: null, error: null } unless `required`.
 */
export function checkNumberInput(raw, limits, { required = false } = {}) {
  const value = parseDecimal(raw);
  if (value === null) return { value: null, error: required ? "number" : null };
  if (!Number.isFinite(value)) return { value: null, error: "number" };
  const { min = -Infinity, max = Infinity, minOpen = false, maxOpen = false, int = false } = limits ?? {};
  if (value < min || value > max || (minOpen && value === min) || (maxOpen && value === max)) return { value: null, error: "range" };
  if (int && !Number.isInteger(value)) return { value: null, error: "whole" };
  return { value, error: null };
}
/** The limits of a company cost-model number (COST_MODEL_FIELDS), or of an overhead item of a kind. */
export const costFieldLimits = (key) => (COST_MODEL_FIELDS[key] ? { min: COST_MODEL_FIELDS[key][0], max: COST_MODEL_FIELDS[key][1] } : null);
export const costItemLimits = (kind) => ({ min: 0, max: COST_ITEM_MAX[kind] ?? COST_ITEM_MAX.pack });

// ---- The company cost model (docs/data-simplification-plan.md step B1, owner 2026-12-17) ------------------------------------------------
// The rates above are ONE company setting, kept on the server (app_settings.cost_model, server/src/products/costModelStore.js) and read
// by every screen and every server check. COST_RATES_DEFAULT + DEFAULT_COST_ITEMS are only the built-in values a rate has until somebody
// changes it. A phone may try other numbers in the calculator ("what if"), but never saves them.

// The range each number may take: the server refuses anything outside (a typo such as 5000 instead of 5 % must not silently wreck every
// product's cost) and the calculator's fields carry the same limits.
export const COST_MODEL_FIELDS = Object.freeze({
  rate: [100, 1000], // USD -> AMD
  tRealCastrol: [0, 5], // freight actually paid, USD per kg
  tRealRoyal: [0, 5],
  tRealLotos: [0, 5], // Lotos and Orlen come from the same factory
  tRealOther: [0, 5],
  tLegalCastrol: [0, 5], // freight declared on the customs invoice, USD per kg (part of the customs value)
  tLegalRoyal: [0, 5],
  tLegalLotos: [0, 5],
  tLegalOther: [0, 5],
  customs: [0, 50], // customs duty, % of the customs value
  eco: [0, 50], // ecology fee, % of the customs value
  excise: [0, 10000], // AMD per kg netto
  vat: [0, 50], // import VAT and the VAT inside a selling price, %
  handling: [0, 5], // clearance, USD per litre
  otherUsd: [0, 100], // other costs, USD per item
  commDirector: [0, 50], // % of the selling price
  commRep: [0, 50],
  vatTax: [0, 100], // workbook method: % of the margin
  ptax: [0, 100], // profit tax, %
  vatShare: [0, 1], // share of the landing cost that is import VAT
});
// The rates that decide a product's landing cost, together with the USD rate (the others only enter the net cost).
export const LANDING_RATE_KEYS = Object.freeze([
  "tRealCastrol", "tRealRoyal", "tRealLotos", "tRealOther", "tLegalCastrol", "tLegalRoyal", "tLegalLotos", "tLegalOther",
  "customs", "eco", "excise", "vat", "handling", "otherUsd",
]);
export const VAT_MODES = Object.freeze(["payer", "workbook"]);
export const COST_ITEM_KINDS = Object.freeze(["pct", "liter", "pack"]);
// the largest value of an overhead item, by its unit: % of the price, AMD per litre, AMD per pack
export const COST_ITEM_MAX = Object.freeze({ pct: 100, liter: 100000, pack: 10000000 });
export const COST_ITEMS_MAX_COUNT = 40;
export const COST_ITEM_LABEL_MAX = 60;

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const sameNumber = (a, b) => round6(Number(a)) === round6(Number(b));

/** The built-in model: every rate and the nine measured overhead items (a fresh copy each time). */
export function defaultCostModel() {
  return { ...COST_RATES_DEFAULT, items: DEFAULT_COST_ITEMS.map((i) => ({ ...i })) };
}

// The overhead items of a stored / typed list as the model keeps them: the built-in ones always, in their own order (value and on/off
// taken from the list), then the company's own items. Anything malformed is left out.
function normalItems(list) {
  if (!Array.isArray(list)) return DEFAULT_COST_ITEMS.map((i) => ({ ...i }));
  const byId = new Map(list.filter((i) => i && typeof i === "object" && i.id != null).map((i) => [String(i.id), i]));
  const out = DEFAULT_COST_ITEMS.map((d) => {
    const s = byId.get(d.id);
    return s ? { ...d, value: Number.isFinite(Number(s.value)) ? Number(s.value) : d.value, on: s.on !== false } : { ...d };
  });
  const builtIn = new Set(DEFAULT_COST_ITEMS.map((d) => d.id));
  for (const s of list) {
    if (!s || typeof s !== "object" || s.id == null || builtIn.has(String(s.id))) continue;
    if (!s.label || !COST_ITEM_KINDS.includes(s.kind)) continue;
    out.push({ id: String(s.id), label: String(s.label).slice(0, COST_ITEM_LABEL_MAX), kind: s.kind, value: num(s.value), on: s.on !== false, custom: true });
  }
  return out;
}

/** Stored values (only what differs from the built-in ones, or a whole model) -> the complete model every formula takes. */
export function normalizeCostModel(stored) {
  const base = defaultCostModel();
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return base;
  for (const key of Object.keys(COST_MODEL_FIELDS)) {
    const v = stored[key];
    if (v !== null && v !== undefined && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v))) base[key] = Number(v);
  }
  if (VAT_MODES.includes(stored.vatMode)) base.vatMode = stored.vatMode;
  if (Array.isArray(stored.items)) base.items = normalItems(stored.items);
  return base;
}

const itemOf = (i) => (i ? { id: i.id, ...(i.custom ? { label: i.label, custom: true } : { labelKey: i.labelKey }), kind: i.kind, value: i.value, on: i.on !== false } : null);
const sameItem = (a, b) => a.kind === b.kind && sameNumber(a.value, b.value) && (a.on !== false) === (b.on !== false) && (a.label ?? "") === (b.label ?? "");

/**
 * What differs between two complete models: [{ key, old, new }]. A rate is keyed by its name, the method by "vatMode", an overhead item by
 * "items.<id>" (old or new is null for an item added or removed). The history, the "trial values" bar and the save confirmation all read it.
 */
export function costModelChanges(before, after) {
  const a = normalizeCostModel(before);
  const b = normalizeCostModel(after);
  const out = [];
  for (const key of Object.keys(COST_MODEL_FIELDS)) if (!sameNumber(a[key], b[key])) out.push({ key, old: a[key], new: b[key] });
  if (a.vatMode !== b.vatMode) out.push({ key: "vatMode", old: a.vatMode, new: b.vatMode });
  const aItems = new Map(a.items.map((i) => [i.id, i]));
  const bItems = new Map(b.items.map((i) => [i.id, i]));
  for (const id of new Set([...aItems.keys(), ...bItems.keys()])) {
    const x = aItems.get(id);
    const y = bItems.get(id);
    if (x && y && sameItem(x, y)) continue;
    out.push({ key: `items.${id}`, old: itemOf(x), new: itemOf(y) });
  }
  return out;
}

/** The part of `trial` that differs from `company`, as the patch PUT /api/settings/cost-model takes (the whole item list when an item changed). */
export function costModelPatch(company, trial) {
  const patch = {};
  let items = false;
  for (const c of costModelChanges(company, trial)) {
    if (c.key.startsWith("items.")) items = true;
    else patch[c.key] = c.new;
  }
  if (items) patch.items = normalizeCostModel(trial).items.map((i) => ({ id: i.id, ...(i.custom ? { label: i.label } : {}), kind: i.kind, value: i.value, on: i.on !== false }));
  return patch;
}

// ----- trial ("what if") values: the SET OF VALUES a person changed, never a snapshot of the whole model ------------------------------
// trial = { key: value } with the keys of costModelChanges: a rate's name, "vatMode", or "items.<id>" (the item, or null = removed).
// The rates a screen computes with are always the CURRENT company values + these keys, so when the company values are read again
// (somebody else saved, or the first answer arrives after a number was typed) only the person's own changes are carried over, and a
// save sends only them: it can never put back a value somebody else changed or reset the company to the built-in values.

/** The company values with the trial keys applied: the complete model the formulas take. */
export function applyTrial(company, trial) {
  const model = normalizeCostModel(company);
  if (!trial) return model;
  let items = model.items;
  for (const key of Object.keys(trial)) {
    const value = trial[key];
    if (key === "vatMode") {
      if (VAT_MODES.includes(value)) model.vatMode = value;
    } else if (key.startsWith("items.")) {
      const id = key.slice(6);
      const rest = items.filter((i) => i.id !== id);
      if (value === null) items = rest;
      else if (rest.length === items.length) items = [...items, { ...value, id }];
      else items = items.map((i) => (i.id === id ? { ...i, ...value, id } : i));
    } else if (Object.hasOwn(COST_MODEL_FIELDS, key) && Number.isFinite(Number(value))) model[key] = Number(value);
  }
  model.items = normalItems(items);
  return model;
}

/** The trial after the person edited the rates on screen (`edited` = the complete model as it now shows): what they just changed is added, and a key that equals the company value again is dropped. */
export function trialAfterEdit(company, trial, edited) {
  const next = { ...(trial ?? {}) };
  for (const c of costModelChanges(applyTrial(company, trial), edited)) next[c.key] = c.new;
  return pruneTrial(company, next);
}

/** The trial without the keys that no longer differ from the company values (after the company values were read again). */
export function pruneTrial(company, trial) {
  const differs = new Set(costModelChanges(company, applyTrial(company, trial)).map((c) => c.key));
  return Object.fromEntries(Object.entries(trial ?? {}).filter(([key]) => differs.has(key)));
}
