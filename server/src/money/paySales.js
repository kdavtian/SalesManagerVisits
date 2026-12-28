// The rows pay and commission count once the Excel stopped (plan X2, owner decisions 2026-12-24). While the Excel is live nothing here is
// used: payroll.js reads the Excel's order lines and the Cashflow "Oil order" rows exactly as before.
//
// SALES (the "sales" basis):
//   - the Excel's order lines up to its last order day (app_settings.excel_last_order_day), as before;
//   - then the app's DELIVERED orders, recorded by the accountant or not yet (owner, 2026-12-28: pay and the team results showed 9M less than
//     the Sales screen, which counts every delivered order; recorded only until then), on their DELIVERY day (Yerevan): not cancelled,
//     not the internal stock account 10000, not held by the Excel (reports/appSales.js NOT_IN_EXCEL_SQL: a link to an Excel order still in
//     the workbook, or the "Already in Excel" answer), delivered after the Excel's last order day. The amount is the order's total; the rep is
//     the one holding the customer's channel on the delivery day (customer_channel_on). An order marked delivered late adds to its delivery
//     month (accepted: no month lock); one taken back from "delivered" or cancelled drops out.
//     Also a delivered order answered "Not in Excel" on the review card, on its own delivery day;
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
import { DELIVERED_ON, INTERNAL_STOCK_ACCOUNT, NOT_IN_EXCEL_SQL } from "../reports/appSales.js";
import { DONE_SQL } from "../orders/orderRecord.js";
import { EXCEL_LAST_ORDER_DAY_SQL, afterExcelLastOrderDaySql, afterExcelStopDaySql, afterExcelStopSql, returnNotBookedSql } from "../erp/excelStopped.js";

const YEREVAN_DAY = (col) => `((${col}) AT TIME ZONE 'Asia/Yerevan')::date`;

// Bounds of the days asked for ($1..$2) as moments.
const T0 = "($1::date::timestamp AT TIME ZONE 'Asia/Yerevan')";
const T1 = "(($2::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan')";
const RETURN_DAY = YEREVAN_DAY("COALESCE(r.decided_at, r.requested_at)");
// the newest answer of the one-off Excel-stopped review for an order (alias o): 'not_in_excel' = the Excel never got it (plan X1)
const REVIEW_OF_ORDER = "(SELECT x.decision FROM excel_stop_reviews x WHERE x.order_id = o.id ORDER BY x.id DESC LIMIT 1)";
const DECIDED_RETURN = "r.kind = 'return' AND r.status IN ('approved', 'done') AND r.credit_amd > 0";

// The app orders pay counts (alias po): id, customer_id, erp, amount, day, replacement_for_return_id. Delivered (recorded or not), not cancelled, not 10000,
// not held by the Excel, and delivered after the Excel's last order day -- or answered "Not in Excel" on the review card (then on its own
// delivery day, even before that day). Only what the asked days can need is read (review 5: the whole history slowed every call down):
// made before the end of the range, and delivered in it (a delivery is never later than the order's last change), or with a return
// decided in it, or the original of a replacement delivered in it. The delivery day is worked out once per order.
const PAY_ORDERS_SQL = `
  SELECT o.id, o.customer_id, NULLIF(btrim(c.erp_customer_id), '') AS erp, o.total_amd AS amount, d.day, o.replacement_for_return_id
    FROM orders o JOIN customers c ON c.id = o.customer_id
    CROSS JOIN LATERAL (SELECT ${YEREVAN_DAY(DELIVERED_ON)} AS day) d
   WHERE o.status IN ${DONE_SQL} AND o.cancelled_at IS NULL AND o.created_at < ${T1}
     AND (o.updated_at >= ${T0}
          OR o.id IN (SELECT r.order_id FROM order_returns r WHERE ${DECIDED_RETURN} AND COALESCE(r.decided_at, r.requested_at) >= ${T0} AND COALESCE(r.decided_at, r.requested_at) < ${T1})
          OR o.id IN (SELECT rr.order_id FROM orders x JOIN order_returns rr ON rr.id = x.replacement_for_return_id WHERE x.updated_at >= ${T0} AND x.created_at < ${T1}))
     AND COALESCE(btrim(c.erp_customer_id), '') <> '${INTERNAL_STOCK_ACCOUNT}'
     AND ${NOT_IN_EXCEL_SQL}
     AND (${afterExcelLastOrderDaySql("d.day")} OR ${REVIEW_OF_ORDER} = 'not_in_excel')`;

// A return (alias r) on a sale the Excel holds -- an order linked to the Excel or answered "Already in Excel", or delivered on or before
// the Excel's last order day and not answered "Not in Excel" -- decided after the stop and never booked in the Excel: the Excel's negative
// line will never come, so it comes off pay in its own month (the same returns money/liveDebt.js RETURNS_AFTER_STOP_SQL takes off the debt).
const EXCEL_SALE_RETURN_SQL = `(${DECIDED_RETURN} AND ${afterExcelStopSql("COALESCE(r.decided_at, r.requested_at)")} AND ${returnNotBookedSql("r")}
    AND EXISTS (SELECT 1 FROM orders o JOIN customers c ON c.id = o.customer_id
                 WHERE o.id = r.order_id AND o.status IN ('delivered', 'recorded') AND o.cancelled_at IS NULL
                   AND COALESCE(btrim(c.erp_customer_id), '') <> '${INTERNAL_STOCK_ACCOUNT}'
                   AND (NOT (${NOT_IN_EXCEL_SQL})
                        OR (NOT ${afterExcelLastOrderDaySql(YEREVAN_DAY(DELIVERED_ON))} AND ${REVIEW_OF_ORDER} IS DISTINCT FROM 'not_in_excel'))))`;

/** The "sales" rows while the Excel is stopped: (amount, rep, day, cust) between $1 and $2. */
export const PAY_SALES_SOURCE_SQL = `(
  WITH po AS MATERIALIZED (${PAY_ORDERS_SQL})
  SELECT * FROM (
    SELECT l.revenue_amd AS amount, l.sales_rep AS rep, l.order_date AS day, l.erp_customer_id AS cust
      FROM erp_order_lines l
     WHERE l.erp_customer_id <> '${INTERNAL_STOCK_ACCOUNT}' AND l.order_date <= ${EXCEL_LAST_ORDER_DAY_SQL} AND l.order_date BETWEEN $1 AND $2
    UNION ALL
    -- a replacement adds nothing while the original stands in full (appSales.js sameMoney): it counts when its return comes off pay
    -- (the original is counted here, or it is a return of an Excel sale above) or the Excel booked the return
    SELECT po.amount, customer_channel_on(po.customer_id, po.day), po.day, po.erp
      FROM po LEFT JOIN order_returns r ON r.id = po.replacement_for_return_id
     WHERE po.day BETWEEN $1 AND $2
       AND (po.replacement_for_return_id IS NULL OR r.id IS NULL OR NOT ${returnNotBookedSql("r")} OR r.order_id IN (SELECT id FROM po)
            OR ${EXCEL_SALE_RETURN_SQL})
    UNION ALL
    SELECT -r.credit_amd, customer_channel_on(r.customer_id, ${RETURN_DAY}), ${RETURN_DAY}, NULLIF(btrim(rc.erp_customer_id), '')
      FROM order_returns r JOIN customers rc ON rc.id = r.customer_id
     WHERE COALESCE(r.decided_at, r.requested_at) >= ${T0} AND COALESCE(r.decided_at, r.requested_at) < ${T1}
       AND ((${DECIDED_RETURN} AND r.order_id IN (SELECT id FROM po)) OR ${EXCEL_SALE_RETURN_SQL})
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

/** The source of one basis: live (Excel) or stopped. */
export const paySourceSql = (basis, stopped) =>
  basis === "collected" ? (stopped ? PAY_COLLECTED_SOURCE_SQL : LIVE_COLLECTED_SOURCE_SQL) : stopped ? PAY_SALES_SOURCE_SQL : LIVE_SALES_SOURCE_SQL;
