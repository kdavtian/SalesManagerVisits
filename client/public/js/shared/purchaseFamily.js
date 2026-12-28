// A product with all its sizes as ONE thing to decide on (owner, 2026-12-10: "card should merge sizes and include all: 1l, 4l, ..208l,
// so that management can analyze product by product"). The rules of the product-by-product purchase cards, with no screen in them
// (views/purchases/productCards.js draws; server/test/purchaseFamily.test.js checks):
//   - a FAMILY = the lines of one supplier card with the same brand and the same name once the size is taken out
//     ("Edge 5W-30 1L", "Edge 5W-30 4L", "Edge 5W-30 208L" -> "Edge 5W-30"), the sizes smallest first; with "All suppliers together"
//     the same, across the supplier cards (a drum bought from another supplier joins its bottles);
//   - litres are what makes sizes comparable: every family number is given in pieces AND litres;
//   - the landing cost of an order = what it costs on our shelf (supplier price + freight, customs, ecology, excise, import VAT, clearance):
//     the same model as the Products calculator and the catalogue's Landing Cost (costModel.js landingCost), at the price typed here.
import { landingCost, COST_RATES_DEFAULT, isExciseFree } from "../costModel.js";

/** The size is on its chip: it is taken out of the name ("Edge 0W-30 1L" + unit "1L" -> "Edge 0W-30"). */
export function nameWithoutSize(name, unit) {
  const m = String(unit ?? "").replace(",", ".").match(/(\d+(?:\.\d+)?)\s*l/i);
  if (!m) return name;
  const n = m[1].replace(".", "[.,]");
  const cut = String(name).replace(new RegExp(`(^|\\s)${n}\\s*(l|լ|ltr|litre|liter)(?=\\s|$)`, "i"), " ").replace(/\s+/g, " ").trim();
  return cut || name;
}

const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
// `across`: one family for the product whatever supplier each size is bought from ("All suppliers together", owner 2026-12-11);
// otherwise a supplier's sizes only (each supplier card has its own families)
export const familyKey = (l, { across = false } = {}) => `${across ? "*" : norm(l.group ?? l.supplier)}|${norm(l.brand)}|${norm(nameWithoutSize(l.name, l.unit))}`;

/** Lines -> families in the order the lines came (a family sits where its first line is), each family's sizes smallest first. */
export function groupFamilies(list, opts = {}) {
  const byKey = new Map();
  for (const l of list) {
    const key = familyKey(l, opts);
    if (!byKey.has(key)) byKey.set(key, { key, brand: l.brand ?? "", name: nameWithoutSize(l.name, l.unit), lines: [] });
    byKey.get(key).lines.push(l);
  }
  const out = [...byKey.values()];
  for (const f of out) f.lines.sort((a, b) => (a.liters_per_piece ?? Infinity) - (b.liters_per_piece ?? Infinity) || String(a.name).localeCompare(String(b.name)));
  return out;
}

/**
 * The landing cost of ONE piece in AMD at a supplier price in USD, or null when it cannot be known (no price).
 * `landing` = { rate, rates } as GET /purchases/suggestions sends it. A weight estimated from the litres makes the result an estimate; so
 * does no weight at all (a filter, merch: owner 2026-12-18, such items need no litres) -- freight and excise by weight are then 0, as
 * the server's estimatedLandingAmd (products/landingCalc.js).
 */
export function pieceLandingAmd(l, costUsd, landing) {
  const cost = Number(costUsd);
  const rate = Number(landing?.rate);
  if (!(cost > 0) || !(rate > 0)) return null;
  const kg = Number(l.kg_per_piece);
  const liters = Number(l.liters_per_piece);
  const { amd } = landingCost(
    { brand: l.brand, size: liters > 0 ? liters : 0, items: 1, packKg: kg > 0 ? kg : 0, packCostUsd: cost, noExcise: isExciseFree(l) },
    { ...COST_RATES_DEFAULT, ...(landing?.rates ?? {}), rate }
  );
  return Number.isFinite(amd) && amd > 0 ? amd : null;
}

/** Average sales of a line a day -> per "day" | "month" (30.4 days) | "year" (365 days). */
export const PER_DAYS = Object.freeze({ day: 1, month: 365 / 12, year: 365 });
export const salesPer = (daily, per) => (Number(daily) || 0) * (PER_DAYS[per] ?? PER_DAYS.month);

const litersOf = (l, pieces) => (Number(l.liters_per_piece) > 0 ? Number(l.liters_per_piece) * (Number(pieces) || 0) : 0);

/** One size's numbers for its row of the card. */
export function lineFigures(l, landing) {
  const price = l.cost_usd != null ? Number(l.cost_usd) : null;
  const piece = pieceLandingAmd(l, price, landing);
  return {
    stockLiters: litersOf(l, l.stock_now),
    orderLiters: litersOf(l, l.order),
    usd: price != null ? price * l.order : null,
    pieceLandingAmd: piece,
    landingAmd: piece != null ? piece * l.order : null,
    landingEstimated: Boolean(l.kg_estimated) || (piece != null && !(Number(l.kg_per_piece) > 0)),
  };
}

/**
 * The family's numbers. Pieces of different sizes are added only where that says something (stock, bought, sold, ordered); days left are
 * counted in LITRES (litres on the shelf / litres sold a day), so a drum and a bottle weigh what they hold.
 * months = the family's sales of each closed month, pieces and litres.
 */
export function familyFigures(family, landing) {
  const sum = { stockPcs: 0, stockLiters: 0, comingPcs: 0, comingLiters: 0, dailyPcs: 0, dailyLiters: 0, soldPcs: 0, soldLiters: 0, boughtPcs: 0, boughtLiters: 0,
    orderPcs: 0, orderLiters: 0, afterPcs: 0, afterLiters: 0, usd: 0, landingAmd: 0, unpriced: 0, noLanding: 0, landingEstimated: false, sizes: family.lines.length };
  const count = Math.max(0, ...family.lines.map((l) => (l.months_qty ?? []).length));
  const months = Array.from({ length: count }, () => ({ pcs: 0, liters: 0 }));
  for (const l of family.lines) {
    const daily = Number(l.daily_raw ?? l.daily_demand) || 0;
    sum.stockPcs += Number(l.stock_now) || 0;
    sum.stockLiters += litersOf(l, l.stock_now);
    sum.comingPcs += Number(l.coming) || 0;
    sum.comingLiters += litersOf(l, l.coming);
    sum.dailyPcs += daily;
    sum.dailyLiters += litersOf(l, daily);
    sum.soldPcs += Number(l.sold_12m) || 0;
    sum.soldLiters += litersOf(l, l.sold_12m);
    sum.boughtPcs += Number(l.bought_12m) || 0;
    sum.boughtLiters += litersOf(l, l.bought_12m);
    sum.orderPcs += Number(l.order) || 0;
    sum.orderLiters += litersOf(l, l.order);
    // what is on the shelf the day the order comes: for a size not ordered, what is left of it by then
    const after = l.order > 0 ? Number(l.after_receiving) || 0 : Number(l.stock_at_arrival) || 0;
    sum.afterPcs += after;
    sum.afterLiters += litersOf(l, after);
    (l.months_qty ?? []).forEach((q, i) => {
      months[i].pcs += Number(q) || 0;
      months[i].liters += litersOf(l, q);
    });
    if (!(l.order > 0)) continue;
    const f = lineFigures(l, landing);
    if (f.usd == null) sum.unpriced += 1;
    else sum.usd += f.usd;
    if (f.landingAmd == null) sum.noLanding += 1;
    else {
      sum.landingAmd += f.landingAmd;
      if (f.landingEstimated) sum.landingEstimated = true;
    }
  }
  const days = (liters, pcs) => (sum.dailyLiters > 0 ? liters / sum.dailyLiters : sum.dailyPcs > 0 ? pcs / sum.dailyPcs : null);
  return {
    ...sum,
    months,
    daysNow: days(sum.stockLiters, sum.stockPcs),
    daysAfter: days(sum.afterLiters, sum.afterPcs),
    // the average of the closed months shown, to read beside the model's rate (a gap between the two = a trend or a stock-out)
    monthsAvgLiters: months.length ? months.reduce((a, m) => a + m.liters, 0) / months.length : 0,
    urgent: family.lines.some((l) => l.runs_out_before_arrival || (l.stock_now <= 0 && l.daily_demand > 0)),
  };
}
