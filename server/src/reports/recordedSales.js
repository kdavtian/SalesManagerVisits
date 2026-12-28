// THE sales of the company once the Excel stopped (owner, 2026-12-28: "if we are talking about sales performance, it should be same for all
// calculations: sales page, team performance, company dashboard, payroll ... all should count sales only after marked RECORDED"). One source
// for every figure: the very rows payroll counts (money/paySales.js appRowsSql), here with the facts a screen shows.
//   - a sale = an app order the accountant marked RECORDED, on its DELIVERY day, for the customer's direction on that day;
//   - a return comes off in the month it was decided, as its own row with a minus (a month already paid never changes);
//   - an order the Excel holds counts once (the Excel's line);
//   - delivered orders not recorded yet are no sale: `waiting`, shown beside the total, never inside it.
// Not for stock, debt, what a customer usually orders and what to buy: those go by the goods that left, i.e. DELIVERED (appSales.js).
import { pool } from "../db/pool.js";
import { excelStopped } from "../erp/excelStopped.js";
import { appRowsSql, excelTwins } from "../money/paySales.js";

const FACTS = `
  SELECT s.id, s.return_id, s.waiting, s.customer_id, s.amount::float8 AS amount, to_char(s.day, 'YYYY-MM-DD') AS date, NULLIF(btrim(s.rep), '') AS channel,
         o.order_code, c.name AS customer_name, btrim(c.erp_customer_id) AS erp_customer_id, c.region
    FROM %ROWS% s JOIN orders o ON o.id = s.id JOIN customers c ON c.id = s.customer_id ORDER BY s.day, s.id`;

// the pieces of a row: what was ordered, or what a return brought back
export const ROW_ITEMS_SQL = `
  SELECT 'o' || oi.order_id AS row_key, oi.order_id, lower(btrim(p.erp_product_id)) AS pid, concat_ws(' ', oi.brand, oi.product_name, p.unit) AS label,
         oi.quantity::float8 AS qty, COALESCE(product_liters(p.size_l, p.unit), 0)::float8 AS liters
    FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ANY($1::int[])
  UNION ALL
  SELECT 'r' || ri.return_id, oi.order_id, lower(btrim(p.erp_product_id)), concat_ws(' ', oi.brand, oi.product_name, p.unit),
         -ri.quantity::float8, COALESCE(product_liters(p.size_l, p.unit), 0)::float8
    FROM order_return_items ri JOIN order_items oi ON oi.id = ri.order_item_id LEFT JOIN products p ON p.id = oi.product_id WHERE ri.return_id = ANY($2::int[])`;

export const rowKey = (o) => (o.return_id ? `r${o.return_id}` : `o${o.id}`);

/**
 * The app's part of the sales from..to (YYYY-MM-DD, both included), or null while the Excel is live:
 *   { counted, amount, waiting, waiting_amount, to_check }. A row: { id (the order), return_id (a return's row, amounts with a minus), order_code,
 *   customer_id, customer_name, erp_customer_id, channel, region, date, amount, liters, qty, labels }. `withItems: false`: no liters, qty, labels. `twins`: excelTwins() already read.
 */
export async function recordedSales({ from, to }, db = pool, { withItems = true, twins = null } = {}) {
  if (!(await excelStopped(db))) return null;
  const held = twins ?? (await excelTwins(db));
  const { rows } = await db.query(FACTS.replace("%ROWS%", () => appRowsSql(held.ids, { waiting: true })), [from, to]);
  const itemsOf = new Map();
  if (withItems && rows.length) {
    const { rows: items } = await db.query(ROW_ITEMS_SQL, [rows.filter((o) => !o.return_id).map((o) => o.id), rows.filter((o) => o.return_id).map((o) => o.return_id)]);
    for (const i of items) itemsOf.set(i.row_key, [...(itemsOf.get(i.row_key) ?? []), i]);
  }
  const all = rows.map((o) => {
    const own = itemsOf.get(rowKey(o)) ?? [];
    return { ...o, amount: Math.round(o.amount), qty: own.reduce((n, i) => n + i.qty, 0), liters: own.reduce((n, i) => n + i.qty * i.liters, 0), labels: own.map((i) => i.label) };
  });
  const sum = (list) => list.reduce((n, o) => n + o.amount, 0);
  const counted = all.filter((o) => !o.waiting);
  const waiting = all.filter((o) => o.waiting && o.amount > 0);
  // the orders that look like an Excel order with another amount: for a person to link or correct (appSales.js)
  const to_check = held.to_check.filter((o) => o.date >= from && o.date <= to);
  return { counted, amount: sum(counted), waiting, waiting_amount: sum(waiting), to_check };
}
