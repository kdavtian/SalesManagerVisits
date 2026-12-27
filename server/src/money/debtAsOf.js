// Debt as of a past day once the Excel has stopped (plan X5c-A, item 8). Before the stop "as of D" was the Excel's own history:
// balance0 + the Excel's orders up to D - its cashflow lines up to D (money/routes/debtBalances.js, reports.js customer-debt). After the
// stop that history ends on the Excel's last day, so every as-of day after it showed the Excel's last figure: no app delivery, no payment.
//
// From the stop's day on the as-of debt is the LIVE debt (liveDebt.js) with what happened after D undone -- the same pieces, nothing
// computed a second way, so as of today it IS the live debt for every customer:
//   - the app orders of the live debt delivered after D are left out;
//   - an order delivered by D counts its total less only the returns decided by D (a return decided later still owed on D);
//   - the payments of the live debt (customerPayments.js liveEntries: rep payments, bank / card, her Cashflow rows) dated after D are
//     not paid yet;
//   - a return the live debt takes off on its own (liveDebt.js RETURNS_AFTER_STOP_SQL: an order the Excel held) counts once decided by D.
// The Excel's debt and its orders stay as they are (the Excel stopped before D). Customers without an ERP id are included (Excel debt 0).
// Excel live, or D before the stop's day: null -- the callers keep their Excel history.
import { frozenOf, liveAdjustments, liveDebtOf, LIVE_APP_ORDERS_SQL, RETURNS_AFTER_STOP_SQL } from "./liveDebt.js";
import { excelLastPaymentDays, laterOfExcelDay, liveEntries, paidParts, paymentHistory } from "./customerPayments.js";
import { loadOrdersNewestFirst } from "./debtAging.js";
import { excelStopped } from "../erp/excelStopped.js";
import { yerevanToday } from "../utils/yerevanDate.js";

const YEREVAN_DAY = (col) => `to_char((${col} AT TIME ZONE 'Asia/Yerevan')::date, 'YYYY-MM-DD')`;
// the decided returns of the live debt's app orders, each with its day (LIVE_APP_ORDERS_SQL `returned` is their undated sum)
const ORDER_RETURNS_SQL = `SELECT r.order_id, r.credit_amd::float8 AS credit, ${YEREVAN_DAY("COALESCE(r.decided_at, r.requested_at)")} AS day
  FROM order_returns r WHERE r.order_id = ANY($1::int[]) AND r.kind = 'return' AND r.status IN ('approved', 'done')`;
// the returns the live debt takes off on their own, with their day ($1 customer ids; also creditLimitSuggest.js)
export const RETURNS_AFTER_STOP_DATED_SQL = `SELECT a.customer_id, a.id, a.credit, ${YEREVAN_DAY("COALESCE(r.decided_at, r.requested_at)")} AS day
  FROM (${RETURNS_AFTER_STOP_SQL}) a JOIN order_returns r ON r.id = a.id`;

/** The stop when `asOf` (YYYY-MM-DD) is on or after the Excel stop's day, else null (Excel live, or a day the Excel's history answers). */
// (from the stop's DAY on, the stop day itself included: the Excel's last workbook holds that day's lines, the live debt holds the rest)
export async function stopForAsOf(db, asOf) {
  if (!asOf) return null;
  const stop = await excelStopped(db);
  return stop && String(asOf) >= stop.day ? stop : null;
}

// One customer's liveAdjustments entry as of D: the app orders delivered by D (returns decided by D), the payments dated by D, the returns
// decided by D. The same shape, so liveDebtOf and every reader of an entry work unchanged.
function entryAsOf(entry, { orders, returnsOf, afterStop, asOf }) {
  const out = { orders: [], orders_amd: 0, payments_amd: 0, payments_count: 0 };
  for (const o of orders) {
    if (o.date > asOf) continue;
    const returned = (returnsOf.get(o.id) ?? []).filter((r) => r.day <= asOf).reduce((s, r) => s + r.credit, 0);
    const net = Math.max(0, Math.round(o.total - returned));
    if (net === 0) continue;
    // the order's own payment term (the Excel is stopped: liveDebt.js liveAdjustments)
    const term = o.term_days != null ? { term_days: Number(o.term_days) } : {};
    out.orders.push({ order_id: `app-${o.id}`, app_order_id: o.id, code: o.order_code, date: o.date, total: net, ...term, ...(returned > 0 ? { gross_total: Math.round(o.total), returned: Math.round(returned) } : {}) });
    out.orders_amd += net;
  }
  // each piece on the day it was paid (review of X5c-A L1, Codex on #851: one row may hold payments of several days)
  for (const e of liveEntries(entry)) {
    for (const p of paidParts(e)) {
      if (p.day > asOf) continue;
      out.payments_amd += p.amount;
      out.payments_count += p.count;
    }
  }
  const returns = afterStop.filter((r) => r.day <= asOf).reduce((s, r) => s + Math.round(r.credit), 0);
  if (returns) out.returns_amd = returns;
  return out;
}

/**
 * Debt as of `asOf` once the Excel stopped, for many customers in one go. rows: [{ id, erp_customer_id, debt_amd (Excel, null = none),
 * credit_term_days }]. Map(id -> { live (liveDebtOf's result as of D: debt, advance, aging on D), adj (the liveAdjustments entry as of
 * D), last_payment ({ date, amount } of the newest confirmed payment by D, or null) }). The frozen credit is taken off as on the live list
 * (review of X5c-A, M1: a freeze has no date, so every day nets it, and as of today equals the live list's net figure).
 * null when the day is not after the stop (stopForAsOf).
 */
export async function debtAsOfMap(db, rows, asOf, { today = yerevanToday() } = {}) {
  if (!(await stopForAsOf(db, asOf))) return null;
  const out = new Map();
  const ids = [...new Set(rows.map((r) => Number(r.id)).filter(Number.isInteger))];
  if (!ids.length) return out;
  // as of today (or a later day) nothing is undone: the live debt itself
  const cut = String(asOf) < today;
  const [adj, { rows: orders }, { rows: afterStop }] = await Promise.all([
    liveAdjustments(db, ids),
    cut ? db.query(LIVE_APP_ORDERS_SQL, [ids]) : { rows: [] },
    cut ? db.query(RETURNS_AFTER_STOP_DATED_SQL, [ids]) : { rows: [] },
  ]);
  const stop = await stopForAsOf(db, asOf);
  const [history, { rows: returns }, frozen, excelDays] = await Promise.all([
    paymentHistory(db, ids, { adj }),
    orders.length ? db.query(ORDER_RETURNS_SQL, [orders.map((o) => o.id)]) : { rows: [] },
    frozenOf(db, ids),
    excelLastPaymentDays(db, rows.map((r) => r.erp_customer_id), stop.day),
  ]);
  const returnsOf = new Map();
  for (const r of returns) returnsOf.set(r.order_id, [...(returnsOf.get(r.order_id) ?? []), r]);
  const ordersOf = new Map();
  for (const o of orders) ordersOf.set(o.customer_id, [...(ordersOf.get(o.customer_id) ?? []), o]);
  const afterStopOf = new Map();
  for (const r of afterStop) afterStopOf.set(r.customer_id, [...(afterStopOf.get(r.customer_id) ?? []), r]);

  const adjAsOf = new Map(
    ids.map((id) => [id, cut ? entryAsOf(adj.get(id), { orders: ordersOf.get(id) ?? [], returnsOf, afterStop: afterStopOf.get(id) ?? [], asOf }) : adj.get(id)])
  );
  // the Excel's orders for the aging, only of the customers who owe something on D (as liveDebtMap)
  const owing = rows.filter((r) => {
    const a = adjAsOf.get(Number(r.id));
    return Math.round(Number(r.debt_amd) || 0) + (a?.orders_amd ?? 0) - (a?.payments_amd ?? 0) - (a?.returns_amd ?? 0) > 0;
  });
  const excelOrders = await loadOrdersNewestFirst(db, owing.map((r) => r.erp_customer_id), { asOf });
  for (const r of rows) {
    const id = Number(r.id);
    const a = adjAsOf.get(id);
    const live = liveDebtOf({ excelDebt: r.debt_amd ?? 0, excelOrders: excelOrders.get(r.erp_customer_id) ?? [], adj: a, today: String(asOf), termDays: r.credit_term_days ?? 45, frozenAmd: frozen.get(id) ?? 0 });
    // the newest day money was paid by D (its amount: what was paid that day in that entry)
    const last = (history.get(id) ?? []).filter((e) => e.confirmed).flatMap((e) => paidParts(e)).filter((p) => p.day <= asOf && p.amount > 0)
      .map((p) => ({ date: p.day, amount: p.amount })).sort((x, y) => y.date.localeCompare(x.date))[0] ?? null;
    out.set(id, { live, adj: a, last_payment: laterOfExcelDay(last, excelDays.get(r.erp_customer_id)) });
  }
  return out;
}
