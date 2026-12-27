// The product card's monthly sales volume (owner 2026-12-10): the sales of the last 90 days / 3, in pieces. The Excel's order lines of the
// product (as before) and, once the Excel stopped (plan X5c, products/appDemandLines.js: the app's delivered sales, the sales totals' rule),
// the app's pieces of the same days, matched by the product's ERP id without case or spaces. Live Excel: the Excel's lines alone.
import { pool } from "../db/pool.js";
import { appDemandLines } from "./appDemandLines.js";
import { yerevanToday } from "../utils/yerevanDate.js";

const DAYS = 90;
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Pieces a month of the product (id, erp_product_id), one decimal. */
export async function productMonthlyQty(product, db = pool, { today = yerevanToday() } = {}) {
  const [{ rows: [sales] }, app] = await Promise.all([
    db.query(
      `SELECT COALESCE(SUM(l.qty), 0)::float8 AS qty_90d
         FROM erp_order_lines l JOIN products p ON p.erp_product_id = l.product_id
        WHERE p.id = $1 AND l.order_date > (now() AT TIME ZONE 'Asia/Yerevan')::date - ${DAYS}`,
      [product.id]
    ),
    product.erp_product_id ? appDemandLines(db, today) : { lines: [] },
  ]);
  const key = String(product.erp_product_id ?? "").trim().toLowerCase();
  const since = shift(today, -DAYS);
  const appQty = app.lines.filter((l) => l.order_date > since && String(l.product_id).trim().toLowerCase() === key).reduce((n, l) => n + l.qty, 0);
  return Math.round(((sales.qty_90d + appQty) / 3) * 10) / 10;
}
