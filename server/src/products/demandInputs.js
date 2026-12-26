// What the demand model (demandModel.js) needs from the database: the weekly sales of the last 26 weeks from the Excel order lines (keyed by the
// ERP product id). What open orders hold or want is NOT here any more (review 2026-11-23: this file had its own "reserved", the fourth meaning
// of the word): the warehouse routes read it from orders/appStock.js, the one definition.
//
// The weeks count back from the Excel's own "today" -- the newest order date it holds -- not from the wall clock: while the upload lags a few
// days the newest week would otherwise read as a week without sales, carry the highest weight and turn every trend "down" (the same Excel
// clock as appStock.js EXCEL_NOW_SQL).
//
// stockout (owner, 2026-12-10; demandModel.js rule 8): per product and week whether the recorded stock history (stockHistory.js,
// product_stock_days) shows it out of stock (true), in stock (false) or does not know (null). Same weeks, same Excel clock as the sales.
// Excel stopped (plan X4, appDemandLines.js): the weeks also take the app's own sales (the sales totals' rule, reports/appSales.js) and count
// back from today -- the Excel's newest order day is frozen at the stop and would anchor every week in the past. Live: exactly as before.
import { MODEL, bucketWeeks, bucketStockoutWeeks } from "./demandModel.js";
import { appDemandLines, demandArrays, demandLinesSql } from "./appDemandLines.js";

const ANCHOR_CTE = "anchor AS (SELECT CASE WHEN $3::boolean THEN $1::date ELSE LEAST($1::date, COALESCE((SELECT max(order_date) FROM erp_order_lines), $1::date)) END AS d)";

export async function loadDemandInputs(db, today) {
  const app = await appDemandLines(db, today);
  const [{ rows: weeks }, { rows: stockDays }] = await Promise.all([db.query(
    `WITH ${ANCHOR_CTE}
     SELECT product_id, floor((anchor.d - order_date) / 7)::int AS wk, SUM(qty) AS qty
       FROM ${demandLinesSql("$4", "$5", "$6")} l, anchor
      WHERE product_id IS NOT NULL AND order_date <= anchor.d AND order_date > anchor.d - ($2::int * 7)
      GROUP BY product_id, wk`,
    [today, MODEL.weeks, app.stopped, ...demandArrays(app.lines)]
  ), db.query(
    `WITH ${ANCHOR_CTE}
     SELECT p.erp_product_id AS product_id, floor((anchor.d - h.day) / 7)::int AS wk, count(*)::int AS days,
            count(*) FILTER (WHERE COALESCE(h.free_qty, h.stock_qty) <= 0)::int AS out_days
       FROM product_stock_days h JOIN products p ON p.id = h.product_id, anchor
      WHERE p.erp_product_id IS NOT NULL AND h.day <= anchor.d AND h.day > anchor.d - ($2::int * 7)
      GROUP BY p.erp_product_id, wk`,
    [today, MODEL.weeks, app.stopped]
  )]);
  return { weekly: bucketWeeks(weeks), stockout: bucketStockoutWeeks(stockDays) };
}
