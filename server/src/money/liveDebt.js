// The live debt (payments redesign, release 3c, owner 2026-11-02: "everywhere, show the gap"): what the customer owes now =
//   the Excel debt + the app's delivered orders the Excel does not have yet - the app's payments the Excel does not have yet
//   (rep / office cash, bank and card payments, and the accountant's customer rows on the Cashflow screen: loadLedgerPayments).
// The orders: the same rule the signed acts print as "previous debt" (orders/signedActs.js balanceBeforeVisit): an app order older than two
// weeks before the Excel's latest order and still unmatched is taken as already in the Excel. The payments: the Debt balances rule (below):
// an app payment of the last 60 days the Excel does not hold yet -- since the payments v2 cutover by the books track (one Excel row may book
// several payments or the reverse), before it by the old rule (an Excel cashflow line of the same amount within 5 days, one line per
// payment). The one decision is paymentExcelMatch.js excelStateOf.
// A payment pays the customer's OLDEST unpaid orders first (owner's answer 3), Excel and app orders alike (debtAging.js allocateFifo walks
// the newest orders until they add up to the debt: the rest is paid). Paying more than the debt leaves an advance (answer 8).
import { allocateFifo, loadOrdersNewestFirst } from "./debtAging.js";
import { pool } from "../db/pool.js";
import { cashflowByCustomer } from "./cashflowCopy.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { netDebt, frozenApplied } from "../shared/netDebt.js";
import { BOOKS_BOOKED_SQL, BOOKS_LINKS_SQL, FROM_EXCEL_SQL, settleWithCashflow } from "./paymentExcelMatch.js";
import { planMatchesByCustomer } from "./payments2/matching.js";
import { BOOK_ROWS_SQL, withRowKeys } from "./payments2/books.js";
import { EXCEL_CLOCK_DAY_SQL, EXCEL_CLOCK_SQL, EXCEL_LAST_ORDER_DAY_SQL, EXCEL_STOPPED_AT_SQL, afterExcelStopDaySql, afterExcelStopSql, excelStopped, returnNotBookedSql } from "../erp/excelStopped.js";

const EXCEL_GRACE_DAYS = 14;
// The accountant's ledger rows count from the payments v2 cutover (the same date the books track starts; older rows were also typed in Excel).
const LEDGER_FROM_SQL = "COALESCE((SELECT s.payments_cutover FROM app_settings s WHERE s.id = 1), DATE '2026-11-01')";
const day = (col) => `((${col} AT TIME ZONE 'Asia/Yerevan')::date)`;
// Excel stopped (plan X1, erp/excelStopped.js): the Excel's newest order day of the stop, so a stray late upload cannot move it.
const ORDERS_FROM_SQL = `(COALESCE(${EXCEL_LAST_ORDER_DAY_SQL}, (SELECT MAX(order_date) FROM erp_order_lines), (SELECT ${day("MAX(synced_at)")} FROM erp_customer_data)) - ${EXCEL_GRACE_DAYS})`;
const LIMITS_SQL = `lim AS (SELECT ${ORDERS_FROM_SQL} AS orders_from)`;

// The app's delivered orders the Excel does not hold yet, for the customers $1 (int[]): delivered / recorded, not matched to an Excel order,
// delivered no earlier than two weeks before the Excel's latest order. `returned` is the credit of the order's decided returns (approved /
// done), whether or not anyone marked them booked in the Excel: the order is not matched, so the customer owes for it its total less what
// came back, and a fully returned order adds nothing (owner, 2026-12-08, customer 10417: Excel 0, a fully returned 780,500 order was added in
// full once its return was marked booked). An Excel order holding the sale and its return under one id is matched by its net total
// (erpAutoMatch.js markAppRowsInExcel) and leaves this list. A replacement is not a credit: like the Excel's negative lines, the goods sent
// instead are their own order and count once delivered. Columns
// customer_id, id, order_code, total, returned, date, term_days (the order's own payment term, NULL = none; plan X3), alias o. Also used by orderReturns.js pendingCreditFor, so a return
// already taken off here is not shown again as a separate credit.
export const LIVE_APP_ORDERS_SQL = `WITH ${LIMITS_SQL},
      o AS (SELECT o.customer_id, o.id, o.order_code, o.total_amd, o.payment_term_days,
                   ${day("COALESCE((SELECT MAX(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), o.updated_at)")} AS delivered_day,
                   (SELECT COALESCE(SUM(r.credit_amd), 0) FROM order_returns r WHERE r.order_id = o.id AND r.kind = 'return' AND r.status IN ('approved', 'done')) AS returned_amd
            FROM orders o WHERE o.customer_id = ANY($1) AND o.status IN ('delivered', 'recorded') AND o.erp_matched_order_id IS NULL)
  SELECT o.customer_id, o.id, o.order_code, o.total_amd::float8 AS total, o.returned_amd::float8 AS returned, to_char(o.delivered_day, 'YYYY-MM-DD') AS date,
         o.payment_term_days AS term_days
  FROM o, lim WHERE o.delivered_day >= COALESCE(lim.orders_from, DATE '1900-01-01')`;

// Excel stopped (plan X1, second review H1): a return decided AFTER the stop (approved / done, not marked booked) on an order the Excel held
// (matched by the sync, or marked "Already in Excel" by the one-off review) -- not on the list above, so not taken off there -- would never
// lower the debt: the Excel that would have booked its negative lines is gone. While stopped its credit is taken off the live debt here,
// and orderReturns.js pendingCreditFor no longer shows it as a separate credit. Before the stop: shown as a pending credit, as always.
// true when the order `orderIdCol` is on its customer's LIVE_APP_ORDERS_SQL list -- the same rule for one order, without building the whole
// list (third review M3: the returns queries ran the whole list a second time). `lo`, `h` are taken.
export const isLiveAppOrderSql = (orderIdCol) => `EXISTS (SELECT 1 FROM orders lo WHERE lo.id = ${orderIdCol} AND lo.status IN ('delivered', 'recorded') AND lo.erp_matched_order_id IS NULL
    AND ${day("COALESCE((SELECT MAX(h.changed_at) FROM order_status_history h WHERE h.order_id = lo.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), lo.updated_at)")}
        >= COALESCE(${ORDERS_FROM_SQL}, DATE '1900-01-01'))`;

// An app order (alias `o`) inside the live debt's window (plan X3): delivered / recorded -> its delivery day, any other status -> the day it
// was made, no earlier than ORDERS_FROM_SQL (the LIVE_APP_ORDERS_SQL rule). An older unmatched order is taken as already in the Excel, so the
// order rhythm and the value per month must not count it a second time next to its Excel line.
export const inLiveOrderWindowSql = (o) => `(${day(`CASE WHEN ${o}.status IN ('delivered', 'recorded')
      THEN COALESCE((SELECT MAX(wh.changed_at) FROM order_status_history wh WHERE wh.order_id = ${o}.id AND wh.new_status = 'delivered' AND wh.old_status IS DISTINCT FROM 'recorded'), ${o}.updated_at)
      ELSE ${o}.created_at END`)} >= COALESCE(${ORDERS_FROM_SQL}, DATE '1900-01-01'))`;

// The same for a return decided BEFORE the stop that the one-off review (orders/excelStopReview.js) answered "Not in Excel": the Excel never
// got it, so from the answer on the live debt takes it off too ("Already in Excel": in the Excel's last debt, nothing to take off).
// Columns customer_id, id, credit for the customers $1 (int[]). Run only while Excel is stopped.
export const RETURN_REVIEW_DECISION_SQL = (alias) => `(SELECT x.decision FROM excel_stop_reviews x WHERE x.return_id = ${alias}.id ORDER BY x.id DESC LIMIT 1)`;
export const RETURNS_AFTER_STOP_SQL = `SELECT r.customer_id, r.id, r.credit_amd::float8 AS credit FROM order_returns r
  WHERE r.customer_id = ANY($1) AND r.kind = 'return' AND r.status IN ('approved', 'done') AND ${returnNotBookedSql("r")} AND r.credit_amd > 0
    AND (${afterExcelStopSql("COALESCE(r.decided_at, r.requested_at)")} OR ${RETURN_REVIEW_DECISION_SQL("r")} = 'not_in_excel')
    AND NOT ${isLiveAppOrderSql("r.order_id")}`;

/**
 * The app rows the Excel does not hold yet, per customer (internal id):
 *   Map(customerId -> { orders: [{ order_id: 'app-<id>', app_order_id, code, date, total }] newest first, orders_amd, payments_amd, payments_count,
 *                       payment_items, bank_payments_amd, ledger_payments_amd, ledger_items })
 * payments_amd is the whole payments side (cash + bank / card + the accountant's ledger rows).
 */
export async function liveAdjustments(db, customerIds) {
  const ids = [...new Set((customerIds ?? []).map(Number).filter(Number.isInteger))];
  const result = new Map();
  if (!ids.length) return result;
  const entry = (id) => {
    if (!result.has(id)) result.set(id, { orders: [], orders_amd: 0, payments_amd: 0, payments_count: 0 });
    return result.get(id);
  };
  const stopped = await excelStopped(db);
  const [{ rows: orders }, { rows: customers }, { rows: returnsAfterStop }] = await Promise.all([
    db.query(`${LIVE_APP_ORDERS_SQL} ORDER BY o.customer_id, o.delivered_day DESC, o.id DESC`, [ids]),
    db.query("SELECT id AS internal_customer_id, erp_customer_id AS customer_id FROM customers WHERE id = ANY($1)", [ids]),
    stopped ? db.query(RETURNS_AFTER_STOP_SQL, [ids]) : { rows: [] },
  ]);
  // Excel stopped: returns decided after the stop on orders the Excel held (RETURNS_AFTER_STOP_SQL)
  for (const r of returnsAfterStop) {
    const e = entry(r.customer_id);
    e.returns_amd = (e.returns_amd ?? 0) + Math.round(r.credit);
  }
  // 1. the accountant's Cashflow rows paired with the app payments they record (ledgerPairs): such a payment is decided with its row below
  const ledger = await ledgerPairs(db, customers);
  // 2. the payments: matched against the Excel cashflow one by one (loadUnrecordedPayments below), every rep's (the debt is the customer's)
  const payments = await loadUnrecordedPayments(customers, null, db, { skip: ledger.pairedCash });
  for (const o of orders) {
    // what the customer owes for it: the order less its decided returns (owner, 2026-12-08: a fully returned order counts 0, not its total)
    const net = Math.max(0, Math.round(o.total - o.returned));
    if (net === 0) continue;
    const e = entry(o.customer_id);
    // Excel stopped (plan X3, owner 2026-12-25): an app order is due by ITS OWN payment term from its delivery day (0 = on delivery); the
    // customer's term only when the order has none. While Excel is live the customer's term, as before.
    const term = stopped && o.term_days != null ? { term_days: Number(o.term_days) } : {};
    e.orders.push({ order_id: `app-${o.id}`, app_order_id: o.id, code: o.order_code, date: o.date, total: net, ...term, ...(o.returned > 0 ? { gross_total: Math.round(o.total), returned: Math.round(o.returned) } : {}) });
    e.orders_amd += net;
  }
  for (const [customerId, p] of payments) {
    const e = entry(customerId);
    e.payments_amd = Math.round(p.amount);
    e.payments_count = p.count;
    e.payment_items = p.items;
  }
  // Release 4 (owner, 2026-11-02): bank / card payments (Bank & cash desks: typed by the accountant or read from a statement) lower the
  // live debt too, until the Excel's books have them (books_state open). They live only in customer_payments (no old-module row), so they
  // are never counted twice with the cash payments above. Excel stopped (plan X1): a payment made after the stop counts for good; one made
  // before keeps the 60 days, counted back from when the stop was set (EXCEL_CLOCK_DAY_SQL is today while Excel is live).
  const { rows: bank } = await db.query(
    `SELECT customer_id, id, method, round(amount_amd)::float8 AS amd, to_char(pay_day, 'YYYY-MM-DD') AS date, created_at, paid_at, sales_manager_id FROM customer_payments
     WHERE customer_id = ANY($1) AND legacy_payment_id IS NULL AND voided_at IS NULL AND method IN ('bank', 'card')
       AND (books_state = 'open' OR ${afterExcelStopSql("paid_at")}) -- after the stop: no Excel row can hold it (Codex on #826); a booking
       -- with an app Cashflow row is the ledger's (pairedBank below), never counted twice
       AND (${afterExcelStopSql("paid_at")} OR pay_day >= ${EXCEL_CLOCK_DAY_SQL} - 60) AND NOT (id = ANY($2::int[]))
     ORDER BY customer_id, pay_day, id`,
    [ids, [...ledger.pairedBank]]
  );
  for (const b of bank) {
    const e = entry(b.customer_id);
    e.payments_amd += Math.round(b.amd);
    e.payments_count += 1;
    e.bank_payments_amd = (e.bank_payments_amd ?? 0) + Math.round(b.amd);
    // each one, for the payment history (customerPayments.js, plan X3)
    (e.bank_items ??= []).push({ id: b.id, method: b.method, date: b.date, amount: Math.round(b.amd), at: b.created_at, paid_at: b.paid_at, rep_id: b.sales_manager_id });
  }
  // 3. the accountant's own rows (owner, 2026-12-21: "accountant records debt collections through app, but the debt balance doesn't change
  // at all"; the accountant types them on the Cashflow screen only, not in the Excel): what the Excel does not show yet, see ledgerPairs.
  const left = await settleLedger(db, customers, ledger, payments.excelLines);
  for (const [customerId, l] of left) {
    const e = entry(customerId);
    e.payments_amd += l.amount;
    e.payments_count += l.items.length;
    e.ledger_payments_amd = l.amount;
    e.ledger_items = l.items;
  }
  return result;
}

// The customer key of the ledger rule below: the ERP id, or "#<internal id>" for a customer without one (plan X2).
const CUSTOMER_KEY_SQL = "COALESCE(NULLIF(btrim(c.erp_customer_id), ''), '#' || c.id)";
// A row naming its customer (customer_id) is keyed by that customer's ERP id NOW: one that got an ERP id later, or was relinked to another
// one, keeps its rows (second review d, third review 8). A row without a customer: by its own ERP id.
const ROW_KEY_SQL = "COALESCE(NULLIF(btrim(rc.erp_customer_id), ''), CASE WHEN e.customer_id IS NOT NULL THEN '#' || e.customer_id END, NULLIF(btrim(e.erp_customer_id), ''))";

const DAY_MS = 86400000;
const shiftDay = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

// THE ACCOUNTANT'S CASHFLOW ROWS (owner, 2026-12-21). A "money in" row of an income category with a customer, made in the app (origin manual,
// or a bank statement line added as a row: origin bank), from the payments cutover on, is a customer payment. While the Excel is in charge
// the accountant types these rows in the app only, so the Excel debt never holds them: each one lowers the live debt until the Excel itself
// shows the money, with no 60-day limit (the Excel may never get it). Every piece of money is decided ONCE:
//   1. pairing (ledgerPairs): a row that records app payments (a rep's collection, a bank payment) is the same money. The one matching rule
//      of the books track decides it (payments2/matching.js planMatches: same customer, within 5 days, amounts adding up exactly, also
//      30,000 + 20,000 payments in one 50,000 row and the reverse). A paired payment is not judged as a payment: its money is the row's.
//   2. the payments no row records go through the payment rules as before (loadUnrecordedPayments: 60 days, the books track, the old rule).
//   3. settling (settleLedger): the paired payments and what is left of the rows are matched against the Excel's cashflow lines that step 2
//      did not use (one shared pool: an Excel line answers for one piece of money only), by the same rule (splits and groups included).
//      What the Excel holds is in the Excel debt already; the rest is taken off.
// A payment the Excel sync itself approved (approved_from_erp), or answered "Already in Excel" (plan X2), is in the Excel by definition.
async function ledgerPairs(db, customers) {
  const out = { rows: [], payments: [], pairs: [], pairedCash: new Set(), pairedBank: new Set(), internalOf: new Map() };
  // a customer without an ERP id is named "#<internal id>" (plan X2: the app's own rows name it by cash_entries.customer_id)
  for (const c of customers) {
    const erp = String(c.customer_id ?? "").trim();
    out.internalOf.set(erp || `#${c.internal_customer_id}`, c.internal_customer_id);
  }
  const erpIds = [...out.internalOf.keys()].filter((k) => !k.startsWith("#"));
  const allIds = customers.map((c) => c.internal_customer_id);
  if (!out.internalOf.size) return out;
  const { rows } = await db.query(
    `SELECT e.id, ${ROW_KEY_SQL} AS erp, to_char(e.entry_date, 'YYYY-MM-DD') AS day, round(e.amount_amd)::int AS amount,
            -- after the stop (plan X3): dated after the stop day, or dated the stop day and typed after the stop moment; a row typed later
            -- but dated earlier may record money the Excel's last workbook holds, so it is still matched with the Excel lines
            e.created_at, (${afterExcelStopDaySql("e.entry_date")} OR (e.entry_date = (${EXCEL_STOPPED_AT_SQL} AT TIME ZONE 'Asia/Yerevan')::date
                                                                 AND ${afterExcelStopSql("e.created_at")})) AS after_stop,
            CASE WHEN e.twin_checked_at IS NOT NULL THEN COALESCE(e.twin_checked_n, 0) ELSE 0 END AS twins
       FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND k.kind = 'income'
       LEFT JOIN customers rc ON rc.id = e.customer_id
      WHERE e.origin <> 'excel' AND e.amount_amd > 0 AND e.entry_date >= ${LEDGER_FROM_SQL}
        AND (e.customer_id = ANY($2::int[]) OR (e.customer_id IS NULL AND btrim(e.erp_customer_id) = ANY($1)))
      ORDER BY e.entry_date, e.id`,
    [erpIds, allIds]
  );
  out.rows = rows.filter((r) => r.amount > 0 && out.internalOf.has(r.erp));
  if (!out.rows.length) return out;
  const withRows = [...new Set(out.rows.map((r) => r.erp))];
  const internal = withRows.map((e) => out.internalOf.get(e));
  const since = shiftDay(out.rows[0].day, -MATCH_DAYS);
  const { rows: apps } = await db.query(
    `SELECT 'cash' AS kind, p.id, ${CUSTOMER_KEY_SQL} AS erp, to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS day,
            round(p.amount_amd)::int AS amount, ${FROM_EXCEL_SQL} AS from_erp, p.client_ref, ${afterExcelStopSql("p.payment_date")} AS after_stop,
            p.created_at, p.status, p.sales_manager_id, NULL AS method, p.payment_date AS paid_at
       FROM payments p JOIN customers c ON c.id = p.customer_id
      WHERE p.customer_id = ANY($1) AND p.status IN ('pending', 'approved') AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date >= $2::date
     UNION ALL
     SELECT 'bank', cp.id, ${CUSTOMER_KEY_SQL}, to_char(cp.pay_day, 'YYYY-MM-DD'), round(cp.amount_amd)::int, false, NULL, ${afterExcelStopSql("cp.paid_at")},
            cp.created_at, 'approved', cp.sales_manager_id, cp.method, cp.paid_at
       FROM customer_payments cp JOIN customers c ON c.id = cp.customer_id
      WHERE cp.customer_id = ANY($1) AND cp.legacy_payment_id IS NULL AND cp.voided_at IS NULL AND cp.method IN ('bank', 'card') AND cp.pay_day >= $2::date`,
    [internal, since]
  );
  const payments = apps.map((p) => ({ ...p, erp: String(p.erp).trim(), key: `${p.kind}-${p.id}` }));
  const byKey = new Map(payments.map((p) => [p.key, p]));
  const free = new Map(out.rows.map((r) => [r.id, r.amount]));
  const pairedPayments = new Set(); // (the payments already paired: a lookup, not a scan of out.pairs per payment)
  const pair = (p, links, { excelPart = 0 } = {}) => {
    out.pairs.push({ payment: p, links, excelPart });
    pairedPayments.add(p);
    for (const l of links) free.set(l.key, free.get(l.key) - l.amount);
    (p.kind === "cash" ? out.pairedCash : out.pairedBank).add(p.id);
  };
  // 0. the rows that record an app payment (plan X2, paymentCashRow.js: payment_cash_links -- its own row, her adopted row, or her answer
  //    "already in Cashflow", also several rows for one payment or one row for several) are that payment's money, exactly: paired first
  const { rows: links } = await db.query(
    "SELECT payment_id, cash_entry_id, round(amount_amd)::int AS amount FROM payment_cash_links WHERE cash_entry_id = ANY($1::int[]) ORDER BY payment_id, cash_entry_id",
    [out.rows.map((r) => r.id)]
  );
  const linksOf = new Map();
  for (const l of links) linksOf.set(l.payment_id, [...(linksOf.get(l.payment_id) ?? []), l]);
  for (const [paymentId, list] of linksOf) {
    const p = byKey.get(`cash-${paymentId}`);
    if (!p || out.pairedCash.has(p.id) || !list.every((l) => (free.get(l.cash_entry_id) ?? 0) >= l.amount)) continue;
    pair(p, list.map((l) => ({ key: l.cash_entry_id, amount: l.amount })));
  }
  // a. what the books track already booked with one of these rows claims first (its choice stands: a payment it booked with a row is that
  //    row's money, whatever payment of the same amount came later). Its links name the row by the Cash table key (books.js withRowKeys).
  const { rows: [{ cutover }] } = await db.query(`SELECT to_char(${LEDGER_FROM_SQL}, 'YYYY-MM-DD') AS cutover`);
  const { rows: bookRows } = await db.query(BOOK_ROWS_SQL, [cutover, MATCH_DAYS, withRows]);
  const rowOfKey = new Map(withRowKeys(bookRows).filter((r) => r.origin !== "excel" && free.has(r.id)).map((r) => [r.key, r.id]));
  if (rowOfKey.size) {
    // every link of the payments booked with one of these rows: a payment booked partly with an Excel row (60,000 in the Excel + 40,000
    // typed in the app) is the row's money only for the app part; the Excel part is in the Excel already
    const { rows: links } = await db.query(
      `SELECT l.entry_key, round(l.amount_amd)::int AS amount, cp.id, cp.legacy_payment_id
         FROM payment_book_links l JOIN customer_payments cp ON cp.id = l.payment_id
        WHERE cp.voided_at IS NULL AND cp.customer_id = ANY($1)
          AND cp.id IN (SELECT payment_id FROM payment_book_links WHERE entry_key = ANY($2))`,
      [internal, [...rowOfKey.keys()]]
    );
    const byPayment = new Map();
    for (const l of links) {
      const key = l.legacy_payment_id ? `cash-${l.legacy_payment_id}` : `bank-${l.id}`;
      if (!byKey.has(key)) continue;
      if (!byPayment.has(key)) byPayment.set(key, { app: [], excel: 0 });
      const b = byPayment.get(key);
      if (rowOfKey.has(l.entry_key)) b.app.push({ key: rowOfKey.get(l.entry_key), amount: l.amount });
      else b.excel += l.amount;
    }
    for (const [key, b] of byPayment) {
      if (pairedPayments.has(byKey.get(key))) continue; // paired through its own row above
      if (!b.app.length || !b.app.every((l) => free.get(l.key) >= l.amount)) continue;
      pair(byKey.get(key), b.app, { excelPart: Math.min(b.excel, byKey.get(key).amount) });
    }
  }
  // b. the rest by the one matching rule
  const plan = planMatchesByCustomer(
    payments.filter((p) => !pairedPayments.has(p)).map((p) => ({ id: p.key, erp: p.erp, day: p.day, amount: p.amount })),
    out.rows.filter((r) => free.get(r.id) > 0).map((r) => ({ key: r.id, erp: r.erp, day: r.day, free: free.get(r.id) }))
  );
  for (const m of plan) pair(byKey.get(m.paymentId), m.links);
  return out;
}

// Step 3 of the rule above. `excelLines` = Map(erpId -> [{ amount, ts, used }]) the payments step already matched (used lines are taken).
// Returns Map(customerId -> { amount, items: [{ kind: 'ledger' | 'cash' | 'bank', id, date, amount, client_ref? }] }) of what is taken off.
async function settleLedger(db, customers, ledger, excelLines = new Map()) {
  const result = new Map();
  if (!ledger.rows.length) return result;
  // the pieces of money: every paired payment (its row's money), then what is left of every row
  const usedOfRow = new Map();
  for (const pr of ledger.pairs) for (const l of pr.links) usedOfRow.set(l.key, (usedOfRow.get(l.key) ?? 0) + l.amount);
  const pieces = [];
  for (const pr of ledger.pairs) {
    // a payment the Excel sync approved is in the Excel debt already: never taken off, but it still uses up its Excel line (fromErp)
    const p = pr.payment;
    // afterStop: the payment's exact moment is after the Excel stop (Codex on #826: a payment later on the stop's own day)
    // (+ for the payment history, plan X3: the rows it is paired with, its moment, status, rep and method)
    const base = { kind: p.kind, id: p.id, erp: p.erp, day: p.day, client_ref: p.client_ref, afterStop: p.after_stop === true,
                   rowIds: pr.links.map((l) => l.key), at: p.created_at, paidAt: p.paid_at, status: p.status, repId: p.sales_manager_id, method: p.method };
    // booked partly with an Excel row: that part is in the Excel (it uses up its line, never taken off), the rest is the row's money
    const appPart = p.amount - (pr.excelPart ?? 0);
    if (pr.excelPart > 0) pieces.push({ ...base, key: `${p.kind}-${p.id}-excel`, amount: pr.excelPart, fromErp: true });
    if (appPart > 0) pieces.push({ ...base, key: `${p.kind}-${p.id}`, amount: appPart, fromErp: p.from_erp });
  }
  for (const r of ledger.rows) {
    const rest = r.amount - (usedOfRow.get(r.id) ?? 0);
    // a row after the stop (dated after its day, or on its day typed after its moment) is never in the Excel (plan X3)
    if (rest > 0) pieces.push({ key: `ledger-${r.id}`, kind: "ledger", id: r.id, erp: r.erp, day: r.day, amount: rest, rowIds: [r.id], at: r.created_at, afterStop: r.after_stop === true });
  }
  if (!pieces.length) return result;
  // the Excel's lines of these customers from the oldest piece on, less the ones the payments step used (same customer, day and amount)
  const erpIds = [...new Set(pieces.map((x) => x.erp))];
  const since = shiftDay(pieces.reduce((m, x) => (x.day < m ? x.day : m), pieces[0].day), -MATCH_DAYS);
  const copy = await cashflowByCustomer(db);
  const lines = copy
    ? erpIds.flatMap((id) => (copy.get(id) ?? []).filter((l) => l.amount > 0 && l.date >= since).map((l) => ({ erp: id, day: l.date, amount: Math.round(Number(l.amount)) })))
    : (
        await db.query(
          `SELECT btrim(erp_customer_id) AS erp, to_char(cashflow_date, 'YYYY-MM-DD') AS day, round(amount_amd)::int AS amount
             FROM erp_cashflow_lines WHERE btrim(erp_customer_id) = ANY($1) AND amount_amd > 0 AND cashflow_date >= $2::date`,
          [erpIds, since]
        )
      ).rows;
  const taken = new Map(); // "erp|day|amount" -> how many of those lines the payments step used
  for (const [erp, list] of excelLines) {
    for (const l of list) {
      if (!l.used) continue;
      const k = `${String(erp).trim()}|${new Date(l.ts).toISOString().slice(0, 10)}|${Math.round(l.amount)}`;
      taken.set(k, (taken.get(k) ?? 0) + 1);
    }
  }
  const entries = [];
  lines.forEach((l, i) => {
    const k = `${l.erp}|${l.day}|${l.amount}`;
    if ((taken.get(k) ?? 0) > 0) return taken.set(k, taken.get(k) - 1);
    entries.push({ key: `x${i}`, erp: l.erp, day: l.day, free: l.amount });
  });
  // a row the accountant confirmed as a second, real movement next to the Excel's same one ("both are right", cashTwins.js): the Excel lines
  // of that day and amount it was checked against are the other movement's, not this row's
  // (by the row's own day and amount, also when the row is paired with a payment and leaves no piece of its own)
  for (const r of ledger.rows) {
    for (let n = r.twins ?? 0; n > 0; n -= 1) {
      const line = entries.find((e) => e.free > 0 && e.erp === r.erp && e.day === r.day && e.free === r.amount);
      if (line) line.free = 0;
    }
  }
  // Excel stopped (second review H2): a piece dated after the stop's day is never in the Excel: it is not matched with an old Excel line
  const stopDay = (await excelStopped(db))?.day ?? null;
  // a paired payment by its exact moment (later on the stop's own day too); the accountant's own rows have a day only
  const matchable = pieces.filter((x) => !(x.afterStop || (stopDay && x.day > stopDay)));
  const held = new Set(planMatchesByCustomer(matchable.map((x) => ({ id: x.key, erp: x.erp, day: x.day, amount: x.amount })), entries.filter((e) => e.free > 0)).map((m) => m.paymentId));
  const rowDay = new Map(ledger.rows.map((r) => [r.id, r.day]));
  for (const x of pieces) {
    if (held.has(x.key) || x.fromErp) continue;
    const customerId = ledger.internalOf.get(x.erp);
    const cur = result.get(customerId) ?? { amount: 0, items: [] };
    cur.amount += x.amount;
    cur.items.push({ kind: x.kind, id: x.id, date: x.day, amount: x.amount, ...(x.client_ref ? { client_ref: x.client_ref } : {}),
                     row_ids: x.rowIds ?? [], row_day: rowDay.get(x.rowIds?.[0]) ?? x.day, at: x.at ?? null, paid_at: x.paidAt ?? null, status: x.status ?? null, rep_id: x.repId ?? null, method: x.method ?? null });
    result.set(customerId, cur);
  }
  return result;
}

// One customer's pieces of the rule above, for a check or a report: { taken_off: [...], amount } (the same numbers the live debt uses).
export async function loadLedgerPayments(db, customers) {
  const ledger = await ledgerPairs(db, customers);
  const payments = await loadUnrecordedPayments(customers, null, db, { skip: ledger.pairedCash });
  return settleLedger(db, customers, ledger, payments.excelLines);
}

/**
 * One customer's live debt as a single number, for the papers (owner, 2026-11-03: the debt statement, the order blank's and the signed
 * act's "previous debt" and the payment slip use the live debt, so what the customer signs matches what the app shows). The orders and the
 * payment of the visit being written are left out (the paper writes them as this visit's own amounts):
 *   excludeOrderIds  app order ids   excludePaymentIds  app payment ids   checkinId  the visit (its payment carries client_ref checkin-<id>)
 * null when the customer has no Excel debt figure (the paper leaves the line blank). Negative = an advance.
 */
export async function liveBalance(db, customerId, options = {}) {
  return (await liveBalances(db, [{ customerId, ...options }]))[0];
}

// The same for many customers in one go (a print of 40 blanks makes one set of queries, not 40): requests = [{ customerId, excludeOrderIds,
// excludePaymentIds, checkinId }]; returns the amounts in the same order.
export async function liveBalances(db, requests) {
  const ids = [...new Set(requests.map((r) => Number(r.customerId)))];
  if (!ids.length) return [];
  const stopped = await excelStopped(db);
  const [{ rows }, adjAll] = await Promise.all([
    db.query("SELECT c.id, erp.debt_amd::float8 AS debt FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id WHERE c.id = ANY($1)", [ids]),
    liveAdjustments(db, ids),
  ]);
  const excel = new Map(rows.map((r) => [r.id, r.debt]));
  return requests.map(({ customerId, excludeOrderIds = [], excludePaymentIds = [], checkinId = null }) => {
    // Excel stopped (plan X1): no Excel figure = an Excel debt of 0, the app's own orders and payments make the debt
    const debt = excel.get(Number(customerId)) ?? (stopped ? 0 : null);
    if (debt == null) return null;
    const adj = adjAll.get(Number(customerId));
    const skipOrders = new Set(excludeOrderIds.map(Number));
    const skipPayments = new Set(excludePaymentIds.filter(Boolean).map(Number));
    const ref = checkinId ? `checkin-${checkinId}` : null;
    const orders = (adj?.orders ?? []).filter((o) => !skipOrders.has(o.app_order_id)).reduce((sum, o) => sum + o.total, 0);
    const cash = (adj?.payment_items ?? []).filter((p) => !skipPayments.has(p.id) && !(ref && p.client_ref === ref)).reduce((sum, p) => sum + p.amount, 0);
    // the accountant's rows and the payments they record (settleLedger): the visit's own payment is printed as this visit's amount
    const ledger = (adj?.ledger_items ?? []).filter((x) => !(x.kind === "cash" && (skipPayments.has(x.id) || (ref && x.client_ref === ref)))).reduce((sum, x) => sum + x.amount, 0);
    return Math.round(debt + orders - cash - (adj?.bank_payments_amd ?? 0) - ledger - (adj?.returns_amd ?? 0));
  });
}

/** Map(customerId -> frozen credit amount) for the customers that have one (customers.frozen_credit_amd, migration 182). */
export async function frozenOf(db, customerIds) {
  if (!customerIds.length) return new Map();
  const { rows } = await db.query("SELECT id, frozen_credit_amd::float8 AS frozen FROM customers WHERE id = ANY($1) AND frozen_credit_amd > 0", [customerIds]);
  return new Map(rows.map((r) => [r.id, r.frozen]));
}

/** Map(customerId -> live numbers) for many customers at once (live view): what the debt-reading screens and jobs need. */
// `adj`: a liveAdjustments result the caller already has for these customers (plan X3: the customer list reads the debt and the last payment
// from the same one), else computed here.
export async function liveDebtMap(db, rows, today, { gross = false, adj: given = null } = {}) {
  // rows: [{ id, erp_customer_id, debt_amd (Excel), credit_term_days }]
  // debt_amd of the answer is the NET debt (live - frozen credit, owner 2026-11-03) unless gross is asked for (a paper the customer signs).
  // Excel stopped (plan X1): a customer with no Excel figure (no Excel row, or no ERP id at all) has an Excel debt of 0, so the app's own
  // orders and payments make their debt. While Excel is live "no figure" may mean "not loaded yet": nothing to compute.
  const stopped = await excelStopped(db);
  const withErp = stopped ? rows.map((r) => (r.debt_amd == null ? { ...r, debt_amd: 0 } : r)) : rows.filter((r) => r.erp_customer_id && r.debt_amd != null);
  const [adj, frozen] = await Promise.all([given ?? liveAdjustments(db, withErp.map((r) => r.id)), gross ? new Map() : frozenOf(db, withErp.map((r) => r.id))]);
  // the Excel orders only for the customers who owe something live (a customer at zero or in advance has no unpaid order to age)
  const liveOf = (r) => Math.round(Number(r.debt_amd) || 0) + (adj.get(r.id)?.orders_amd ?? 0) - (adj.get(r.id)?.payments_amd ?? 0) - (adj.get(r.id)?.returns_amd ?? 0);
  const owing = withErp.filter((r) => liveOf(r) > 0);
  const orders = await loadOrdersNewestFirst(db, owing.map((r) => r.erp_customer_id));
  const out = new Map();
  for (const r of withErp) {
    out.set(r.id, liveDebtOf({ excelDebt: r.debt_amd, excelOrders: orders.get(r.erp_customer_id) ?? [], adj: adj.get(r.id), today, termDays: r.credit_term_days ?? 45, frozenAmd: frozen.get(r.id) ?? 0 }));
  }
  return out;
}

// The debt statement the customer gets (customers.js /debt-statement): the whole live debt, nothing frozen. null when there is nothing to
// compute: no Excel figure while Excel is live. Excel stopped (plan X1, second review M3): no Excel row = an Excel debt of 0.
export async function liveDebtForStatement(db, { customerId, erpCustomerId, excelDebt, termDays, today }) {
  if (!(await excelStopped(db)) && !(erpCustomerId && excelDebt != null)) return null;
  const rows = [{ id: customerId, erp_customer_id: erpCustomerId, debt_amd: excelDebt, credit_term_days: termDays }];
  return (await liveDebtMap(db, rows, today, { gross: true })).get(customerId) ?? null;
}

// Excel stopped: a customer with no Excel row who may owe or be in advance -- an app delivery the Excel never had, or an app payment
// (cash, bank / card). Debt balances and the customer-debt report use it (alias c).
export const NO_ROW_DEBT_CANDIDATE_SQL = `(EXISTS (SELECT 1 FROM orders lo WHERE lo.customer_id = c.id AND lo.status IN ('delivered', 'recorded') AND lo.erp_matched_order_id IS NULL)
    OR EXISTS (SELECT 1 FROM payments lp WHERE lp.customer_id = c.id AND lp.status IN ('pending', 'approved') AND NOT COALESCE(lp.approved_from_erp, false))
    OR EXISTS (SELECT 1 FROM customer_payments lcp WHERE lcp.customer_id = c.id AND lcp.voided_at IS NULL AND lcp.legacy_payment_id IS NULL AND lcp.method IN ('bank', 'card')))`;

// A customer who may owe money on the live debt: the Excel says so, or a delivered app order the Excel does not have yet
// (the exact window is applied by liveAdjustments; this only narrows the list cheaply). Aliases: c = customers, erp = erp_customer_data.
export const LIVE_DEBT_CANDIDATE_SQL = `(COALESCE(erp.debt_amd, 0) > 0 OR EXISTS (
  SELECT 1 FROM orders lo WHERE lo.customer_id = c.id AND lo.status IN ('delivered', 'recorded') AND lo.erp_matched_order_id IS NULL))`;

/**
 * Every customer who owes money on the LIVE debt (release 5, owner 2026-11-03: reports, the weekly debt digest and Vaghinak's
 * debt tasks on the live debt too), biggest first. One query over customers c JOIN erp_customer_data erp, plus the caller's
 *   select  extra columns ("c.name AS name, ...")   join  extra joins   where  extra AND conditions   params  their values ($1..)
 * Each row comes back with `live` (liveDebtOf's result: debt_amd, excel_amd, orders_not_in_excel_amd, payments_not_in_excel_amd,
 * advance_amd, aging). A customer only in advance or at zero is left out.
 */
export async function liveDebtors(db, { select = "", join = "", where = "", params = [], today }) {
  // Excel stopped (plan X1): customers with no Excel row too (their Excel debt is 0, liveDebtMap)
  const erpJoin = (await excelStopped(db)) ? "LEFT JOIN" : "JOIN";
  const { rows } = await db.query(
    `SELECT c.id, c.erp_customer_id, COALESCE(c.credit_term_days, 45) AS credit_term_days, COALESCE(erp.debt_amd, 0)::float8 AS debt_amd${select ? `, ${select}` : ""}
     FROM customers c ${erpJoin} erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id ${join}
     WHERE ${LIVE_DEBT_CANDIDATE_SQL} ${where ? `AND ${where}` : ""}`,
    params
  );
  const live = await liveDebtMap(db, rows, today);
  return rows
    .map((r) => ({ ...r, live: live.get(r.id) }))
    .filter((r) => r.live && r.live.debt_amd > 0)
    .sort((a, b) => b.live.debt_amd - a.live.debt_amd);
}

/**
 * One customer's live debt and which orders it is made of.
 *   excelDebt: the Excel debt (null = no Excel figure: nothing to compute); excelOrders: [{ order_id, date, total }] newest first;
 *   adj: one liveAdjustments entry (or undefined).
 * Returns { debt_amd, excel_amd, orders_not_in_excel_amd, payments_not_in_excel_amd, advance_amd, aging } (aging = allocateFifo's result).
 */
export function liveDebtOf({ excelDebt, excelOrders = [], adj, today, termDays = 45, frozenAmd = 0 }) {
  if (excelDebt == null) return null;
  const excel = Math.round(Number(excelDebt) || 0);
  const ordersAmd = adj?.orders_amd ?? 0;
  const paymentsAmd = adj?.payments_amd ?? 0;
  const returnsAmd = adj?.returns_amd ?? 0; // Excel stopped: returns the Excel can no longer book (RETURNS_AFTER_STOP_SQL)
  const live = excel + ordersAmd - paymentsAmd - returnsAmd;
  // newest first across both lists (the app orders are the newest: the Excel has not caught up with them)
  const all = [...(adj?.orders ?? []), ...excelOrders].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  // NET of the frozen credit: the frozen part is not chased, not overdue and not counted by the credit check (netDebt.js)
  const net = netDebt(live, frozenAmd);
  const aging = allocateFifo({ orders: all, debt: net, today, termDays });
  return {
    debt_amd: Math.max(0, net),
    gross_debt_amd: Math.max(0, live),
    frozen_amd: frozenApplied(live, frozenAmd),
    excel_amd: excel,
    orders_not_in_excel_amd: ordersAmd,
    payments_not_in_excel_amd: paymentsAmd,
    returns_not_in_excel_amd: returnsAmd,
    advance_amd: live < 0 ? -live : 0,
    aging,
  };
}

/** The most overdue unpaid piece of an aging (allocateFifo's result): { days_open (days since its date), term_days (its own payment term:
 *  an app order's own term while the Excel is stopped, plan X3, else the customer's) }, or null when nothing is unpaid. */
export function oldestDue(aging, termDays) {
  const pieces = [...aging.invoices.map((i) => ({ due: i.due_days, term: i.term_days ?? termDays })), ...(aging.opening ? [{ due: aging.opening.due_days, term: termDays }] : [])];
  if (!pieces.length) return null;
  const worst = pieces.reduce((a, b) => (b.due > a.due ? b : a));
  return { days_open: worst.due + Number(worst.term), term_days: Number(worst.term) };
}

/** The debt chip / overdue fields of the customer card from a live result (the same shape as debtAge.js summarizeDebt). */
export function liveSummary(live) {
  const a = live.aging;
  return {
    unpaid_orders: a.invoices.length,
    oldest_due_days: a.oldest_due_days,
    overdue_amd: a.overdue_amd,
    opening_unpaid_amd: a.opening?.unpaid ?? 0,
    opening_due_days: a.opening?.due_days ?? null,
  };
}

// App payments (pending or approved, not rejected) of the last 60 days that the Excel does not hold yet: the accountant has not entered
// them. "In the Excel" is the one rule of paymentExcelMatch.js (owner, 2026-11-29) in its money form: booked by the books track (since the
// payments v2 cutover: 30,000 + 20,000 booked as one 50,000 row = both recorded) OR matched by the old rule (same amount, within 5 days,
// one ERP line per payment) -- what either copy of the Excel holds is never subtracted from the Excel debt a second time. A payment the ERP sync already settled ("From ERP") is recorded.
// A sales manager only counts their own collections.
// Excel stopped (plan X1, erp/excelStopped.js): a payment made after the stop lowers the debt for good; one made before keeps the 60 days,
// counted back from when the stop was set; the Excel lines they are matched with are read from the oldest of them.
export const UNRECORDED_DAYS = 60;
const MATCH_DAYS = 5;
export async function loadUnrecordedPayments(rows, user, db = pool, { skip = new Set() } = {}) {
  const result = new Map();
  const internalIds = rows.map((r) => r.internal_customer_id);
  const erpIds = rows.map((r) => r.customer_id).filter(Boolean);
  if (!internalIds.length) return result;
  const params = [internalIds, UNRECORDED_DAYS];
  let scope = "";
  if (user?.role === "sales_manager") {
    params.push(user.id);
    scope = `AND p.sales_manager_id = $${params.length}`;
  }
  const { rows: appRows } = await db.query(
    `SELECT p.id, p.customer_id, p.amount_amd, p.client_ref, p.created_at, p.payment_date, p.status, p.sales_manager_id, ${BOOKS_BOOKED_SQL} AS books_booked, ${BOOKS_LINKS_SQL} AS books_links,
            to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS date, ${afterExcelStopSql("p.payment_date")} AS after_stop
       FROM payments p
      WHERE p.customer_id = ANY($1) AND p.status IN ('pending', 'approved') AND NOT ${FROM_EXCEL_SQL}
        AND (${afterExcelStopSql("p.payment_date")} OR p.payment_date >= ${EXCEL_CLOCK_SQL} - ($2 || ' days')::interval) ${scope}
      ORDER BY p.payment_date, p.id`,
    params
  );
  // a payment one of the accountant's Cashflow rows records is decided with that row (ledgerPairs above), never here as well
  if (skip.size) appRows.splice(0, appRows.length, ...appRows.filter((p) => !skip.has(p.id)));
  if (!appRows.length) return result;
  // the Excel payments of the same weeks: from the server's copy of the cashflow lines (cashflowCopy.js), else from the table
  const copy = await cashflowByCustomer(db);
  const stop = await excelStopped(db);
  let since = shiftDay(stop?.clockDay ?? yerevanToday(), -(UNRECORDED_DAYS + MATCH_DAYS));
  if (stop && shiftDay(stop.day, -MATCH_DAYS) < since) since = shiftDay(stop.day, -MATCH_DAYS);
  const erpRows = copy
    ? erpIds.flatMap((id) => (copy.get(id) ?? []).filter((l) => l.amount > 0 && l.date >= since).map((l) => ({ erp_customer_id: id, amount_amd: l.amount, date: l.date })))
    : (
        await db.query(
          `SELECT erp_customer_id, amount_amd, to_char(cashflow_date, 'YYYY-MM-DD') AS date
             FROM erp_cashflow_lines
            WHERE erp_customer_id = ANY($1) AND amount_amd > 0 AND cashflow_date >= $2::date`,
          [erpIds, since]
        )
      ).rows;
  const erpByCustomer = new Map();
  for (const l of erpRows) {
    if (!erpByCustomer.has(l.erp_customer_id)) erpByCustomer.set(l.erp_customer_id, []);
    erpByCustomer.get(l.erp_customer_id).push({ ts: new Date(l.date).getTime(), amount: Number(l.amount_amd), used: false });
  }
  const erpIdOf = new Map(rows.map((r) => [r.internal_customer_id, r.customer_id]));
  // per customer: which payments the Excel holds (paymentExcelMatch.js settleWithCashflow: each Excel line records one payment's money once)
  const byCustomer = new Map();
  for (const p of appRows) {
    // Excel stopped (second review H2): a payment made after the stop is never in the Excel -- not matched with an old Excel line of the same
    // amount a few days earlier (that line is another payment's money)
    if (p.after_stop) continue;
    if (!byCustomer.has(p.customer_id)) byCustomer.set(p.customer_id, []);
    byCustomer.get(p.customer_id).push({ id: p.id, amount: Number(p.amount_amd), ts: new Date(p.date).getTime(), booksBooked: p.books_booked, links: p.books_links });
  }
  // the Excel lines this step used up: the accountant's rows are matched against what is left of them (settleLedger)
  result.excelLines = erpByCustomer;
  const recorded = new Set();
  for (const [customerId, list] of byCustomer) for (const id of settleWithCashflow(list, erpByCustomer.get(erpIdOf.get(customerId)) ?? [])) recorded.add(id);
  for (const p of appRows) {
    if (recorded.has(p.id)) continue;
    const cur = result.get(p.customer_id) ?? { amount: 0, count: 0, items: [] };
    // whole AMD per payment, and the sum of those (plan X3 review: the payment history adds the same rounded amounts, so the two agree)
    const amount = Math.round(Number(p.amount_amd));
    cur.amount += amount;
    cur.count += 1;
    cur.items.push({ id: p.id, amount, client_ref: p.client_ref, date: p.date, at: p.created_at, paid_at: p.payment_date, status: p.status, rep_id: p.sales_manager_id });
    result.set(p.customer_id, cur);
  }
  return result;
}

