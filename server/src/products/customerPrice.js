// What a customer pays for one product on an order (plan 1.1, owner 2026-11-29). One place for the rule, used by rep orders
// (orders/routes/orders.js buildOrderLines) and the KAD OS app (orders/routes/partner.js catalog and preview, the same order route):
//   regular = the Gold customer's special price, else the tier list price (tierPricing.js);
//   a "special period" promo running on the order's date is charged instead when it is LOWER than regular (productPricing.js applyPromo).
// The below-cost checks (orders/discountPolicy.js) run on the resulting price as before.
import { pool } from "../db/pool.js";
import { tierListPrice } from "./tierPricing.js";
import { applyPromo } from "../../../client/public/js/productPricing.js";
import { yerevanToday } from "../utils/yerevanDate.js";

/** The Yerevan calendar day an order is priced at: today for a new order, the day it was created for an edit. */
export function pricingDay(at = new Date()) {
  return yerevanToday(at instanceof Date ? at : new Date(at));
}

/**
 * The prices of `products` (full product rows) for one customer on one day: Map product id -> { price, regular, promoId }.
 * promoId is the product_promos row charged (null when the regular price applies).
 */
export async function customerPrices(products, { customerId = null, tier, day = pricingDay(), db = pool } = {}) {
  const ids = products.map((p) => p.id);
  const special = new Map();
  if (tier === "gold" && customerId && ids.length) {
    const { rows } = await db.query("SELECT product_id, price_amd FROM customer_product_prices WHERE customer_id = $1 AND product_id = ANY($2)", [customerId, ids]);
    for (const r of rows) special.set(r.product_id, Number(r.price_amd));
  }
  const promos = await promosOn(ids, day, db);
  const out = new Map();
  for (const p of products) {
    const regular = special.has(p.id) ? special.get(p.id) : tierListPrice(p, tier);
    const promo = promos.get(p.id);
    const r = applyPromo(regular, promo?.price);
    out.set(p.id, { price: r.price, regular: r.regular, promoId: r.promo ? promo.id : null });
  }
  return out;
}

/** The promo running on `day` per product (the newest one when two windows overlap, as the pricelist shows it). */
export async function promosOn(productIds, day, db = pool) {
  const out = new Map();
  if (!productIds.length) return out;
  const { rows } = await db.query(
    `SELECT DISTINCT ON (product_id) id, product_id, promo_price_amd FROM product_promos
      WHERE product_id = ANY($1) AND $2::date BETWEEN starts_on AND ends_on
      ORDER BY product_id, created_at DESC, id DESC`,
    [productIds, day]
  );
  for (const r of rows) out.set(r.product_id, { id: r.id, price: Number(r.promo_price_amd) });
  return out;
}

/**
 * An edit of an order keeps a promo price the customer was already quoted (review 2026-11-29): the promo may have been deleted or changed
 * since the order was placed. `quoted`: the order's saved promo lines { product_id, unit_price_amd, promo_id, regular_price_amd };
 * `overridden`: product ids whose price a director typed on this edit (theirs wins). Only where the quoted price is still lower.
 */
export function keepQuotedPromos(lines, quoted, overridden = new Set()) {
  const byProduct = new Map(quoted.map((q) => [Number(q.product_id), q]));
  return lines.map((l) => {
    const q = byProduct.get(Number(l.product_id));
    if (!q || overridden.has(Number(l.product_id))) return l;
    const price = Number(q.unit_price_amd);
    if (!(price < Number(l.unit_price_amd))) return l;
    return { ...l, unit_price_amd: price, line_total_amd: price * Number(l.quantity), promo_id: q.promo_id ?? null, regular_price_amd: Number(q.regular_price_amd) };
  });
}
