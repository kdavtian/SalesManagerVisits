// The price history of a product edit (product_price_history; types of migrations 043 / 103): ONE place decides what counts as a loggable
// price change, used by the product edit (PATCH /api/products/:id) and by an approved price proposal (priceProposals.js, plan step B6),
// so neither can skip the trail. Moved here from routes/products.js (docs/architecture-roadmap.md: no SQL piled into route files).
import { pool } from "../db/pool.js";

// The hand edit's types, as before: bronze is the standard/trade price (pricingService.getEffectiveProductPricing); Silver and Gold use
// the same 'silver' / 'gold' types the Excel sync uses (priceSyncLog.js).
export const PRICE_HISTORY_FIELD = { bronze_price_amd: "standard", retail_price_amd: "retail", silver_price_amd: "silver", gold_price_amd: "gold" };

// before / after = the product row before and after the write. `types` = { field: price_type } of the fields to compare.
export async function logPriceChanges(before, after, userId, note = null, db = pool, types = PRICE_HISTORY_FIELD) {
  const entries = [];
  for (const [field, priceType] of Object.entries(types)) {
    const oldValue = before[field] === null || before[field] === undefined ? null : Number(before[field]);
    const newValue = after[field] === null || after[field] === undefined ? null : Number(after[field]);
    // AMD prices are whole numbers on screen: the edit sheet sends a workbook price such as 6363.6364 back rounded (6364) on any
    // save, so a change that is only that rounding is not a hand price edit and would show as "6,364 -> 6,364" in the trail.
    const sameWhole = oldValue !== null && newValue !== null && Math.round(oldValue) === Math.round(newValue);
    if (oldValue !== newValue && !sameWhole) {
      entries.push([after.id, priceType, oldValue, newValue, userId, note]);
    }
  }
  for (const entry of entries) {
    await db.query(
      `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      entry
    );
  }
  return entries.length;
}

// ---- a product edit that carries prices (plan step B6 review) ---------------------------------------------------------------------------
// Since an approved price proposal can set Bronze apart from the base price (and the "from Excel" lock no longer guards such a product),
// a form must not write prices from an old picture of the product. A product PATCH that sends a price also sends the prices its form
// loaded, `prices_seen: { unit, bronze, silver, gold, retail }`; a stored price that differs from them (another edit, an approval, a sync
// came in between) refuses the save (409 "reopen"). An app older than 1.680.0 sends no prices_seen and is taken as before, except where
// its forms derive one price from the other: on a product whose prices are set in the app (prices_from_excel false) whose base and Bronze
// prices differ, the admin list's sheet sends Bronze = its single "standard" field, and the full card sends the base price = its Bronze
// field. That derived price is dropped (the other one, which the person sees and may have typed, is saved).
export const EDIT_PRICE_FIELDS = ["unit_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd", "retail_price_amd"];
const SEEN_FIELD = { unit: "unit_price_amd", bronze: "bronze_price_amd", silver: "silver_price_amd", gold: "gold_price_amd", retail: "retail_price_amd" };
const asNumber = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const sameExact = (a, b) => (asNumber(a) === null ? asNumber(b) === null : asNumber(b) !== null && Math.abs(asNumber(a) - asNumber(b)) < 0.005);
const sameWhole = (a, b) => (asNumber(a) === null ? asNumber(b) === null : asNumber(b) !== null && Math.round(asNumber(a)) === Math.round(asNumber(b)));

/** body = the PATCH body, before = the stored product. Returns { conflict: true } or { drop: [price fields not to save] }. */
export function guardPriceEdit(before, body) {
  const sent = (f) => body[f] !== undefined;
  if (!EDIT_PRICE_FIELDS.some(sent)) return { drop: [] };
  const seen = body.prices_seen;
  if (seen && typeof seen === "object" && !Array.isArray(seen)) {
    const stale = Object.entries(SEEN_FIELD).some(([key, field]) => key in seen && !sameExact(seen[key], before[field]));
    return stale ? { conflict: true } : { drop: [] };
  }
  // an older app: only a product set in the app whose base and Bronze differ
  if (before.prices_from_excel !== false || sameWhole(before.unit_price_amd, before.bronze_price_amd)) return { drop: [] };
  if (sent("unit_price_amd") && sent("bronze_price_amd") && sameWhole(body.unit_price_amd, body.bronze_price_amd)) {
    // the admin sheet: Bronze = the standard field; a Bronze that is not today's is the derived one
    if (!sameWhole(body.bronze_price_amd, before.bronze_price_amd)) return { drop: ["bronze_price_amd"] };
    // the full card: the base price = the untouched Bronze field
    if (!sameWhole(body.unit_price_amd, before.unit_price_amd)) return { drop: ["unit_price_amd"] };
  }
  // the full card sends only what changed: its untouched Bronze field shows up as a "changed" base price equal to today's Bronze
  if (sent("unit_price_amd") && !sent("bronze_price_amd") && sameWhole(body.unit_price_amd, before.bronze_price_amd)) return { drop: ["unit_price_amd"] };
  return { drop: [] };
}
