// Gold special prices (customer_product_prices) with their history (plan 1.2, owner 2026-11-29: "history only", who may set a price is
// unchanged). Every write of a special price goes through saveSpecialPrices, so no change is ever lost: the Special pricelist screen
// (PUT /api/customers/:id/product-prices) and a price a director types on an order (orders/routes/orders.js buildOrderLines).
// Each change keeps the old and new price, who and when, and what the product cost us at that moment: the net cost at the price
// (orders/discountPolicy.js netCostAtPrice, the customer's sales channel) and the landing cost.
import { pool } from "../db/pool.js";
import { netCostAtPrice, hasNetCost } from "../orders/discountPolicy.js";
import { getCostModel } from "../products/costModelStore.js";
import { tierListPrice } from "../products/tierPricing.js";

const num = (v) => (v === null || v === undefined ? null : Number(v));

/**
 * changes: [{ productId, price }] with price = a number, or null = remove the special price (back to the list price).
 * source: 'pricelist' | 'order'. Unknown products are skipped; a change to the same value writes nothing.
 * Runs in the caller's transaction when `db` is a client, otherwise in its own.
 * Returns the number of history rows written.
 */
export async function saveSpecialPrices({ customerId, changes, userId = null, source, db = null }) {
  if (!changes.length) return 0;
  if (!db) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const n = await saveSpecialPrices({ customerId, changes, userId, source, db: client });
      await client.query("COMMIT");
      return n;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  const ids = [...new Set(changes.map((c) => c.productId))];
  const { rows: products } = await db.query("SELECT id, net_cost_amd, landing_cost_amd, unit, size_l, bronze_price_amd, silver_price_amd, unit_price_amd FROM products WHERE id = ANY($1)", [ids]);
  const productById = new Map(products.map((p) => [p.id, p]));
  // Lock the current values so two directors saving at once each record the old value the other one left.
  const { rows: current } = await db.query(
    "SELECT product_id, price_amd FROM customer_product_prices WHERE customer_id = $1 AND product_id = ANY($2) FOR UPDATE",
    [customerId, ids]
  );
  const before = new Map(current.map((r) => [r.product_id, num(r.price_amd)]));
  const { rows: c } = await db.query("SELECT sales_channel FROM customers WHERE id = $1", [customerId]);
  const channel = c[0]?.sales_channel || null;
  const rates = await getCostModel(db);

  let written = 0;
  for (const { productId, price } of changes) {
    const product = productById.get(productId);
    if (!product) continue;
    const oldPrice = before.has(productId) ? before.get(productId) : null;
    const newPrice = price === null ? null : Math.round(Number(price) * 100) / 100;
    if (oldPrice === newPrice) continue;
    if (newPrice === null) {
      await db.query("DELETE FROM customer_product_prices WHERE customer_id = $1 AND product_id = $2", [customerId, productId]);
    } else {
      await db.query(
        `INSERT INTO customer_product_prices (customer_id, product_id, price_amd, set_by, updated_at) VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (customer_id, product_id) DO UPDATE SET price_amd = EXCLUDED.price_amd, set_by = EXCLUDED.set_by, updated_at = now()`,
        [customerId, productId, newPrice, userId]
      );
    }
    const costPrice = newPrice ?? oldPrice;
    const net = hasNetCost(product) && costPrice > 0 ? Math.round(netCostAtPrice(product, costPrice, channel, rates)) : null;
    await db.query(
      `INSERT INTO customer_product_price_history (customer_id, product_id, old_price_amd, new_price_amd, net_cost_amd, landing_cost_amd, list_price_amd, source, changed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [customerId, productId, oldPrice, newPrice, net, Number(product.landing_cost_amd) > 0 ? Number(product.landing_cost_amd) : null, tierListPrice(product, "gold") || null, source, userId]
    );
    before.set(productId, newPrice);
    written += 1;
  }
  return written;
}

/** The history of one customer's special prices, newest first (optionally one product). */
export async function specialPriceHistory(customerId, { productId = null, db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT h.id, h.product_id, h.old_price_amd, h.new_price_amd, h.net_cost_amd, h.landing_cost_amd, h.list_price_amd, h.source, h.changed_at,
            u.name AS changed_by_name
       FROM customer_product_price_history h LEFT JOIN users u ON u.id = h.changed_by
      WHERE h.customer_id = $1 AND ($2::int IS NULL OR h.product_id = $2)
      ORDER BY h.changed_at DESC, h.id DESC LIMIT 500`,
    [customerId, productId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    product_id: r.product_id,
    old_price_amd: num(r.old_price_amd),
    new_price_amd: num(r.new_price_amd),
    net_cost_amd: num(r.net_cost_amd),
    landing_cost_amd: num(r.landing_cost_amd),
    list_price_amd: num(r.list_price_amd),
    source: r.source,
    changed_at: r.changed_at,
    changed_by_name: r.changed_by_name ?? null,
  }));
}

/**
 * Management review list: the special prices of Gold customers that sit below net cost (at that price, the customer's channel) or above
 * the current Gold list price (= Silver), with today's costs. Optionally one customer.
 * Each row says `no_cost_data: true` when its product has no cost data at all (no landing cost, no Excel net cost: discountPolicy.js
 * costBasis "none"), so it could not be checked against cost. `withNoCost` (plan step B2) ALSO lists the special prices that are flagged
 * for nothing else but have no cost data (below_net_cost / above_list false, no_cost_data true): the reviewer is told "No cost data for:
 * ..." instead of reading their absence as "fine". Off by default, so a client that does not ask for them gets the list it always got.
 */
export async function specialPricesToReview({ customerId = null, withNoCost = false, db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT cpp.customer_id, c.name AS customer_name, c.sales_channel, cpp.product_id, p.name AS product_name, p.brand, p.unit,
            cpp.price_amd, cpp.updated_at, u.name AS set_by_name,
            p.net_cost_amd, p.landing_cost_amd, p.size_l, p.bronze_price_amd, p.silver_price_amd, p.unit_price_amd
       FROM customer_product_prices cpp
       JOIN customers c ON c.id = cpp.customer_id AND c.customer_tier = 'gold'
       JOIN products p ON p.id = cpp.product_id
       LEFT JOIN users u ON u.id = cpp.set_by
      WHERE ($1::int IS NULL OR cpp.customer_id = $1)`,
    [customerId]
  );
  const rates = await getCostModel(db);
  const out = [];
  for (const r of rows) {
    const price = Number(r.price_amd);
    const list = tierListPrice(r, "gold") || null;
    const net = hasNetCost(r) && price > 0 ? Math.round(netCostAtPrice(r, price, r.sales_channel || null, rates)) : null;
    const landing = Number(r.landing_cost_amd) > 0 ? Number(r.landing_cost_amd) : null;
    const belowNet = net !== null && price < net - 0.5;
    const belowLanding = landing !== null && price > 0 && price < landing - 0.5;
    const aboveList = list !== null && price > list + 0.5;
    const noCost = !hasNetCost(r);
    if (!belowNet && !belowLanding && !aboveList && !(withNoCost && noCost)) continue;
    out.push({
      customer_id: r.customer_id,
      customer_name: r.customer_name,
      product_id: r.product_id,
      product_name: r.product_name,
      brand: r.brand,
      unit: r.unit,
      price_amd: price,
      list_price_amd: list,
      net_cost_amd: net,
      landing_cost_amd: landing,
      below_net_cost: belowNet || belowLanding,
      below_landing: belowLanding,
      above_list: aboveList,
      no_cost_data: noCost,
      set_by_name: r.set_by_name ?? null,
      updated_at: r.updated_at,
    });
  }
  out.sort((a, b) => String(a.customer_name).localeCompare(String(b.customer_name)) || String(a.product_name).localeCompare(String(b.product_name)));
  return out;
}
