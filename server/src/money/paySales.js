// The rows pay and commission count once the Excel stopped (plan X2, owner decisions 2026-12-24). While the Excel is live nothing here is
// used: payroll.js reads the Excel's order lines and the Cashflow "Oil order" rows exactly as before.
//
// SALES (the "sales" basis):
//   - the Excel's order lines up to its last order day (app_settings.excel_last_order_day), as before;
//   - then the app's orders with status RECORDED (the accountant checked and booked them; owner, 2026-12-28: every sales figure of the app
//     counts exactly these rows, reports/recordedSales.js), on their DELIVERY day (Yerevan): not cancelled,
//     not the internal stock account 10000, not held by the Excel (reports/appSales.js NOT_IN_EXCEL_SQL: a link to an Excel order still in
//     the workbook, or the "Already in Excel" answer), delivered after the Excel's last order day. The amount is the order's total; the rep is
//     the one holding the customer's channel on the delivery day (customer_channel_on). An order recorded late adds to its delivery month
//     (accepted: no month lock); an order taken back to "delivered" drops out until it is recorded again;
//     Also a recorded order answered "Not in Excel" on the review card, on its own delivery day;
//     Which orders the Excel already holds unlinked is the Sales screen's own matching (appSales.js pairAlike, its "to check" list): the
//     Excel's line is the sale, so such an order adds nothing here either (`twins`). With it, the recorded orders delivered from APP_SALES_FROM to
//     the Excel's last order day count too;
//   - their decided returns (approved / done, with a credit) come off in the RETURN's month (decided day, Yerevan), like the Excel's
//     negative lines: a month already paid never changes because of a later return. The rep: the customer's channel on that day. So does a
//     return decided after the stop on a sale the Excel holds (its negative line will never come);
//   - a replacement order adds nothing while the original sale stands in full (the same rule as appSales.js sameMoney): it counts only when
//     its return comes off here, or the return was booked in the Excel.
// COLLECTED (the "collected" basis): the Cashflow "Oil order" rows, cash and bank / card alike (owner: the accountant's Cashflow is the only
//   source; a rep's approved payment writes its row there, paymentCashRow.js, so the payment itself is never counted). A row with no Sales
//   Rep (a bank statement line, an auto row of a customer without a channel) dated after the stop day is credited to the customer's channel on
//   the row's day, through the row's customer (customer_id, else its ERP id).
//
// Every source gives the columns amount, rep, day, cust (the ERP id, for "a client given by name") and is filtered to $1..$2 (days).
// OFFSET 0 keeps the derived table from being folded into the caller's query, so customer_channel_on runs once per row, not once per use.
import { APP_SALES_FROM, DELIVERED_ON, INTERNAL_STOCK_ACCOUNT, NOT_IN_EXCEL_SQL, appSales } from "../reports/appSales.js";
import { pool } from "../db/pool.js";
import { DONE_SQL } from "../orders/orderRecord.js";
import { EXCEL_LAST_ORDER_DAY_SQL, afterExcelLastOrderDaySql, afterExcelStopDaySql, afterExcelStopSql, excelStopped, returnNotBookedSql } from "../erp/excelStopped.js";

const YEREVAN_DAY = (col) => `((${col}) AT TIME ZONE 'Asia/Yerevan')::date`;

// Bounds of the days asked for ($1..$2) as moments.
const T0 = "($1::date::timestamp AT TIME ZONE 'Asia/Yerevan')";
const T1 = "(($2::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan')";
const RETURN_DAY = YEREVAN_DAY("COALESCE(r.decided_at, r.requested_at)");
// the newest answer of the one-off Excel-stopped review for an order (alias o): 'not_in_excel' = the Excel never got it (plan X1)
const REVIEW_OF_ORDER = "(SELECT x.decision FROM excel_stop_reviews x WHERE x.order_id = o.id ORDER BY x.id DESC LIMIT 1)";
// The app orders the Excel holds unlinked, as the Sales screen's matching finds them (appSales.js pairAlike), judged as they were sold: a return
// never changes the answer. One a person answered "Not in Excel" is never one. { ids: written into the SQL as integers, to_check: the rows for a
// person to link or correct }. Calls made at the same time share one run; a request that needs it several times reads it once and passes it on.
let running = null;
async function readTwins(db) {
  const [{ excel_held, to_check }, stop] = await Promise.all([appSales({ from: APP_SALES_FROM, to: "9999-12-31" }, db, { asSold: true }), excelStopped(db)]);
  // an Excel line dated after the Excel's last order day is not counted here, so it cannot stand for the order
  const ids = excel_held.filter((o) => !stop?.lastOrderDay || o.date <= stop.lastOrderDay).map((o) => Number(o.id)).filter(Number.isInteger);
  const held = new Set(ids);
  return { ids, to_check: to_check.filter((o) => held.has(o.id)) };
}
export function excelTwins(db = pool) {
  if (db !== pool) return readTwins(db);
  running ??= readTwins(db).finally(() => (running = null));
  return running;
}
export const excelTwinIds = async (db = pool) => (await excelTwins(db)).ids;
const isTwin = (twins) => (twins.length ? `o.id = ANY(ARRAY[${twins.join(",")}]::int[])` : "false");
const DECIDED_RETURN = "r.kind = 'return' AND r.status IN ('approved', 'done') AND r.credit_amd > 0";

// The app orders pay counts (alias po): id, customer_id, erp, amount, day, replacement_for_return_id. Delivered or recorded (appRowsSql counts the recorded ones), not cancelled, not 10000,
// not held by the Excel, and delivered after the Excel's last order day -- or answered "Not in Excel" on the review card (then on its own
// delivery day, even before that day). Only what the asked days can need is read (review 5: the whole history slowed every call down):
// made before the end of the range, and delivered in it (a delivery is never later than the order's last change), or with a return
// decided in it, or the original of a replacement delivered in it. The delivery day is worked out once per order.
const payOrdersSql = (twins) => `
  SELECT o.id, o.status, o.customer_id, NULLIF(btrim(c.erp_customer_id), '') AS erp, o.total_amd AS amount, d.day, o.replacement_for_return_id
    FROM orders o JOIN customers c ON c.id = o.customer_id
    CROSS JOIN LATERAL (SELECT ${YEREVAN_DAY(DELIVERED_ON)} AS day) d
   WHERE o.status IN ${DONE_SQL} AND o.cancelled_at IS NULL AND o.created_at < ${T1}
     AND (o.updated_at >= ${T0}
          OR o.id IN (SELECT r.order_id FROM order_returns r WHERE ${DECIDED_RETURN} AND COALESCE(r.decided_at, r.requested_at) >= ${T0} AND COALESCE(r.decided_at, r.requested_at) < ${T1})
          OR o.id IN (SELECT rr.order_id FROM orders x JOIN order_returns rr ON rr.id = x.replacement_for_return_id WHERE x.updated_at >= ${T0} AND x.created_at < ${T1}))
     AND COALESCE(btrim(c.erp_customer_id), '') <> '${INTERNAL_STOCK_ACCOUNT}'
     AND ${NOT_IN_EXCEL_SQL}
     AND (o.status = 'recorded' OR d.day >= DATE '${APP_SALES_FROM}')
     AND NOT (${isTwin(twins)})
     AND (${afterExcelLastOrderDaySql("d.day")} OR d.day >= DATE '${APP_SALES_FROM}' OR ${REVIEW_OF_ORDER} = 'not_in_excel')`;

// A return (alias r) on a sale the Excel holds -- an order linked to the Excel, matched to it or answered "Already in Excel", or delivered before
// APP_SALES_FROM and not answered "Not in Excel" (a later unmatched one is the app's: its return comes off only once it is recorded) -- decided after the stop and never booked in the Excel: the Excel's negative
// line will never come, so it comes off pay in its own month (the same returns money/liveDebt.js RETURNS_AFTER_STOP_SQL takes off the debt).
const excelSaleReturnSql = (twins) => `(${DECIDED_RETURN} AND ${afterExcelStopSql("COALESCE(r.decided_at, r.requested_at)")} AND ${returnNotBookedSql("r")}
    AND EXISTS (SELECT 1 FROM orders o JOIN customers c ON c.id = o.customer_id
                 WHERE o.id = r.order_id AND o.status IN ('delivered', 'recorded') AND o.cancelled_at IS NULL
                   AND COALESCE(btrim(c.erp_customer_id), '') <> '${INTERNAL_STOCK_ACCOUNT}'
                   AND (NOT (${NOT_IN_EXCEL_SQL}) OR ${isTwin(twins)}
                        OR (NOT ${afterExcelLastOrderDaySql(YEREVAN_DAY(DELIVERED_ON))} AND ${YEREVAN_DAY(DELIVERED_ON)} < DATE '${APP_SALES_FROM}' AND ${REVIEW_OF_ORDER} IS DISTINCT FROM 'not_in_excel'))))`;

// A replacement (po, its return r) adds nothing while the original stands in full (appSales.js sameMoney): it counts when its return comes off
// pay (the original is an app sale, dn: recorded or still waiting -- then the replacement is the goods the customer has -- or it is a return of an
// Excel sale) or the Excel booked the return.
const countsSql = (twins) => `(po.replacement_for_return_id IS NULL OR r.id IS NULL OR NOT ${returnNotBookedSql("r")} OR r.order_id IN (SELECT id FROM dn)
            OR ${excelSaleReturnSql(twins)})`;

/**
 * The app's rows of the sales between $1 and $2 while the Excel is stopped: id (the order), return_id, waiting, customer_id, amount, rep, day,
 * cust. The recorded orders, and their returns with a minus. `waiting: true` adds the delivered orders not recorded yet (waiting = true,
 * less their returns so far; never part of a sum of sales). twins = (excelTwins()).ids.
 */
export const appRowsSql = (twins, { waiting = false } = {}) => `(
  WITH dn AS MATERIALIZED (${payOrdersSql(twins)}),
  po AS MATERIALIZED (SELECT * FROM dn WHERE status = 'recorded')
  SELECT * FROM (
    SELECT po.id, NULL::int AS return_id, false AS waiting, po.customer_id, po.amount, customer_channel_on(po.customer_id, po.day) AS rep, po.day, po.erp AS cust
      FROM po LEFT JOIN order_returns r ON r.id = po.replacement_for_return_id
     WHERE po.day BETWEEN $1 AND $2
       AND ${countsSql(twins)}
    UNION ALL
    SELECT r.order_id, r.id, false, r.customer_id, -r.credit_amd, customer_channel_on(r.customer_id, ${RETURN_DAY}), ${RETURN_DAY}, NULLIF(btrim(rc.erp_customer_id), '')
      FROM order_returns r JOIN customers rc ON rc.id = r.customer_id
     WHERE COALESCE(r.decided_at, r.requested_at) >= ${T0} AND COALESCE(r.decided_at, r.requested_at) < ${T1}
       AND ((${DECIDED_RETURN} AND r.order_id IN (SELECT id FROM po)) OR ${excelSaleReturnSql(twins)})${waiting ? `
    UNION ALL
    SELECT po.id, NULL::int, true, po.customer_id,
           GREATEST(po.amount - COALESCE((SELECT SUM(x.credit_amd) FROM order_returns x WHERE x.order_id = po.id AND x.kind = 'return' AND x.status IN ('approved', 'done')), 0), 0),
           customer_channel_on(po.customer_id, po.day), po.day, po.erp
      FROM dn po LEFT JOIN order_returns r ON r.id = po.replacement_for_return_id
     WHERE po.status = 'delivered' AND po.day BETWEEN $1 AND $2 AND ${countsSql(twins)}` : ""}
  ) s OFFSET 0)`;

/** The "sales" rows while the Excel is stopped: (amount, rep, day, cust) between $1 and $2: the Excel's lines up to its last order day + appRowsSql. */
export const paySalesSourceSql = (twins) => `(
  SELECT * FROM (
    SELECT l.revenue_amd AS amount, l.sales_rep AS rep, l.order_date AS day, l.erp_customer_id AS cust
      FROM erp_order_lines l
     WHERE l.erp_customer_id <> '${INTERNAL_STOCK_ACCOUNT}' AND l.order_date <= ${EXCEL_LAST_ORDER_DAY_SQL} AND l.order_date BETWEEN $1 AND $2
    UNION ALL
    SELECT a.amount, a.rep, a.day, a.cust FROM ${appRowsSql(twins)} a
  ) s OFFSET 0)`;

// The rep of a Cashflow row (alias e): its Sales Rep, else -- after the stop day -- the customer's channel on the row's day.
const ROW_REP_SQL = `CASE WHEN btrim(COALESCE(e.sales_rep, '')) = '' AND ${afterExcelStopDaySql("e.entry_date")}
    THEN customer_channel_on(COALESCE(e.customer_id, (SELECT cu.id FROM customers cu WHERE btrim(cu.erp_customer_id) = btrim(e.erp_customer_id) ORDER BY cu.id LIMIT 1)), e.entry_date)
    ELSE e.sales_rep END`;

/** The "collected" rows while the Excel is stopped: (amount, rep, day, cust) between $1 and $2. */
export const PAY_COLLECTED_SOURCE_SQL = `(
  SELECT e.amount_amd AS amount, ${ROW_REP_SQL} AS rep, e.entry_date AS day, e.erp_customer_id AS cust
    FROM cash_entries e JOIN cash_categories c ON c.id = e.category_id
   WHERE lower(c.name) = 'oil order' AND e.entry_date BETWEEN $1 AND $2 OFFSET 0)`;

/** The same sources while the Excel is live: exactly the rows payroll.js always read. */
export const LIVE_SALES_SOURCE_SQL = `(SELECT l.revenue_amd AS amount, l.sales_rep AS rep, l.order_date AS day, l.erp_customer_id AS cust
    FROM erp_order_lines l WHERE l.erp_customer_id <> '${INTERNAL_STOCK_ACCOUNT}' AND l.order_date BETWEEN $1 AND $2)`;
export const LIVE_COLLECTED_SOURCE_SQL = `(SELECT e.amount_amd AS amount, e.sales_rep AS rep, e.entry_date AS day, e.erp_customer_id AS cust
    FROM cash_entries e JOIN cash_categories c ON c.id = e.category_id WHERE lower(c.name) = 'oil order' AND e.entry_date BETWEEN $1 AND $2)`;

/** The source of one basis: live (Excel) or stopped (twins = excelTwinIds(), needed for "sales" only). */
export const paySourceSql = (basis, stopped, twins = []) =>
  basis === "collected" ? (stopped ? PAY_COLLECTED_SOURCE_SQL : LIVE_COLLECTED_SOURCE_SQL) : stopped ? paySalesSourceSql(twins) : LIVE_SALES_SOURCE_SQL;
