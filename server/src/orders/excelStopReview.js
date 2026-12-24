// The one-off review after the Excel stopped (plan step X1, owner 2026-12-24; erp/excelStopped.js): the app deliveries of the last two
// weeks the Excel covered (its newest order day and the 14 days before it, e.g. 25.11..09.12.2026) that the sync never matched to an Excel
// order. Once Excel is stopped they are "not in Excel" for good: their pieces stay subtracted from the stock (orders/appStock.js) and their
// totals stay in the debt (money/liveDebt.js). Some may in fact be in the Excel's last numbers (typed under another total, a customer
// without an ERP id ...): counting them again would be a double count. A person who knows says, per order:
//   "Already in Excel": the order gets the "found in Excel" mark both rules honour (orders.erp_matched_order_id = 'excel-stop-<id>'):
//                       its pieces are no longer subtracted from the stock, its total no longer added to the debt;
//   "Not in Excel":     kept as it is (the mark this review set, if any, is taken off again): pieces subtracted, total in the debt.
// Every decision is logged (excel_stop_reviews: who, when; the newest row is the answer). Who: roles.js canRecordOrders (accountant, CEO,
// admin), the people who check deliveries against the books.
import { pool } from "../db/pool.js";
import { EXCEL_STOPPED_AT_SQL, excelStopped, presentExcelStopped, returnNotBookedSql } from "../erp/excelStopped.js";
import { isLiveAppOrderSql } from "../money/liveDebt.js";
import { DELIVERED_AT, MATCH_WINDOW_DAYS } from "./appStock.js";

export const REVIEW_DECISIONS = ["in_excel", "not_in_excel"];
const MARK_SQL = "('excel-stop-' || o.id)";

// The orders of the review for the Excel's newest order day $1 (date): delivered (or recorded) in the app on that day or the 14 before it,
// not cancelled, not moved to delivered by the sync, and not matched to an Excel order -- or matched only by this review. `o` = orders.
const ELIGIBLE_SQL = `o.status IN ('delivered', 'recorded') AND o.cancelled_at IS NULL AND NOT o.delivered_from_erp
       AND (o.erp_matched_order_id IS NULL OR o.erp_matched_order_id = ${MARK_SQL})
       AND o.updated_at >= ($1::date - ${MATCH_WINDOW_DAYS})::timestamp AT TIME ZONE 'Asia/Yerevan' -- a delivery is never later than the last change
       AND ((${DELIVERED_AT}) AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $1::date - ${MATCH_WINDOW_DAYS} AND $1::date`;

// The returns of the review (orchestrator, 2026-12-24): decided (approved / done) from 00:00 of the window's first day up to the stop, never
// marked booked (recorded_at empty), with a credit, on an order the Excel held (not on the customer's live order list: a return of a live
// order is inside that order's line already). The Excel will never book them now, so they must not stay a pending credit for ever:
//   "Already in Excel": the Excel's last debt holds the credit -- no longer shown as pending, the debt does not change;
//   "Not in Excel":     the live debt takes the credit off from now on (money/liveDebt.js RETURNS_AFTER_STOP_SQL).
// Undecided: a pending credit, as before. recorded_at is never touched, so the stock side of the return does not move (appStock.js
// RETURNS_BACK_COND reads it). `r` = order_returns; $1 = the Excel's newest order day.
const ELIGIBLE_RETURN_SQL = `r.kind = 'return' AND r.status IN ('approved', 'done') AND ${returnNotBookedSql("r")} AND r.credit_amd > 0
       AND COALESCE(r.decided_at, r.requested_at) >= ($1::date - ${MATCH_WINDOW_DAYS})::timestamp AT TIME ZONE 'Asia/Yerevan'
       AND COALESCE(r.decided_at, r.requested_at) <= ${EXCEL_STOPPED_AT_SQL}
       AND NOT ${isLiveAppOrderSql("r.order_id")}`;

async function returnRows(db, lastOrderDay) {
  const { rows } = await db.query(
    `SELECT r.id, r.order_id, o.order_code, r.credit_amd::float8 AS credit_amd, c.name AS customer_name, c.erp_customer_id,
            to_char((COALESCE(r.decided_at, r.requested_at) AT TIME ZONE 'Asia/Yerevan')::date, 'YYYY-MM-DD') AS decided_day,
            (SELECT COALESCE(SUM(ri.quantity), 0) FROM order_return_items ri WHERE ri.return_id = r.id)::int AS pieces,
            d.decision, d.decided_at, u.name AS decided_by_name
       FROM order_returns r
       JOIN orders o ON o.id = r.order_id
       LEFT JOIN customers c ON c.id = r.customer_id
       LEFT JOIN LATERAL (SELECT x.decision, x.decided_at, x.decided_by FROM excel_stop_reviews x WHERE x.return_id = r.id ORDER BY x.id DESC LIMIT 1) d ON true
       LEFT JOIN users u ON u.id = d.decided_by
      WHERE ${ELIGIBLE_RETURN_SQL}
      ORDER BY decided_day, r.id`,
    [lastOrderDay]
  );
  return rows;
}

/** { excel_stopped, from, to, rows: [{ id, order_code, customer_name, erp_customer_id, delivered_day, total_amd, pieces, decision, decided_at, decided_by_name }],
 *    returns: [{ id, order_id, order_code, customer_name, erp_customer_id, decided_day, credit_amd, pieces, decision, decided_at, decided_by_name }] } */
export async function excelStopReviewList(db = pool) {
  const stopped = await excelStopped(db);
  if (!stopped) return { excel_stopped: null, from: null, to: null, rows: [], returns: [] };
  const { rows } = await db.query(
    `SELECT o.id, o.order_code, o.total_amd::float8 AS total_amd, c.name AS customer_name, c.erp_customer_id,
            to_char(((${DELIVERED_AT}) AT TIME ZONE 'Asia/Yerevan')::date, 'YYYY-MM-DD') AS delivered_day,
            (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi WHERE oi.order_id = o.id)::int AS pieces,
            r.decision, r.decided_at, u.name AS decided_by_name
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN LATERAL (SELECT x.decision, x.decided_at, x.decided_by FROM excel_stop_reviews x WHERE x.order_id = o.id ORDER BY x.id DESC LIMIT 1) r ON true
       LEFT JOIN users u ON u.id = r.decided_by
      WHERE ${ELIGIBLE_SQL}
      ORDER BY delivered_day, o.id`,
    [stopped.lastOrderDay]
  );
  const from = new Date(Date.parse(`${stopped.lastOrderDay}T00:00:00Z`) - MATCH_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  return { excel_stopped: presentExcelStopped(stopped), from, to: stopped.lastOrderDay, rows, returns: await returnRows(db, stopped.lastOrderDay) };
}

/** One decision on one return of the review: { row } or { error, status } (404 not on the list, 409 Excel live). Only logged: see above. */
export async function decideExcelStopReturn(returnId, decision, userId, db = pool) {
  if (!REVIEW_DECISIONS.includes(decision)) return { status: 400, error: "decision must be in_excel or not_in_excel" };
  const stopped = await excelStopped(db);
  if (!stopped) return { status: 409, error: "Excel is not stopped: nothing to review" };
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT r.id FROM order_returns r WHERE r.id = $2 AND ${ELIGIBLE_RETURN_SQL} FOR UPDATE OF r`, [stopped.lastOrderDay, returnId]);
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return { status: 404, error: "This return is not on the review list" };
    }
    await client.query("INSERT INTO excel_stop_reviews (return_id, decision, decided_by) VALUES ($1, $2, $3)", [returnId, decision, userId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  const list = await returnRows(db, stopped.lastOrderDay);
  return { row: list.find((r) => r.id === Number(returnId)) ?? null };
}

/**
 * One decision on one order of the review. Returns the order's row of the list, or { error, status } (404: not on the list, 409: Excel is
 * live). Deciding the same again changes nothing but is logged.
 */
export async function decideExcelStopReview(orderId, decision, userId, db = pool) {
  if (!REVIEW_DECISIONS.includes(decision)) return { status: 400, error: "decision must be in_excel or not_in_excel" };
  const stopped = await excelStopped(db);
  if (!stopped) return { status: 409, error: "Excel is not stopped: nothing to review" };
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT o.id FROM orders o WHERE o.id = $2 AND ${ELIGIBLE_SQL} FOR UPDATE OF o`, [stopped.lastOrderDay, orderId]);
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return { status: 404, error: "This order is not on the review list" };
    }
    if (decision === "in_excel") {
      await client.query(`UPDATE orders o SET erp_matched_order_id = ${MARK_SQL}, not_in_excel_at = NULL WHERE o.id = $1 AND o.erp_matched_order_id IS NULL`, [orderId]);
    } else {
      await client.query(`UPDATE orders o SET erp_matched_order_id = NULL WHERE o.id = $1 AND o.erp_matched_order_id = ${MARK_SQL}`, [orderId]);
    }
    await client.query("INSERT INTO excel_stop_reviews (order_id, decision, decided_by) VALUES ($1, $2, $3)", [orderId, decision, userId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  const list = await excelStopReviewList(db);
  return { row: list.rows.find((r) => r.id === Number(orderId)) ?? null };
}
