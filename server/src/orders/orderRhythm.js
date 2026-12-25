// Per-customer ordering rhythm (migration 110): how many days a customer usually leaves between orders.
// Rebuilt inside every ERP sync (erpSync.js) right after the order lines are replaced; read by the customer
// list / map facts (reorder chip) and by customerReorder.js (reorder profile).
import { pool } from "../db/pool.js";
import { inLiveOrderWindowSql } from "../money/liveDebt.js";

// The customer counts as due for a reorder once the days since the last order reach the usual gap, and as
// late once they pass 1.5x the gap and a week more (the same limit that creates the automatic follow-up task).
export function reorderState(daysSince, gapDays) {
  if (!(gapDays >= 7 && gapDays <= 90) || daysSince == null || daysSince > 365) return null;
  if (daysSince > Math.max(gapDays * 1.5, gapDays + 7)) return "late";
  if (daysSince >= gapDays) return "due";
  return null;
}

// Excel stopped (plan X3): the app's own order days count too -- an app order not a draft, not cancelled, not matched to an Excel order (that
// one is an Excel line already) and inside the live debt's window (an older one is in the Excel already: liveDebt.js inLiveOrderWindowSql),
// on the day it was made (Yerevan), as REORDER_DAYS_SINCE_SQL below. Columns customer_id, order_date;
// `since` is a SQL date expression.
export const appOrderDaysSql = (since) => `SELECT o.customer_id, (o.created_at AT TIME ZONE 'Asia/Yerevan')::date AS order_date FROM orders o
   WHERE o.status <> 'draft' AND o.cancelled_at IS NULL AND o.erp_matched_order_id IS NULL AND o.created_at >= (${since})::timestamp AT TIME ZONE 'Asia/Yerevan'
     AND ${inLiveOrderWindowSql("o")}
   GROUP BY 1, 2`;

export async function refreshOrderRhythm(db = pool, { withAppOrders = false } = {}) {
  // a pool (the daily rebuild while the Excel is stopped): its own transaction, so a reader never sees the table empty; a client (the
  // Excel sync): the caller's transaction
  if (typeof db.release !== "function" && typeof db.connect === "function") {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await refreshOrderRhythm(client, { withAppOrders });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return;
  }
  // Excel stopped (plan X3, withAppOrders): the Excel's days + the app's order days of customers with an ERP id (the table is keyed by it)
  const appDays = withAppOrders
    ? `UNION
       SELECT c.erp_customer_id, a.order_date FROM (${appOrderDaysSql("(now() AT TIME ZONE 'Asia/Yerevan')::date - 400")}) a
         JOIN customers c ON c.id = a.customer_id WHERE NULLIF(btrim(c.erp_customer_id), '') IS NOT NULL AND c.erp_customer_id <> '10000'`
    : "";
  await db.query("DELETE FROM customer_order_rhythm");
  await db.query(
    `WITH days AS (
       SELECT erp_customer_id, order_date FROM erp_order_lines
       WHERE order_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date - 400 AND erp_customer_id <> '10000' AND COALESCE(revenue_amd, 0) > 0
       GROUP BY erp_customer_id, order_date
       ${appDays}
     ), gaps AS (
       SELECT erp_customer_id, order_date, order_date - LAG(order_date) OVER (PARTITION BY erp_customer_id ORDER BY order_date) AS gap FROM days
     )
     INSERT INTO customer_order_rhythm (erp_customer_id, last_order_date, order_days, median_gap_days)
     SELECT erp_customer_id, MAX(order_date), COUNT(*)::int,
            CASE WHEN COUNT(gap) >= 3 THEN ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY gap))::int END
     FROM gaps GROUP BY erp_customer_id`
  );
}

// SQL expressions for a query that joins `customer_order_rhythm rr ON rr.erp_customer_id = c.erp_customer_id`
// (alias c = customers): days since the last order (an app order newer than the synced history counts too)
// and the usual gap. NULL when there is no usable rhythm.
export const REORDER_DAYS_SINCE_SQL = `(CASE WHEN rr.median_gap_days IS NOT NULL THEN
    (now() AT TIME ZONE 'Asia/Yerevan')::date - GREATEST(rr.last_order_date,
      COALESCE((SELECT max((o.created_at AT TIME ZONE 'Asia/Yerevan')::date) FROM orders o WHERE o.customer_id = c.id AND o.status <> 'draft'), rr.last_order_date))
  END)`;
export const REORDER_COLUMNS = `rr.median_gap_days AS reorder_gap_days, ${REORDER_DAYS_SINCE_SQL} AS reorder_days_since`;
export const REORDER_JOIN = "LEFT JOIN customer_order_rhythm rr ON rr.erp_customer_id = c.erp_customer_id";

// Adds `reorder_state` ("due" | "late" | null) to rows selected with REORDER_COLUMNS and drops nothing.
export function withReorderState(row) {
  const days = row.reorder_days_since == null ? null : Number(row.reorder_days_since);
  const gap = row.reorder_gap_days == null ? null : Number(row.reorder_gap_days);
  row.reorder_state = row.checkin_for_all ? null : reorderState(days, gap);
  return row;
}
