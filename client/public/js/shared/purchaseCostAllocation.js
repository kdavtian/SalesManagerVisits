// Real landed cost, step C1 (owner 2026-12-20; docs/data-simplification-plan.md Phase C): the extra costs of ONE purchase (freight,
// customs, excise, import VAT, broker ...) shared over its lines, and the landed cost per unit that follows. Pure rules, no database:
// ONE file for the server (server/src/products/purchaseCostAllocation.js re-exports it) and the phone app, like roles.js. Its only import
// is the one piece-weight rule (purchaseSuggestion.js pieceKg).
//
// HOW A COST IS SHARED
//   1. The typed amount becomes whole AMD: AMD as typed, any other currency x its rate, rounded to the dram.
//   2. Each line gets a basis by the cost's distribution: value = qty x USD price x the invoice's USD rate (the customs value of the line),
//      qty = pieces, liters = litres of the line, weight = kg of the line.
//   3. The AMD total is split in proportion to the basis, rounded DOWN to whole AMD, and the drams left over go one each to the lines with
//      the largest remainders (largest-remainder rounding): the shares always add up to the typed total, to the last dram.
//   4. A basis that is zero on every line (no weight known on any line, a free purchase, no litres) cannot share anything: the cost falls
//      back to value (and value to quantity), and the result says so (fallback) so the screen can show it.
//
// LANDED COST OF A LINE = supplier price x the invoice's USD rate + every share; per unit = that / qty. Import VAT is its own visible part;
// it is in the landed cost while the company setting landing_includes_import_vat is on (owner 2026-12-20: yes), and shown beside it when off.
import { pieceKg } from "./purchaseSuggestion.js";

// The kinds of extra cost (migration 258 CHECK) with their default distribution (owner 2026-12-20, plan decision 5).
export const PURCHASE_COST_KINDS = Object.freeze([
  "freight", "unloading", "local_transport", "storage", "customs_duty", "eco_fee", "excise", "import_vat", "broker", "bank_fee", "certificates", "other",
]);
export const DEFAULT_DISTRIBUTION = Object.freeze({
  freight: "weight", unloading: "weight", local_transport: "weight", storage: "weight",
  customs_duty: "value", eco_fee: "value", import_vat: "value",
  excise: "weight",
  broker: "value", bank_fee: "value", certificates: "value", other: "value",
});
export const DISTRIBUTIONS = Object.freeze(["weight", "value", "qty", "liters"]);
export const COST_CURRENCIES = Object.freeze(["AMD", "USD", "EUR"]);
export const COST_NOTE_MAX = 500;
const MAX_AMOUNT = 1e12; // AMD 1 trillion: far above any purchase, below what numeric(16, 2) holds
const MAX_RATE = 100000;

const finite = (v) => (v === null || v === undefined || v === "" ? Number.NaN : Number(v));
// The smallest values the columns keep (numeric(16, 2) amount, numeric(12, 4) rate): anything that rounds below them is refused, never
// saved as 0 (review 2026-12-20). The AMD total of one cost: at least 1 dram, at most 10 trillion.
export const MIN_COST_AMOUNT = 0.01;
export const MIN_COST_RATE = 0.0001;
export const MAX_COST_AMD = 1e13;

/**
 * A typed cost amount, as a person writes money (review 2026-12-20: "150,000" AMD was read as 150): a space, or a comma followed by
 * exactly three digits, separates thousands ("150,000" -> 150000, "1 500" -> 1500, "1,234,567" -> 1234567); any other comma is the decimal
 * mark ("15,24" -> 15.24); with both a comma and a dot the last one is the decimal mark ("1,500.50", "1.500,50"). A thousands group never
 * follows a leading 0 (review of 1.682.0: "0,250" kg is 0.25, never 250; "0 500" is not a number). null when empty, NaN for text that is
 * not a number (never a silent 0).
 */
const GROUPED = (sep) => new RegExp(`^-?[1-9]\\d{0,2}(${sep}\\d{3})+$`);
const BY_COMMA = GROUPED(",");
const BY_DOT = GROUPED("\\.");
const BY_SPACE = GROUPED(" ");
export function parseCostAmount(value) {
  if (typeof value === "number") return value;
  const raw = String(value ?? "").replace(/[\u00a0\u202f]/g, " ").trim();
  if (raw === "") return null;
  // spaces inside the number: only as thousands groups of the whole part ("1 500", "1 500,50"), never "0 500" or "15 24"
  if (/\s/.test(raw) && !BY_SPACE.test(raw.split(/[.,](?=\d*$)/)[0].replace(/\s+/g, " "))) return Number.NaN;
  const text = raw.replace(/\s/g, "");
  let clean = text;
  const comma = text.lastIndexOf(",");
  const dot = text.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    // the last mark is the decimal one; the whole part before it must be properly grouped by the other
    const whole = text.slice(0, Math.max(comma, dot));
    if (!(comma > dot ? BY_DOT : BY_COMMA).test(whole)) return Number.NaN;
    clean = comma > dot ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, "");
  } else if (comma >= 0) clean = BY_COMMA.test(text) ? text.replace(/,/g, "") : (text.match(/,/g) ?? []).length === 1 ? text.replace(",", ".") : "x";
  return /^-?\d*\.?\d+$|^-?\d+\.$/.test(clean) ? Number(clean) : Number.NaN;
}

/**
 * A typed piece count or weight in kg (the purchase form's packs and line weight, the pieces counted on arrival; 1.682.0): the same reading
 * as a typed cost, so "1,500" pieces is 1500, never 1.5; "12,5" kg is still 12.5. The USD price and the rate keep their own reading
 * (purchaseNumbers.js parseAmount: "15,24" there is a decimal).
 */
export const parseCount = parseCostAmount;

/**
 * A cost row as typed (the sheet and the API): { kind, amount, currency, rate, distribution, note }. Returns { cost } with the clean row, or
 * { error: <i18n key>, field }. `base`: the stored row of an edit that sends only some fields (the others keep its values).
 */
export function cleanPurchaseCost(input, { base = null } = {}) {
  const src = { ...(base ?? {}), ...(input ?? {}) };
  const kind = String(src.kind ?? "");
  if (!PURCHASE_COST_KINDS.includes(kind)) return { error: "pcost_err_kind", field: "kind" };
  const typedAmount = typeof src.amount === "string" ? parseCostAmount(src.amount) : finite(src.amount);
  // checked AFTER rounding to what the column keeps: 0.004 would be stored as 0 (review 2026-12-20)
  const amount = Math.round(typedAmount * 100) / 100;
  if (!Number.isFinite(amount) || amount < MIN_COST_AMOUNT || amount > MAX_AMOUNT) return { error: "pcost_err_amount", field: "amount" };
  const currency = String(src.currency ?? "AMD").toUpperCase();
  if (!COST_CURRENCIES.includes(currency)) return { error: "pcost_err_currency", field: "currency" };
  const typedRate = currency === "AMD" ? null : typeof src.rate === "string" ? parseCostAmount(src.rate) : finite(src.rate);
  const rate = typedRate === null ? null : Math.round(typedRate * 10000) / 10000;
  if (currency !== "AMD" && (!Number.isFinite(rate) || rate < MIN_COST_RATE || rate > MAX_RATE)) return { error: "pcost_err_rate", field: "rate" };
  // the AMD it makes: at least one dram, at most MAX_COST_AMD
  const amd = Math.round(amount * (rate ?? 1));
  if (amd < 1 || amd > MAX_COST_AMD) return { error: "pcost_err_amd", field: "amount" };
  const distribution = src.distribution === undefined || src.distribution === null || src.distribution === "" ? DEFAULT_DISTRIBUTION[kind] : String(src.distribution);
  if (!DISTRIBUTIONS.includes(distribution)) return { error: "pcost_err_distribution", field: "distribution" };
  const note = src.note === undefined || src.note === null ? null : String(src.note).trim().slice(0, COST_NOTE_MAX) || null;
  return { cost: { kind, amount, currency, rate, distribution, note } };
}

/** The typed amount of a cost in whole AMD (AMD as typed; USD / EUR x its rate). */
export function costAmd(cost) {
  const amount = Number(cost?.amount) || 0;
  const rate = cost?.currency && cost.currency !== "AMD" ? Number(cost.rate) || 0 : 1;
  return Math.round(amount * rate);
}

/**
 * The weight of a purchase line in kg: the line's own weight when typed (source "line"); else the product's Pack Netto kg / Items per Pack
 * x qty (source "product"); else litres x 0.9 x qty (source "estimate", shown as estimated); else null (source null: merchandise).
 * line: { qty, weight_kg, size_l }; product: { pack_netto_kg, items_per_pack, size_l, unit } or null.
 */
export function lineWeight(line, product = null) {
  const own = Number(line?.weight_kg);
  if (own > 0) return { kg: own, source: "line" };
  const qty = Number(line?.qty) || 0;
  const piece = pieceKg({ ...(product ?? {}), size_l: Number(line?.size_l) > 0 ? line.size_l : product?.size_l });
  if (!(piece.kg > 0) || !(qty > 0)) return { kg: null, source: null };
  return { kg: Math.round(piece.kg * qty * 1000) / 1000, source: piece.estimated ? "estimate" : "product" };
}

/**
 * Split a whole-AMD total over the bases by largest remainder: every share is a whole dram and they add up to `total` exactly. Ties in the
 * remainder go to the larger basis, then the earlier line. A zero total gives zeros. bases must not all be zero (the caller falls back).
 */
export function splitByLargestRemainder(total, bases) {
  const n = bases.length;
  const sum = bases.reduce((a, b) => a + b, 0);
  if (!n || !(sum > 0)) return bases.map(() => 0);
  const raw = bases.map((b) => (total * b) / sum);
  const shares = raw.map((r) => Math.floor(r));
  let left = total - shares.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r), b: bases[i] })).sort((a, b) => b.rem - a.rem || b.b - a.b || a.i - b.i);
  // left is 0..n-1 in exact arithmetic; the modulo keeps the sum exact even if floating noise ever made it n
  for (let k = 0; left > 0; k = (k + 1) % n, left -= 1) shares[order[k].i] += 1;
  return shares;
}

/**
 * The allocation of one purchase.
 *   lines:  [{ id, qty, cost_usd, weight_kg (total kg of the line or null), weight_source, liters (total litres of the line),
 *            no_excise (antifreeze: costModel.js isExciseFree) }]
 *   usdRate: the invoice's USD rate (AMD per USD); null when the purchase has no rate yet (an Ordered one): the value basis still works
 *            (the rate is the same for every line) but no AMD price can be shown.
 *   costs:  [{ id, kind, amount, currency, rate, distribution }]
 *   includeImportVat: the company setting landing_includes_import_vat.
 * Returns { lines: [{ id, qty, supplier_unit_amd, supplier_amd, shares: { [costId]: amd }, parts: { [kind]: amd }, extra_amd,
 *   landed_amd, landed_unit_amd, weight_kg, weight_source }], costs: [{ id, kind, amount_amd, distribution, used, fallback,
 *   partial_fallback (lines without weight that took a by-weight cost by value) }],
 *   totals: { supplier_amd, extra_amd, by_kind, landed_amd }, include_import_vat, weight_unknown_lines }.
 */
export function allocatePurchaseCosts({ lines = [], usdRate = null, costs = [], includeImportVat = true } = {}) {
  const rate = Number(usdRate) > 0 ? Number(usdRate) : null;
  const rows = lines.map((l) => {
    const qty = Number(l.qty) || 0;
    const usd = Number(l.cost_usd) || 0;
    const kg = Number(l.weight_kg) > 0 ? Number(l.weight_kg) : 0;
    return {
      id: l.id ?? null, qty, usd, noExcise: Boolean(l.no_excise),
      basis: { value: qty * usd * (rate ?? 1), qty, liters: Number(l.liters) > 0 ? Number(l.liters) : 0, weight: kg },
      weight_kg: kg > 0 ? kg : null, weight_source: kg > 0 ? l.weight_source ?? "line" : null,
    };
  });
  const outLines = rows.map((r) => ({
    id: r.id, qty: r.qty,
    supplier_unit_amd: rate ? Math.round(r.usd * rate * 100) / 100 : null,
    supplier_amd: rate ? Math.round(r.qty * r.usd * rate * 100) / 100 : null,
    shares: {}, parts: {}, extra_amd: 0, excluded_amd: 0, landed_amd: null, landed_unit_amd: null,
    weight_kg: r.weight_kg, weight_source: r.weight_source,
  }));
  const outCosts = [];
  const byKind = {};
  for (const c of costs) {
    const amd = costAmd(c);
    // excise is not paid on antifreeze: it is shared over the other lines (over all of them when the purchase has nothing else)
    const part = c.kind === "excise" && rows.some((r) => !r.noExcise) ? rows.filter((r) => !r.noExcise) : rows;
    let used = DISTRIBUTIONS.includes(c.distribution) ? c.distribution : DEFAULT_DISTRIBUTION[c.kind] ?? "value";
    let fallback = null;
    const total = (key) => part.reduce((a, r) => a + r.basis[key], 0);
    if (part.length && !(total(used) > 0)) {
      fallback = used;
      used = total("value") > 0 ? "value" : "qty";
    }
    // By weight while SOME lines have no weight (review 2026-12-20): those lines are not left out. The cost is first split between the
    // weighed and the unweighed lines by their value, then the weighed part by weight and the unweighed part by value; the drams are then
    // rounded once over the final shares (largest remainder), so the total stays exact. partial_fallback = how many lines took it by value.
    let partialFallback = 0;
    let bases = part.map((r) => r.basis[used]);
    const unweighed = part.filter((r) => !(r.basis.weight > 0));
    if (used === "weight" && unweighed.length && unweighed.length < part.length) {
      partialFallback = unweighed.length;
      const weighedRows = part.filter((r) => r.basis.weight > 0);
      // value of each group (quantity when a group has no value at all)
      const groupBasis = (list) => {
        const v = list.reduce((a, r) => a + r.basis.value, 0);
        return v > 0 ? { key: "value", sum: v } : { key: "qty", sum: list.reduce((a, r) => a + r.basis.qty, 0) };
      };
      const gw = groupBasis(weighedRows);
      const gu = groupBasis(unweighed);
      const sameKey = gw.key === gu.key;
      const weighedPart = sameKey ? (amd * gw.sum) / (gw.sum + gu.sum) : (amd * weighedRows.reduce((a, r) => a + r.basis.qty, 0)) / part.reduce((a, r) => a + r.basis.qty, 0);
      const weightSum = weighedRows.reduce((a, r) => a + r.basis.weight, 0);
      bases = part.map((r) => (r.basis.weight > 0 ? (weighedPart * r.basis.weight) / weightSum : ((amd - weighedPart) * r.basis[gu.key]) / gu.sum));
    }
    const split = part.length ? splitByLargestRemainder(amd, bases) : [];
    split.forEach((s, i) => {
      const line = outLines[rows.indexOf(part[i])];
      line.shares[c.id] = s;
      line.parts[c.kind] = (line.parts[c.kind] ?? 0) + s;
      if (c.kind === "import_vat" && !includeImportVat) line.excluded_amd += s;
      else line.extra_amd += s;
    });
    byKind[c.kind] = (byKind[c.kind] ?? 0) + amd;
    outCosts.push({ id: c.id, kind: c.kind, amount_amd: amd, distribution: c.distribution, used, fallback, partial_fallback: partialFallback });
  }
  for (const l of outLines) {
    if (l.supplier_amd === null) continue;
    l.landed_amd = Math.round((l.supplier_amd + l.extra_amd) * 100) / 100;
    l.landed_unit_amd = l.qty > 0 ? Math.round((l.landed_amd / l.qty) * 100) / 100 : null;
  }
  const supplierTotal = rate ? Math.round(outLines.reduce((a, l) => a + (l.supplier_amd ?? 0), 0) * 100) / 100 : null;
  const extraTotal = outLines.reduce((a, l) => a + l.extra_amd, 0);
  return {
    lines: outLines,
    costs: outCosts,
    totals: {
      supplier_amd: supplierTotal,
      extra_amd: extraTotal,
      excluded_amd: outLines.reduce((a, l) => a + l.excluded_amd, 0),
      by_kind: byKind,
      landed_amd: supplierTotal === null ? null : Math.round((supplierTotal + extraTotal) * 100) / 100,
    },
    include_import_vat: Boolean(includeImportVat),
    weight_unknown_lines: rows.filter((r) => !(r.basis.weight > 0)).length,
  };
}
