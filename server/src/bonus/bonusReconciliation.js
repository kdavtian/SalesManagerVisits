// Periodic reconciliation sweep for the Bonuses module, run hourly by the
// background job scheduler (jobs/index.js). This is the safety net behind whatever
// direct route-level hooks a later phase adds: every ingest*() function in
// bonusSourceIngest.js is idempotent, so re-sweeping a window that's mostly
// already processed is always a cheap no-op, never a duplicate award --
// which is what makes it safe to also be the *only* path (no route hooks
// wired yet in this phase) without risking double-crediting once route
// hooks are added later.
//
// Every query below is scoped to "rows in the lookback window that this
// module hasn't recorded a decision for yet" so a steady-state sweep only
// touches genuinely new activity, not the whole table.
import { pool } from "../db/pool.js";
import { APP_SALES_FROM } from "../reports/appSales.js";
import { getBonusesEnabled } from "./bonusSettings.js";
import {
  ingestVisitContribution,
  ingestCollectionContribution,
  ingestOrderDelivery,
  ingestOfficeAttendance,
  takeBackSourcePoints,
} from "./bonusSourceIngest.js";


// Generous overlap with the sweep interval so a checkin/payment that syncs
// late from an offline device, or a payment approved well after it was
// created, is never missed by a boundary that only looked at "since the
// last sweep."
const DEFAULT_LOOKBACK_HOURS = 48;

// one item that fails (deleted between the list and its turn, a lock timeout) is logged and skipped; the rest of the sweep runs
async function eachSafely(rows, label, fn) {
  let done = 0;
  for (const { id } of rows) {
    try {
      await fn(id);
      done += 1;
    } catch (err) {
      console.error(`bonus reconciliation: ${label} ${id} failed:`, err.message);
    }
  }
  return done;
}

export async function runReconciliationSweep({ lookbackHours = DEFAULT_LOOKBACK_HOURS } = {}) {
  if (!(await getBonusesEnabled())) return { checkinsVisits: 0, checkinsAttendance: 0, payments: 0, orders: 0, takenBack: 0 };

  const since = new Date(Date.now() - lookbackHours * 60 * 60 * 1000);
  // take-backs first: a failing ingest below can never skip them
  const takenBack = await takeBackStalePoints();

  const { rows: visitCheckins } = await pool.query(
    `SELECT c.id FROM checkins c
     LEFT JOIN bonus_source_contributions sc ON sc.source_table = 'checkin' AND sc.source_id = c.id
     WHERE c.created_at >= $1 AND sc.id IS NULL
       AND NOT EXISTS (SELECT 1 FROM customers oc WHERE oc.id = c.customer_id AND oc.checkin_for_all)`,
    [since]
  );
  await eachSafely(visitCheckins, "checkin", ingestVisitContribution);

  // Scoped to checkins at the configured office customer specifically --
  // ingestOfficeAttendance() never writes a bonus_attendance_records row
  // for a checkin at any other customer (there's no "arrival attempt" to
  // log), so an unscoped version of this query would find the exact same
  // non-office checkins "still unprocessed" on every sweep, forever.
  const { rows: attendanceCheckins } = await pool.query(
    `SELECT c.id FROM checkins c
     JOIN customers cu ON cu.id = c.customer_id
     LEFT JOIN bonus_attendance_records ar ON ar.checkin_id = c.id
     WHERE c.created_at >= $1 AND ar.id IS NULL
       AND cu.erp_customer_id = (SELECT bonus_office_erp_customer_id FROM app_settings WHERE id = 1)`,
    [since]
  );
  await eachSafely(attendanceCheckins, "attendance", ingestOfficeAttendance);

  const { rows: payments } = await pool.query(
    `SELECT p.id FROM payments p
     LEFT JOIN bonus_source_contributions sc ON sc.source_table = 'payment' AND sc.source_id = p.id
     WHERE p.status = 'approved' AND p.approved_at >= $1 AND (sc.id IS NULL OR sc.status = 'reversed')`,
    [since]
  );
  await eachSafely(payments, "payment", ingestCollectionContribution);

  // recorded lately, however long ago it was delivered -- but not the old orders the app never counted (delivered before APP_SALES_FROM)
  const { rows: orders } = await pool.query(
    `SELECT DISTINCT o.id FROM orders o
     JOIN order_status_history h ON h.order_id = o.id AND h.new_status = 'recorded'
     LEFT JOIN bonus_source_contributions sc ON sc.source_table = 'order' AND sc.source_id = o.id
     WHERE h.changed_at >= $1 AND (sc.id IS NULL OR sc.status = 'reversed') AND o.status = 'recorded'
       AND EXISTS (SELECT 1 FROM order_status_history d WHERE d.order_id = o.id AND d.new_status = 'delivered' AND d.old_status IS DISTINCT FROM 'recorded'
                     AND (d.changed_at AT TIME ZONE 'Asia/Yerevan')::date >= DATE '${APP_SALES_FROM}')`,
    [since]
  );
  await eachSafely(orders, "order", ingestOrderDelivery);

  return {
    checkinsVisits: visitCheckins.length,
    checkinsAttendance: attendanceCheckins.length,
    payments: payments.length,
    orders: orders.length,
    takenBack,
  };
}

// Plan 1.7 safety net: points still standing for a payment that is no longer approved (sent back to pending, deleted) or an order
// that no longer earns its delivery point (cancelled = back to draft, returned in full, deleted). The routes take them back at once;
// this catches a missed or failed call. Not limited to the lookback window: the set is small (live contributions only). `userIds`
// narrows it to some reps (tests share one database). Returns how many were actually taken back.
export async function takeBackStalePoints({ userIds = null } = {}) {
  const userFilter = userIds ? "AND eu.user_id = ANY($1)" : "";
  const params = userIds ? [userIds] : [];
  const { rows: stalePayments } = await pool.query(
    `SELECT sc.source_id AS id FROM bonus_source_contributions sc
     JOIN bonus_earning_units eu ON eu.id = sc.earning_unit_id
     LEFT JOIN payments p ON p.id = sc.source_id
     WHERE sc.source_table = 'payment' AND sc.status = 'confirmed' AND (p.id IS NULL OR p.status <> 'approved') ${userFilter}`,
    params
  );
  let taken = 0;
  for (const { id } of stalePayments) {
    const r = await takeBackSourcePoints("payment", id, { reason: "Payment no longer approved" });
    if (r?.contribution && !r.alreadyReversed) taken += 1;
  }

  const { rows: staleOrders } = await pool.query(
    `SELECT sc.source_id AS id FROM bonus_source_contributions sc
     JOIN bonus_earning_units eu ON eu.id = sc.earning_unit_id
     LEFT JOIN orders o ON o.id = sc.source_id
     WHERE sc.source_table = 'order' AND sc.status = 'confirmed' ${userFilter}
       AND (o.id IS NULL OR o.status NOT IN ('delivered', 'recorded')
            OR (COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = o.id), 0) > 0
                AND COALESCE((SELECT SUM(ri.quantity) FROM order_return_items ri JOIN order_returns r ON r.id = ri.return_id
                               WHERE r.order_id = o.id AND r.kind = 'return' AND r.status IN ('approved', 'done')), 0)
                    >= (SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = o.id)))`,
    params
  );
  for (const { id } of staleOrders) {
    const r = await takeBackSourcePoints("order", id, { reason: "Order cancelled or returned" });
    if (r?.contribution && !r.alreadyReversed) taken += 1;
  }
  return taken;
}
