// Demand from the app's own deliveries (plan step X4, owner 2026-12-26). The demand screens (demand model weeks, sales by month, the
// warehouse "30 / 90 days", purchase suggestions, the product card's sales a month) read the Excel's order lines only; once the Excel is
// stopped (erp/excelStopped.js) those lines end at the stop and every product would slowly read as "no sales". While stopped they also
// take the app's sales the Excel does not hold, the SAME sales as the sales totals (reports/appSales.js: delivered / recorded app orders
// not in the Excel, not paired with a free Excel order, on the delivery day, pieces net of their decided returns; imported, never changed
// here), keyed like the Excel lines by the product's ERP id. A product without an ERP id has no demand line (as with the Excel lines).
// Live Excel: no app lines at all (every screen exactly as before).
import { appSales, ITEMS_SQL } from "../reports/appSales.js";
import { excelStopped } from "../erp/excelStopped.js";

const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const APP_DEMAND_DAYS = 400; // the longest look-back of the screens (12 months + the closed-month edges)

// One screen reads the lines two or three times (its own SQL, the demand model's weeks, sales by month): the same answer is kept for
// KEEP_MS, so appSales runs once per screen (about 0.2 s with 10,000 open app orders).
const KEEP_MS = 15 * 1000;
const kept = new Map(); // `${today}|${days}` -> { at, promise }

/**
 * { stopped, lines: [{ product_id (ERP id, as products.erp_product_id), order_date, qty, customer_id, erp_customer_id }] } of the app's
 * sales delivered in the APP_DEMAND_DAYS up to `today`. stopped = false (Excel live): no lines.
 */
export async function appDemandLines(db, today, { days = APP_DEMAND_DAYS } = {}) {
  if (!(await excelStopped(db))) return { stopped: false, lines: [] };
  const key = `${today}|${days}`;
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.promise;
  const promise = readLines(db, today, days);
  kept.set(key, { at: Date.now(), promise });
  promise.catch(() => kept.delete(key));
  for (const [k, v] of kept) if (Date.now() - v.at >= KEEP_MS) kept.delete(k);
  return promise;
}

/** Drop the kept answers (a test that changes orders and reads again at once). */
export function forgetAppDemand() {
  kept.clear();
}

async function readLines(db, today, days) {
  const { counted } = await appSales({ from: shift(today, -days), to: today }, db);
  if (!counted.length) return { stopped: true, lines: [] };
  const byOrder = new Map(counted.map((o) => [o.id, o]));
  const [{ rows: items }, { rows: products }] = await Promise.all([
    db.query(ITEMS_SQL, [[...byOrder.keys()]]),
    db.query("SELECT DISTINCT ON (lower(btrim(erp_product_id))) lower(btrim(erp_product_id)) AS pid, erp_product_id FROM products WHERE erp_product_id IS NOT NULL AND btrim(erp_product_id) <> '' ORDER BY lower(btrim(erp_product_id)), active DESC, id"),
  ]);
  const erpOf = new Map(products.map((p) => [p.pid, p.erp_product_id]));
  const lines = [];
  for (const i of items) {
    const erpId = i.pid ? erpOf.get(i.pid) : null;
    if (!erpId || !(i.qty > 0)) continue;
    const o = byOrder.get(i.order_id);
    lines.push({ product_id: erpId, order_date: o.date, qty: i.qty, customer_id: o.customer_id, erp_customer_id: o.erp_customer_id ?? null });
  }
  return { stopped: true, lines };
}

/** The lines as three arrays for `unnest($a::text[], $b::date[], $c::float8[])` next to erp_order_lines (product_id, order_date, qty). */
export function demandArrays(lines) {
  return [lines.map((l) => l.product_id), lines.map((l) => l.order_date), lines.map((l) => l.qty)];
}

/**
 * The SQL of every demand line: the Excel's order lines (product_id, order_date, qty) and the app's lines passed in three parameters
 * ($a text[], $b date[], $c float8[]; empty while the Excel is live, so the result is the Excel's alone).
 */
export const demandLinesSql = (a, b, c) => `(SELECT product_id, order_date, qty FROM erp_order_lines
     UNION ALL SELECT x.product_id, x.order_date, x.qty::numeric FROM unnest(${a}::text[], ${b}::date[], ${c}::float8[]) AS x(product_id, order_date, qty))`;
