// Discount rules (owner, 2026-10-10; changed 2026-11-05):
//  - EVERY discount a person types on an order needs approval, however small (owner, 2026-11-05: "any discount should be approved by
//    the sales director, reps cannot give discount"): the order waits as 'pending' until the sales director, the CEO or an admin approves it;
//  - the standing discount of the KAD OS app (a perk the owner configures, not a person's decision) keeps the old rule: up to
//    AUTO_APPROVE_PCT (3 %) is automatic, as long as no line drops below net cost (callers pass autoPct);
//  - the sales director, the CEO and admin approve ANYTHING on an order: a discount, a price change, a line below net cost, a line below
//    LANDING cost (owner, 2026-11-05; before that landing needed the CEO or an admin). The operations director approves only while every
//    line stays at or above net cost;
//  - a line below LANDING cost always needs a person's approval, with or without a discount (price floor, 2026-10-15).
// NET COST BASIS of a product (plan step B2, 2026-12-18; C5, 2026-12-21; costBasis below is the ONE rule, every check and screen asks it):
//  - "model": the product has a landing cost -> the net cost is COMPUTED at the line's real selling price, per pack, by costModel.js:
//    landing + commissions (by the customer's sales channel: SM 4 %, CVO/PCO/OEM 2 %, KF/CAS 0 %) + overhead (17.5 % of the price +
//    vehicle running costs per litre, measured from the cash ledger) + VAT + profit tax. Litres are NOT needed (owner, 2026-12-18: a
//    filter, merch and other items without litres need no litres field): with 0 litres the per-litre overhead items add nothing, and
//    commissions, the %-of-price overhead and the taxes all count. Litres = products.size_l, else the unit text (costModel.js productLiters).
//  - "none": no landing cost. The cost is truly unknown: the line cannot be checked and is left out of the margin, and the checks SAY
//    so (unknownCostProductIds) instead of treating it as fine.
// Before B2 a product was checked only when Excel's net cost was filled in, although the number itself came from the landing cost: a
// new product, one missing from the workbook's cost sheet or one whose Excel switch is off was silently never "below net cost".
// The "excel" basis was REMOVED by plan step C5 (owner, 2026-12-21: "no need it"; 1.686.0). Until then a product with no landing cost
// but an Excel Net Cost (products.net_cost_amd) used that flat number. The workbook computes it at the Silver price and mixes a per-LITER
// landing cost into a per-PACK price (Products!AA/AB, workbook 2.1.0), which overstates it by ~18 % for packs over 1 L, and a flat
// number cannot follow the price sold, the channel or the company cost model. Net cost is now never stored, always computed: nothing in
// the app reads products.net_cost_amd any more (the Excel sync still writes it until Phase E2 drops the column). An API field named
// net_cost_amd (product lists, warehouse, website sync, pivot) carries the COMPUTED number (shownNetCost), null when unknown.
// The rates (commissions, overhead items, taxes, VAT method) are the COMPANY cost model (products/costModelStore.js getCostModel, plan
// step B1): every caller reads it once and passes it in. The functions refuse to run without it, so no check can fall back to the code's
// built-in values by accident.
import { netCost, productLiters } from "../../../client/public/js/costModel.js";
import { approves, canConfirmOrders } from "../shared/roles.js";
import { rulesOf } from "../shared/salesChannelRules.js";
import { getCostModel } from "../products/costModelStore.js";

export const AUTO_APPROVE_PCT = 3;

// Effective discount in percent of the subtotal (flat AMD discounts are converted).
export function effectiveDiscountPct(subtotal, discountPct, discountAmd) {
  if (Number(discountAmd) > 0) return subtotal > 0 ? (Number(discountAmd) / subtotal) * 100 : 0;
  return Number(discountPct) || 0;
}

// Where a product's net cost comes from: "model" | "none" (the rule is written out at the top of this file).
// product: { landing_cost_amd } (+ size_l / unit for the litres of the computed number). A stored Excel net cost plays no part (C5).
export function costBasis({ landing_cost_amd } = {}) {
  return Number(landing_cost_amd) > 0 ? "model" : "none";
}
/** true when the product's net cost can be worked out at all (costBasis is not "none"). */
export const hasNetCost = (product) => costBasis(product) !== "none";

// The net cost of one pack sold at `price`; 0 when the cost is unknown (ask hasNetCost first). The model itself (rates, formula)
// lives in client/public/js/costModel.js, shared with the Products-page calculator. `rates` = the company cost model (await getCostModel()).
export function netCostAtPrice(product, price, channel, rates) {
  if (!rates || typeof rates !== "object") throw new Error("netCostAtPrice needs the company cost model (getCostModel)");
  const landing = Number(product.landing_cost_amd) || 0;
  const p = Number(price) || 0;
  if (costBasis(product) !== "model") return 0; // "none": unknown
  // given away (price 0): no price to take commissions or taxes from: what the pack cost us
  if (!(p > 0)) return landing;
  return netCost({ landing, price: p, liters: productLiters(product) }, rates, { channel: channel ?? null }).net;
}

// The net cost SHOWN on the Products page, warehouse and price-list PDF: per pack at the product's default wholesale
// price (silver, else bronze, else the unit price). Also the number the public website gets (erp/platformSync.js) and the pivot report's
// "Net cost" (reports/pivot/sources.js).
export function displayNetCost(row, rates) {
  const basis = Number(row.silver_price_amd) || Number(row.bronze_price_amd) || Number(row.unit_price_amd) || 0;
  return netCostAtPrice(row, basis, null, rates);
}
/** The same number rounded to whole AMD, or null when the product's cost is unknown (nothing to show). */
export function shownNetCost(row, rates) {
  return hasNetCost(row) ? Math.round(displayNetCost(row, rates)) : null;
}

// lines: [{ product_id, unit_price_amd, quantity }], total = subtotal after discount.
// Returns { netCostTotal, revenue, costedRevenue, marginPct, belowCost, belowLanding, belowLandingProductIds, unknownCostProductIds,
// unknownCostLineIndexes }.
// A line whose product has no cost at all (costBasis "none"), or whose product row is gone, cannot be checked: its product id is in
// unknownCostProductIds (when it has one) and its position in `lines` in unknownCostLineIndexes, and the margin is that of the OTHER
// lines (their revenue against their net cost), so an uncosted line does not pass as pure profit.
// customerId (optional): the customer's own sales channel decides the commission in the floor (SM 4 %, CVO/PCO/OEM 2 %,
// KF/CAS 0 %; owner, 2026-10-18). Without it (or without a channel) the dearest 4 % is used, as before.
export async function orderCostCheck(db, lines, subtotal, total, { customerId = null } = {}) {
  rulesOf(""); // keeps the directions' commission kinds (costModel) fresh -- read in the background, at most once a minute
  const rates = await getCostModel(db);
  let channel = null;
  if (Number.isInteger(Number(customerId)) && customerId != null) {
    const { rows: c } = await db.query("SELECT sales_channel FROM customers WHERE id = $1", [Number(customerId)]);
    channel = c[0]?.sales_channel || null;
  }
  const ids = [...new Set(lines.map((l) => Number(l.product_id)).filter(Number.isInteger))];
  const { rows } = ids.length ? await db.query("SELECT id, landing_cost_amd, unit, size_l FROM products WHERE id = ANY($1)", [ids]) : { rows: [] };
  const products = new Map(rows.map((r) => [r.id, r]));
  const factor = subtotal > 0 ? Number(total) / subtotal : 1;
  let netCostTotal = 0;
  let belowCost = false;
  // Price floor (owner, 2026-10-15): a line selling BELOW LANDING COST (what the goods really cost us) needs the CEO or
  // an admin, with or without a discount -- a tier price, a special price or a discount can all cause it. Landing, not
  // net cost: net cost carries allocated overhead and would flag ordinary drum sales.
  let belowLanding = false;
  const belowLandingProductIds = [];
  const unknownCost = new Set();
  const unknownCostLineIndexes = [];
  let costedRevenue = 0;
  for (const [index, l] of lines.entries()) {
    const product = products.get(Number(l.product_id));
    if (!product) {
      // the product row is gone (deleted, or a line without a product): nothing to check it with -- reported, not counted as pure profit
      if (l.product_id != null && Number.isInteger(Number(l.product_id))) unknownCost.add(Number(l.product_id));
      unknownCostLineIndexes.push(index);
      continue;
    }
    const price = Number(l.unit_price_amd) * factor;
    const landing = Number(product.landing_cost_amd) || 0;
    if (price > 0 && landing > 0 && price < landing - 0.5) {
      belowLanding = true;
      belowLandingProductIds.push(Number(l.product_id));
    }
    if (!hasNetCost(product)) {
      unknownCost.add(Number(l.product_id));
      unknownCostLineIndexes.push(index);
      continue;
    }
    const c = netCostAtPrice(product, price, channel, rates);
    netCostTotal += c * Number(l.quantity);
    costedRevenue += price * Number(l.quantity);
    if (price < c - 0.5) belowCost = true;
  }
  const revenue = Number(total);
  // every line costed: the order's own total (exactly as before B2); otherwise the revenue of the costed lines only
  const marginRevenue = unknownCostLineIndexes.length ? costedRevenue : revenue;
  const marginPct = netCostTotal > 0 && marginRevenue > 0 ? ((marginRevenue - netCostTotal) / marginRevenue) * 100 : null;
  return { netCostTotal, revenue, costedRevenue, marginPct, belowCost, belowLanding, belowLandingProductIds, unknownCostProductIds: [...unknownCost], unknownCostLineIndexes };
}

// 'not_required' | 'approved' (automatic) | 'pending'
// autoPct: the part of a discount that needs no approval. 0 for a discount a person typed (every one is approved by a director);
// AUTO_APPROVE_PCT only for the KAD OS app's standing discount.
export function decideDiscountApproval({ discountPct, discountAmd, subtotal, belowCost, belowLanding = false, autoPct = 0 }) {
  if (belowLanding) return "pending"; // below landing cost: never automatic, even without a discount
  if (!(Number(discountPct) > 0) && !(Number(discountAmd) > 0)) return "not_required";
  const pct = effectiveDiscountPct(subtotal, discountPct, discountAmd);
  return pct <= autoPct && !belowCost ? "approved" : "pending";
}

// The person making the change may approve it themselves (owner, 2026-11-19: "When management or sales director wants to change
// something, no need to request approval if he can approve as well"): their own discount / price is approved at once, in their name.
export function decidesOwnDiscount(role, check = {}) {
  return canConfirmOrders(role) && canApproveDiscountRole(role, Boolean(check.belowCost), Boolean(check.belowLanding));
}

// Who may approve is the table APPROVALS in shared/roles.js (orderPricingAny / orderPricingAboveNetCost).
export function canApproveDiscountRole(role, belowCost, belowLanding = false) {
  if (approves("orderPricingAny", role)) return true;
  if (belowLanding) return false;
  return approves("orderPricingAboveNetCost", role) && !belowCost;
}
