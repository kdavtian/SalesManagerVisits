// "Propose this price" (owner, 2026-12-19; docs/data-simplification-plan.md step B6): the rules of a price proposal that the phone and the
// server share, so the proposer's sheet and the approver's card say the same thing. Plain functions, no SQL, no DOM.
//  - The proposal holds the base (wholesale) price the proposer chose in the calculator (products.unit_price_amd), Bronze / Silver / Gold
//    (by default TODAY's ratio of each to the base price, rounded to whole AMD like every AMD price on screen) and the retail price only
//    when it was typed. A tier or the retail price left empty = left as it is.
//  - Every price is shown old -> new with its margin and markup on the landing cost and on the net cost. The net cost is the company cost
//    model's, per pack, at THAT price, no sales channel (the dearest case): the server computes it with orders/discountPolicy.js
//    netCostAtPrice, the phone with proposalNetCost below (the same costModel.js maths and the same "which cost" rule, costBasis; a test
//    checks they agree). A price below its net cost may be approved, but the approver has to say so (the server enforces it).
import { netCost, productLiters, marginOf, markupOf, INPUT_LIMITS } from "../costModel.js";

export const PROPOSAL_PRICE_FIELDS = Object.freeze(["unit_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd", "retail_price_amd"]);
export const PROPOSAL_TIER_FIELDS = Object.freeze(["bronze_price_amd", "silver_price_amd", "gold_price_amd"]);
export const PROPOSAL_NOTE_MAX = 500;

const positive = (v) => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : null;
};

/** AMD prices are whole numbers on screen (and in a proposal). */
export const roundAmd = (n) => Math.round(Number(n));

/**
 * Bronze / Silver / Gold for a new base price, at TODAY's ratio of each tier to the product's base price: { bronze_price_amd, ... }.
 * null for a tier the product has no price for today, or when there is no base price today to take a ratio from (nothing to scale).
 */
export function tierDefaults(product, base) {
  const unit = positive(product?.unit_price_amd);
  const next = positive(base);
  const out = {};
  for (const field of PROPOSAL_TIER_FIELDS) {
    const tier = positive(product?.[field]);
    out[field] = unit && next && tier ? roundAmd((next * tier) / unit) : null;
  }
  return out;
}

/**
 * The proposal as typed / sent: every price a whole AMD number > 0 within the calculator's price limit; unit_price_amd required, the
 * others may be empty (null = left as it is). Numbers or number texts ("12 500", "12500,0") are accepted.
 * Returns { prices: { field: number | null }, errors: { field: "required" | "number" | "range" } } (errors empty = fine).
 */
export function cleanProposalPrices(input = {}) {
  const prices = {};
  const errors = {};
  for (const field of PROPOSAL_PRICE_FIELDS) {
    const raw = input[field];
    const text = typeof raw === "string" ? raw.trim().replace(/[\s\u00a0]/g, "").replace(",", ".") : raw;
    if (text === null || text === undefined || text === "") {
      prices[field] = null;
      if (field === "unit_price_amd") errors[field] = "required";
      continue;
    }
    const n = typeof text === "number" ? text : /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(String(text)) ? Number(text) : NaN;
    if (!Number.isFinite(n)) {
      errors[field] = "number";
      prices[field] = null;
      continue;
    }
    const whole = roundAmd(n);
    if (!(whole > 0) || whole > INPUT_LIMITS.price.max) {
      errors[field] = "range";
      prices[field] = null;
      continue;
    }
    prices[field] = whole;
  }
  return { prices, errors };
}

/**
 * The net cost of one pack of `product` sold at `price`, by the company cost model `rates`, no sales channel: the phone's twin of the
 * server's discountPolicy.js netCostAtPrice (costBasis): a landing cost -> computed at the price (landing + commission + overhead +
 * taxes); no landing cost but Excel's net cost -> that flat number; neither -> null (unknown, never "below").
 * product: { landing_cost_amd, excel_net_cost_amd, size_l, unit }.
 */
export function proposalNetCost(product, price, rates) {
  const landing = positive(product?.landing_cost_amd);
  const flat = positive(product?.excel_net_cost_amd);
  const p = positive(price);
  if (!landing) return flat;
  if (!p) return flat ?? landing;
  return netCost({ landing, price: p, liters: productLiters(product) }, rates, { channel: null }).net;
}

/**
 * The comparison the proposer and the approver read. `product` = its prices today (+ landing_cost_amd); `proposed` = { field: price | null };
 * `netCostAt(price)` = the net cost at that price, or null when unknown.
 * Returns { rows: [{ field, old, new, changed, landing, landing_margin, landing_markup, net_cost, net_margin, net_markup, below_net_cost }],
 * any_below_net_cost (a CHANGED price below its net cost: the approver must confirm it), no_cost_data }. A row for the base price always; for a tier / retail when it has a price today or one is proposed.
 * Margins and markups are fractions (0.25 = 25 %); the net cost is rounded to whole AMD.
 */
export function analyseProposal(product, proposed, netCostAt) {
  const landing = positive(product?.landing_cost_amd);
  const rows = [];
  for (const field of PROPOSAL_PRICE_FIELDS) {
    const old = positive(product?.[field]);
    const asked = positive(proposed?.[field]);
    if (field !== "unit_price_amd" && old === null && asked === null) continue;
    const next = asked ?? old;
    const netRaw = next ? netCostAt(next) : null;
    const net = netRaw === null || netRaw === undefined || !Number.isFinite(Number(netRaw)) ? null : roundAmd(netRaw);
    rows.push({
      field,
      old,
      new: next,
      changed: asked !== null && (old === null || roundAmd(old) !== roundAmd(asked)),
      landing,
      landing_margin: next && landing ? marginOf(next, landing) : null,
      landing_markup: next && landing ? markupOf(next, landing) : null,
      net_cost: net,
      net_margin: next && net ? marginOf(next, net) : null,
      net_markup: next && net ? markupOf(next, net) : null,
      below_net_cost: Boolean(next && net !== null && roundAmd(next) < net),
    });
  }
  // only a price the proposal CHANGES needs the approver's "below net cost" tick; an unchanged one below it is still shown red
  return { rows, any_below_net_cost: rows.some((r) => r.below_net_cost && r.changed), no_cost_data: rows.every((r) => r.net_cost === null) };
}

/** Only the prices a proposal would really change (the rest of `proposed` is dropped): what is sent and what is approved. */
export function changedPrices(product, proposed) {
  const out = {};
  for (const field of PROPOSAL_PRICE_FIELDS) {
    const asked = positive(proposed?.[field]);
    const old = positive(product?.[field]);
    if (asked !== null && (field === "unit_price_amd" || old === null || roundAmd(old) !== roundAmd(asked))) out[field] = asked;
  }
  return out;
}

// ---- the product edit forms (plan step B6 review) ------------------------------------------------------------------------------------------
// What a form loaded, sent with any price it saves (`prices_seen`): the server refuses the save when the stored prices are no longer these
// (server/src/products/productPriceWriter.js guardPriceEdit). The stored values as they are (with the workbook's decimals), not rounded.
const storedPrice = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
export const pricesSeenOf = (p) => ({
  unit: storedPrice(p.unit_price_amd),
  bronze: storedPrice(p.bronze_price_amd),
  silver: storedPrice(p.silver_price_amd),
  gold: storedPrice(p.gold_price_amd),
  retail: storedPrice(p.retail_price_amd),
});
// a typed whole-AMD price against the stored one: the form shows the stored one rounded, so that rounding is no change
export const samePriceShown = (typed, stored) => (typed ?? null) === (storedPrice(stored) === null ? null : Math.round(storedPrice(stored)));
// changes + prices_seen when any price is among them
export function withPricesSeen(product, changes) {
  return PROPOSAL_PRICE_FIELDS.some((f) => changes[f] !== undefined) ? { ...changes, prices_seen: pricesSeenOf(product) } : changes;
}
