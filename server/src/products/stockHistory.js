// Stock history (owner, 2026-12-10): what the stock of every active product was on each Yerevan day (table product_stock_days, migration
// 246). The demand model needs it to tell a week of "nobody wanted it" from a week of "there was nothing to sell" (demandModel.js rule 8;
// read by demandInputs.js). Written at the end of every ERP sync (erp/routes/erpSync.js) and by the job "stock-history" (jobs/index.js), so
// a day without an Excel upload still gets its row. One row per product per day: a second write of the same day replaces the first (the
// last state of the day stands), so writing is idempotent.
//
// free_qty = the free stock of orders/appStock.js (Excel - held by confirmed / packed / delivered-not-in-Excel orders + back on the shelf):
// a product whose every piece is promised to an order cannot be sold to the next customer either.
import { pool } from "../db/pool.js";
import { stockFigureCtes, STOCK_FIGURE_JOINS } from "../orders/appStock.js";
import { yerevanToday } from "../utils/yerevanDate.js";

export const STOCK_HISTORY_KEEP_DAYS = 400;

/** Writes (or replaces) today's row of every active product with a known stock and prunes rows older than 400 days. Returns { day, written, pruned }. */
export async function recordStockDay(db = pool, day = yerevanToday()) {
  const { rowCount: written } = await db.query(
    `WITH sel AS (SELECT p.id FROM products p WHERE p.active AND p.stock_qty IS NOT NULL),
     ${stockFigureCtes("sel")}
     INSERT INTO product_stock_days (product_id, day, stock_qty, free_qty)
     SELECT p.id, $1::date, p.stock_qty, (p.stock_qty - COALESCE(st_held.held, 0) + COALESCE(st_back.qty, 0))::int
       FROM products p ${STOCK_FIGURE_JOINS}
      WHERE p.active AND p.stock_qty IS NOT NULL
      ORDER BY p.id
     ON CONFLICT (product_id, day) DO UPDATE SET stock_qty = EXCLUDED.stock_qty, free_qty = EXCLUDED.free_qty, recorded_at = now()`,
    [day]
  );
  const { rowCount: pruned } = await db.query("DELETE FROM product_stock_days WHERE day < $1::date - $2::int", [day, STOCK_HISTORY_KEEP_DAYS]);
  return { day, written, pruned };
}
