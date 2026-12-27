// The app's sales for the management reports once the Excel stopped (plan X5b; owner 2026-12-24: management sales totals, volume and demand
// count on the DELIVERED basis). The sales themselves are reports/appSales.js (delivered / recorded app orders the Excel does not hold,
// on the delivery day, less their decided returns; imported, never changed here) -- this file only gives each counted order the facts a
// report groups by, so no report writes its own copy of the rule:
//   - the direction: the customer's channel ON THE DELIVERY DAY (customer_channel_on), as pay and the team results;
//   - its pieces: appSales.js ITEMS_SQL (ordered less returned, litres per piece by migration 255), each with the product's brand, name,
//     ERP id and landing cost (products by the ERP id, as the demand lines: products/appDemandLines.js);
//   - each piece's share of the order's amount (by quantity x the order line's unit price; evenly by quantity when no price), only for a
//     report that splits money by brand or product (Ask KAD sales).
// Excel live: null, so every report reads the Excel exactly as before.
import { pool } from "../db/pool.js";
import { appSales, ITEMS_SQL } from "./appSales.js";
import { excelStopped } from "../erp/excelStopped.js";

const PRODUCTS_SQL = `
  SELECT DISTINCT ON (lower(btrim(erp_product_id))) lower(btrim(erp_product_id)) AS pid, erp_product_id, name, brand, family,
         landing_cost_amd::float8 AS landing_cost
    FROM products WHERE lower(btrim(erp_product_id)) = ANY($1::text[])
   ORDER BY lower(btrim(erp_product_id)), active DESC, id`;
const CHANNELS_SQL = `
  SELECT x.id, customer_channel_on(x.customer_id, x.day) AS channel, c.region
    FROM unnest($1::int[], $2::int[], $3::date[]) AS x(id, customer_id, day) LEFT JOIN customers c ON c.id = x.customer_id`;
const PRICES_SQL = `
  SELECT oi.order_id, lower(btrim(p.erp_product_id)) AS pid, max(oi.unit_price_amd)::float8 AS price
    FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ANY($1::int[]) GROUP BY 1, 2`;

/**
 * The app's sales delivered from..to (YYYY-MM-DD, both included) while the Excel is stopped, else null:
 *   { orders: [appSales counted row + { channel (on the delivery day), region }],
 *     lines:  [{ order_id, date, customer_id, erp_customer_id, channel, region, pid, erp_product_id, label, name, brand, family, qty,
 *                liters (qty x litres per piece), landing_cost (per piece, null when none), amount (the piece's share of the order) }] }
 * `withLines: false` skips the pieces (a report of totals and directions only).
 */
export async function appSaleLines({ from, to }, db = pool, { withLines = true } = {}) {
  if (!(await excelStopped(db))) return null;
  const { counted } = await appSales({ from, to }, db);
  if (!counted.length) return { orders: [], lines: [] };
  const ids = counted.map((o) => o.id);
  const { rows: chans } = await db.query(CHANNELS_SQL, [ids, counted.map((o) => o.customer_id), counted.map((o) => o.date)]);
  const chanOf = new Map(chans.map((r) => [r.id, r]));
  const orders = counted.map((o) => ({ ...o, channel: chanOf.get(o.id)?.channel ?? null, region: chanOf.get(o.id)?.region ?? null }));
  if (!withLines) return { orders, lines: [] };
  const [{ rows: items }, { rows: prices }] = await Promise.all([db.query(ITEMS_SQL, [ids]), db.query(PRICES_SQL, [ids])]);
  const pids = [...new Set(items.map((i) => i.pid).filter(Boolean))];
  const { rows: products } = pids.length ? await db.query(PRODUCTS_SQL, [pids]) : { rows: [] };
  const productOf = new Map(products.map((p) => [p.pid, p]));
  const priceOf = new Map(prices.map((p) => [`${p.order_id}|${p.pid ?? ""}`, p.price]));
  const byOrder = new Map(orders.map((o) => [o.id, o]));
  const itemsOf = new Map();
  for (const i of items) if (i.qty > 0) itemsOf.set(i.order_id, [...(itemsOf.get(i.order_id) ?? []), i]);
  const lines = [];
  for (const [orderId, own] of itemsOf) {
    const o = byOrder.get(orderId);
    const weight = (i) => i.qty * (priceOf.get(`${orderId}|${i.pid ?? ""}`) || 0);
    const total = own.reduce((n, i) => n + weight(i), 0);
    const pieces = own.reduce((n, i) => n + i.qty, 0);
    for (const i of own) {
      const p = i.pid ? productOf.get(i.pid) : null;
      lines.push({
        order_id: orderId,
        date: o.date,
        customer_id: o.customer_id,
        erp_customer_id: o.erp_customer_id ?? null,
        channel: o.channel,
        region: o.region,
        pid: i.pid ?? null,
        erp_product_id: p?.erp_product_id ?? null,
        label: i.label,
        name: p?.name ?? i.label,
        brand: p?.brand ?? null,
        family: p?.family ?? null,
        qty: i.qty,
        liters: i.qty * i.liters,
        landing_cost: p?.landing_cost > 0 ? p.landing_cost : null,
        amount: o.amount * (total > 0 ? weight(i) / total : i.qty / pieces),
      });
    }
  }
  return { orders, lines };
}

/** The orders summed per month: { "YYYY-MM": { amount, liters } }. */
export function byMonth(orders) {
  const out = {};
  for (const o of orders) {
    const m = (out[o.date.slice(0, 7)] ??= { amount: 0, liters: 0 });
    m.amount += o.amount;
    m.liters += o.liters;
  }
  return out;
}
