// Operations control > Legacy balances: old / hard debt, with management's decision per account (moved out of
// reports/routes/opsControl.js, plan X5c-A). A candidate = open debt that is mostly the opening balance, never paid, or whose oldest unpaid
// invoice is over 180 days old. Sorted by debt; the amount owed is the LIVE debt (release 5).
// Excel stopped (plan X5c-A): the last payment is the one payment history's newest confirmed payment (customerPayments.js lastPayments: her
// Cashflow rows, bank / card, rep payments, the Excel's lines up to the stop) -- the Excel's last_payment_date stopped on 9 Dec, so every
// customer who paid since looked "not paid for N days" or "never paid" -- and "still buying" / "ever ordered" count the app's DELIVERED
// sales too (reports/appSales.js through appSaleLines). Excel live: exactly as before.
import { DEBT_AGE_LATERAL, debtAgeDaysSql } from "./debtAge.js";
import { liveDebtMap } from "./liveDebt.js";
import { lastPayments, shiftDay } from "./customerPayments.js";
import { excelStopped } from "../erp/excelStopped.js";
import { appSaleLines } from "../reports/appSaleLines.js";
import { APP_SALES_FROM } from "../reports/appSales.js";

const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/** { total_amd, undecided_count, undecided_amd, items } as of `today` (YYYY-MM-DD). */
export async function legacyBalances(db, today) {
  const stopped = await excelStopped(db);
  const { rows } = await db.query(
    `SELECT c.id AS customer_id, c.erp_customer_id, COALESCE(c.credit_term_days, 45) AS credit_term_days, COALESCE(c.name, erp.customer_name) AS name, c.sales_channel, u.name AS rep_name,
            erp.debt_amd::float8 AS debt_amd, COALESCE(erp.balance0_amd, 0)::float8 AS balance0_amd,
            to_char(erp.last_payment_date, 'YYYY-MM-DD') AS last_payment_date, erp.days_since_payment,
            ${debtAgeDaysSql("$1::date")} AS oldest_unpaid_days,
            EXISTS (SELECT 1 FROM erp_order_lines l WHERE l.erp_customer_id = c.erp_customer_id) AS ever_ordered,
            COALESCE((SELECT SUM(l.revenue_amd) FROM erp_order_lines l WHERE l.erp_customer_id = c.erp_customer_id AND l.order_date >= $1::date - 90), 0)::float8 AS sales_90d_amd,
            d.decision, d.note, to_char(d.decided_at, 'YYYY-MM-DD') AS decided_on, du.name AS decided_by_name
     FROM customers c
     JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     ${DEBT_AGE_LATERAL}
     LEFT JOIN users u ON u.id = c.assigned_manager_id
     LEFT JOIN debt_decisions d ON d.customer_id = c.id
     LEFT JOIN users du ON du.id = d.decided_by
     WHERE erp.debt_amd > 0
       AND (erp.last_payment_date IS NULL OR COALESCE(erp.balance0_amd, 0) >= erp.debt_amd * 0.5 OR ${debtAgeDaysSql("$1::date")} > 180)
     ORDER BY erp.debt_amd DESC
     LIMIT 300`,
    [today]
  );
  // (Excel stopped: the SQL above is a superset -- "never paid" by the Excel; refined below by the one payment history)
  let candidates = rows;
  if (stopped && rows.length) {
    const ids = rows.map((r) => r.customer_id);
    const [last, app] = await Promise.all([lastPayments(db, ids), appSaleLines({ from: APP_SALES_FROM, to: today }, db, { withLines: false, basis: "delivered" })]);
    const since90 = shiftDay(today, -90);
    const appAll = new Map();
    const app90 = new Map();
    for (const o of app?.orders ?? []) {
      appAll.set(o.customer_id, (appAll.get(o.customer_id) ?? 0) + o.amount);
      if (o.date >= since90) app90.set(o.customer_id, (app90.get(o.customer_id) ?? 0) + o.amount);
    }
    candidates = rows
      .map((r) => {
        const p = last.get(r.customer_id) ?? null;
        return {
          ...r,
          last_payment_date: p?.date ?? null,
          days_since_payment: p ? daysBetween(p.date, today) : null,
          ever_ordered: r.ever_ordered || appAll.has(r.customer_id),
          sales_90d_amd: r.sales_90d_amd + (app90.get(r.customer_id) ?? 0),
        };
      })
      .filter((r) => r.last_payment_date === null || r.balance0_amd >= r.debt_amd * 0.5 || Number(r.oldest_unpaid_days) > 180);
  }
  // the amount owed is the LIVE debt (release 5): an app / bank payment the Excel does not have yet already lowered it; a customer it
  // paid off leaves the list (which accounts are "legacy" is still judged on the Excel history above)
  const live = await liveDebtMap(db, candidates.map((r) => ({ id: r.customer_id, erp_customer_id: r.erp_customer_id, debt_amd: r.debt_amd, credit_term_days: r.credit_term_days })), today);
  const items = candidates
    .map((r) => ({
      ...r,
      excel_debt_amd: Math.round(r.debt_amd),
      debt_amd: Math.round(live.get(r.customer_id)?.debt_amd ?? r.debt_amd),
      balance0_amd: Math.round(r.balance0_amd),
      sales_90d_amd: Math.round(r.sales_90d_amd),
      never_paid: r.last_payment_date === null,
      still_buying: r.sales_90d_amd > 0,
    }))
    .filter((r) => r.debt_amd > 0);
  const undecided = items.filter((r) => !r.decision);
  return {
    total_amd: items.reduce((s, r) => s + r.debt_amd, 0),
    undecided_count: undecided.length,
    undecided_amd: undecided.reduce((s, r) => s + r.debt_amd, 0),
    items,
  };
}
