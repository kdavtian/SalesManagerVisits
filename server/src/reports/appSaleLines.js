// The app's sales for the management reports once the Excel stopped (plan X5b). Two bases, each from its one source, never copied here:
//   basis "recorded" (the default; owner, 2026-12-28): every SALES figure -- reports/recordedSales.js, the rows payroll counts: recorded orders on
//     their delivery day, a return as its own row with a minus (return_id, qty / litres / amount below 0) on the day it was decided;
//   basis "delivered": what customers buy and what left the warehouse (the funnel, credit limits, the last order of a debtor) -- reports/appSales.js:
//     delivered / recorded orders on the delivery day, less their returns.
//   basis "waiting": the delivered orders not recorded yet, for a report that shows them apart.
// This file only gives each counted order the facts a report groups by:
//   - the direction: the customer's channel ON THE DELIVERY DAY (customer_channel_on), as pay and the team results;
//   - its pieces (recorded: as ordered, a return's own; delivered: ordered less returned; litres per piece by migration 255), each with the brand, name, ERP id and
//     landing cost of the line's own product (also one without an ERP id; no product: the line's brand);
//   - each piece's share of the order's amount (by quantity x the order line's unit price; evenly by quantity when no price), only for a
//     report that splits money by brand or product (Ask KAD sales).
// Excel live: null, so every report reads the Excel exactly as before.
import { pool } from "../db/pool.js";
import { appSales, ITEMS_SQL } from "./appSales.js";
import { recordedSales, ROW_ITEMS_SQL, rowKey } from "./recordedSales.js";
import { excelStopped } from "../erp/excelStopped.js";

const CHANNELS_SQL = `
  SELECT x.id, customer_channel_on(x.customer_id, x.day) AS channel, c.region
    FROM unnest($1::int[], $2::int[], $3::date[]) AS x(id, customer_id, day) LEFT JOIN customers c ON c.id = x.customer_id`;
// Each order line's product by the line's own product id (also a product without an ERP id: its brand, name and landing cost), keyed
// like ITEMS_SQL's rows (order, ERP id, label), with the line's unit price; no product: the line's own brand.
const ITEM_INFO_SQL = `
  SELECT oi.order_id, lower(btrim(p.erp_product_id)) AS pid, concat_ws(' ', oi.brand, oi.product_name, p.unit) AS label,
         max(oi.unit_price_amd)::float8 AS price, max(p.erp_product_id) AS erp_product_id, max(p.name) AS name,
         COALESCE(max(p.brand), max(NULLIF(btrim(oi.brand), ''))) AS brand, max(p.family) AS family, max(p.landing_cost_amd)::float8 AS landing_cost,
         max(p.id) AS product_id, max(p.unit) AS unit, max(p.silver_price_amd)::float8 AS silver_price
    FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ANY($1::int[]) GROUP BY 1, 2, 3`;

// The dashboard, the report screens and Ask KAD ask for the same days several times in a row: one answer is kept KEEP_MS per
// (from, to, withLines), like products/appDemandLines.js, so appSales runs once for all of them. Company-wide numbers, nobody's own.
const KEEP_MS = 15 * 1000;
const kept = new Map(); // `${from}|${to}|${withLines}` -> { at, promise }

/** Drop the kept answers (a test that changes orders and reads again at once). */
export function forgetAppSaleLines() {
  kept.clear();
}

/**
 * The app's sales of the days from..to (YYYY-MM-DD, both included) while the Excel is stopped, else null:
 *   { orders: [appSales counted row + { channel (on the delivery day), region }],
 *     lines:  [{ order_id, date, customer_id, erp_customer_id, channel, region, pid, erp_product_id, label, name, brand, family, qty,
 *                liters (qty x litres per piece), landing_cost (per piece, null when none), amount (the piece's share of the order),
 *                product_id (the catalog product, null when none), unit (its pack, e.g. "4L"), silver_price (its Silver list price) }] }
 * An order with an amount but no piece kept (every piece returned, or no lines) has one line with no product holding its amount, so
 * the lines add up to the orders. `withLines: false` skips the pieces (a report of totals and directions only).
 * Read through a transaction client (a snapshot), the answer is that client's own and is not kept.
 */
export async function appSaleLines({ from, to }, db = pool, { withLines = true, basis = "recorded" } = {}) {
  if (!(await excelStopped(db))) return null;
  if (db !== pool) return readLines(from, to, db, withLines, basis);
  const key = `${from}|${to}|${withLines}|${basis}`;
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.promise;
  const promise = readLines(from, to, db, withLines, basis);
  kept.set(key, { at: Date.now(), promise });
  promise.catch(() => kept.delete(key));
  for (const [k, v] of kept) if (Date.now() - v.at >= KEEP_MS) kept.delete(k);
  return promise;
}

async function readLines(from, to, db, withLines, basis) {
  const recorded = basis !== "delivered";
  const app = recorded ? await recordedSales({ from, to }, db) : null;
  const { counted } = basis === "waiting" ? { counted: app.waiting } : app ?? (await appSales({ from, to }, db));
  if (!counted.length) return { orders: [], lines: [] };
  const ids = counted.map((o) => o.id);
  const queries = [[CHANNELS_SQL, [ids, counted.map((o) => o.customer_id), counted.map((o) => o.date)]]];
  // (a waiting order: less what came back already, as its amount)
  const items0 = recorded && basis !== "waiting" ? [ROW_ITEMS_SQL, [counted.filter((o) => !o.return_id).map((o) => o.id), counted.filter((o) => o.return_id).map((o) => o.return_id)]] : [ITEMS_SQL, [ids]];
  if (withLines) queries.push(items0, [ITEM_INFO_SQL, [ids]]);
  // side by side on the pool; one after another on a transaction client (it runs one query at a time)
  const results = [];
  if (db === pool) results.push(...(await Promise.all(queries.map(([sql, params]) => db.query(sql, params)))));
  else for (const [sql, params] of queries) results.push(await db.query(sql, params));
  const [{ rows: chans }, items = { rows: [] }, info = { rows: [] }] = results;
  const chanOf = new Map(chans.map((r) => [r.id, r]));
  // (a recorded row has its direction already: a return's is the one on its own day)
  const orders = counted.map((o) => (recorded ? o : { ...o, channel: chanOf.get(o.id)?.channel ?? null, region: chanOf.get(o.id)?.region ?? null }));
  if (!withLines) return { orders, lines: [] };
  const infoOf = new Map(info.rows.map((r) => [`${r.order_id}|${r.pid ?? ""}|${r.label}`, r]));
  const itemsOf = new Map();
  for (const i of items.rows) {
    const k = i.row_key ?? `o${i.order_id}`;
    if (i.qty) itemsOf.set(k, [...(itemsOf.get(k) ?? []), i]);
  }
  const lines = [];
  for (const o of orders) {
    const base = { order_id: o.id, return_id: o.return_id ?? null, date: o.date, customer_id: o.customer_id, erp_customer_id: o.erp_customer_id ?? null, channel: o.channel, region: o.region };
    const own = itemsOf.get(rowKey(o)) ?? [];
    if (!own.length) {
      lines.push({ ...base, pid: null, erp_product_id: null, label: null, name: null, brand: null, family: null, qty: 0, liters: 0, landing_cost: null, amount: o.amount, product_id: null, unit: null, silver_price: null });
      continue;
    }
    const of = (i) => infoOf.get(`${o.id}|${i.pid ?? ""}|${i.label}`);
    const weight = (i) => i.qty * (of(i)?.price || 0);
    const total = own.reduce((n, i) => n + weight(i), 0);
    const pieces = own.reduce((n, i) => n + i.qty, 0);
    for (const i of own) {
      const p = of(i);
      lines.push({
        ...base,
        pid: i.pid ?? null,
        erp_product_id: p?.erp_product_id ?? null,
        label: i.label,
        name: p?.name ?? i.label,
        brand: p?.brand ?? null,
        family: p?.family ?? null,
        qty: i.qty,
        liters: i.qty * i.liters,
        landing_cost: p?.landing_cost > 0 ? p.landing_cost : null,
        amount: o.amount * (total !== 0 ? weight(i) / total : i.qty / pieces),
        product_id: p?.product_id ?? null,
        unit: p?.unit ?? null,
        silver_price: p?.silver_price > 0 ? p.silver_price : null,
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
