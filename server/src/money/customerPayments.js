// One payment history per customer once the Excel has stopped (plan X3, owner 2026-12-24: "the accountant's Cashflow is the only source").
// While the Excel is live nothing here is used: every reader keeps its own Excel-based list (erp_cashflow_lines + its app extras).
//
// The history is the live debt's OWN list of payments (liveDebt.js liveAdjustments: loadUnrecordedPayments, the bank / card payments,
// ledgerPairs + settleLedger), so it can never disagree with the debt and nothing is counted twice:
//   - every piece of money the live debt takes off, once. A pair (a bank payment and her row for the same statement line, a rep payment
//     and the row she typed or the app made for it, any X2 link) is ONE entry, shown as her Cashflow row. The cut is the stop MOMENT:
//     everything after it counts; before it, what the live debt counts as "not in the Excel" (unbooked bank payments, her rows the Excel
//     lacks, approved rep payments with no row yet);
//   - plus the Excel's cashflow lines up to the stop day: the money the Excel books held (an app payment the Excel holds is NOT in the
//     live list, so its Excel line is its one entry).
// A rep payment still waiting for approval is listed with confirmed: false.
// Entry: { source: 'excel' | 'cashflow' | 'bank' | 'card' | 'rep', date ('YYYY-MM-DD'), amount (AMD), confirmed, at (the moment the money
// was recorded, null for an Excel line), rep_ids (the reps whose collections it holds), payment_ids (rep payment ids), row_ids (her rows),
// parts ([{ payment_id, rep_id, amount, at, paid_at, day }]: every piece of money in it with its own moments -- `at` entered in the app,
// `paid_at` paid (a payment's own date; null for her row's remainder, which has its `day`) -- a rep payment (with its rep, for a viewer who
// may see only their own), a bank payment, a row's own remainder; they add up to `amount`) }.
import { pool } from "../db/pool.js";
import { excelStopped } from "../erp/excelStopped.js";
import { liveAdjustments } from "./liveDebt.js";
import { cashflowByCustomer, lastPayment } from "./cashflowCopy.js";

const newestFirst = (a, b) => b.date.localeCompare(a.date) || new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime();
const earliest = (a, b) => (a == null ? b : b == null ? a : new Date(a) < new Date(b) ? a : b);

/** A history entry's money by the day it was PAID (review of X5c-A L1; Codex on #851): [{ day, amount, count }] oldest first, one per day.
 *  Each piece counts on its own day -- a rep payment on its payment date, her row's unmatched remainder on the row's day -- so a 19 Dec row
 *  holding 20,000 paid on 16 Dec and 30,000 paid on 19 Dec is 20,000 on 16 Dec and 30,000 on 19 Dec. An entry without pieces (an Excel line)
 *  is its own day. The pieces add up to the entry (anything they miss stays on the entry's day). The debt as of a day (debtAsOf.js) and the
 *  Payments report (paymentsReport.js) both read this, so they agree. */
export function paidParts(e) {
  const byDay = new Map();
  const add = (day, amount, count) => {
    const cur = byDay.get(day) ?? { day, amount: 0, count: 0 };
    cur.amount += amount;
    cur.count += count;
    byDay.set(day, cur);
  };
  let rest = e.amount;
  for (const x of e.parts ?? []) {
    add(x.day ?? e.date, x.amount, 1);
    rest -= x.amount;
  }
  if (rest !== 0 || !byDay.size) add(e.date, rest, byDay.size ? 0 : 1);
  return [...byDay.values()].filter((p) => p.amount !== 0 || p.count > 0).sort((a, b) => a.day.localeCompare(b.day));
}

/** The Excel's own last payment day per ERP id (erp_customer_data.last_payment_date), up to the stop day: Map(erpId -> 'YYYY-MM-DD'). The
 *  workbook's column can be newer than its Cashflow lines (review of X5c-A, M2): the last payment is never older than it. */
export async function excelLastPaymentDays(db, erpIds, stopDay) {
  const ids = [...new Set((erpIds ?? []).filter(Boolean))];
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT erp_customer_id, to_char(last_payment_date, 'YYYY-MM-DD') AS d FROM erp_customer_data
      WHERE erp_customer_id = ANY($1) AND last_payment_date IS NOT NULL AND last_payment_date <= $2::date`,
    [ids, stopDay]
  );
  return new Map(rows.map((r) => [r.erp_customer_id, r.d]));
}

/** The later of a last payment ({ date, amount } or null) and the Excel's own last payment day (amount unknown then: null). */
export function laterOfExcelDay(last, excelDay) {
  if (!excelDay || (last && last.date >= excelDay)) return last ?? null;
  return { date: excelDay, amount: null };
}

/** The live debt's payments of ONE customer (one liveAdjustments entry) as history entries, a pair merged into her row. */
export function liveEntries(adj) {
  if (!adj) return [];
  const out = [];
  for (const p of adj.payment_items ?? []) {
    const amount = Math.round(p.amount);
    out.push({ source: "rep", date: p.date, amount, confirmed: p.status !== "pending", at: p.at ?? null, rep_ids: p.rep_id ? [p.rep_id] : [], payment_ids: [p.id], row_ids: [], parts: [{ payment_id: p.id, rep_id: p.rep_id ?? null, amount, at: p.at ?? null, paid_at: p.paid_at ?? null, day: p.date }] });
  }
  for (const b of adj.bank_items ?? []) {
    out.push({ source: b.method === "card" ? "card" : "bank", date: b.date, amount: b.amount, confirmed: true, at: b.at ?? null, rep_ids: [], payment_ids: [], row_ids: [], parts: [{ payment_id: null, rep_id: null, amount: b.amount, at: b.at ?? null, paid_at: b.paid_at ?? null, day: b.date }] });
  }
  // her rows and what they record: one entry per row (or per group of rows one payment spans)
  const byRows = new Map();
  for (const x of adj.ledger_items ?? []) {
    if (!x.row_ids?.length) {
      // (no row: cannot happen, a ledger piece always names its row; kept as the payment itself)
      out.push({ source: x.kind === "cash" ? "rep" : x.method === "card" ? "card" : "bank", date: x.date, amount: x.amount, confirmed: x.status !== "pending", at: x.at, rep_ids: x.rep_id && x.kind === "cash" ? [x.rep_id] : [], payment_ids: x.kind === "cash" ? [x.id] : [], row_ids: [], parts: [{ payment_id: x.kind === "cash" ? x.id : null, rep_id: x.kind === "cash" ? (x.rep_id ?? null) : null, amount: x.amount, at: x.at ?? null, paid_at: x.paid_at ?? null, day: x.date }] });
      continue;
    }
    const key = [...x.row_ids].sort((a, b) => a - b).join(",");
    const cur = byRows.get(key) ?? { source: "cashflow", date: x.row_day ?? x.date, amount: 0, confirmed: true, at: null, rep_ids: [], payment_ids: [], row_ids: [...x.row_ids], parts: [] };
    cur.amount += x.amount;
    cur.at = earliest(cur.at, x.at); // (for the order of the list only: money since a moment reads the parts below)
    // every piece of the row keeps its own amount and moment (Codex on #829): a rep payment, a bank payment, or the row's own remainder
    // (typed by her: the row's moment). Only a rep payment names its rep.
    // (paid_at: when the money was paid -- a payment's own date; her remainder has its row's date only, `day`)
    cur.parts.push({ payment_id: x.kind === "cash" ? x.id : null, rep_id: x.kind === "cash" ? (x.rep_id ?? null) : null, amount: x.amount, at: x.at ?? null, paid_at: x.paid_at ?? null, day: x.date });
    if (x.kind === "cash") {
      cur.payment_ids.push(x.id);
      if (x.rep_id && !cur.rep_ids.includes(x.rep_id)) cur.rep_ids.push(x.rep_id);
    }
    byRows.set(key, cur);
  }
  out.push(...byRows.values());
  return out.sort(newestFirst);
}

// The Excel's cashflow lines of the customers (erp ids) up to the stop day: Map(erpId -> [{ date, amount }]) newest first.
async function excelLines(db, erpIds, stopDay) {
  const out = new Map();
  if (!erpIds.length) return out;
  const copy = await cashflowByCustomer(db);
  if (copy) {
    for (const id of erpIds) {
      const lines = (copy.get(id) ?? []).filter((l) => Number(l.amount) > 0 && l.date <= stopDay).map((l) => ({ date: l.date, amount: Math.round(Number(l.amount)) }));
      if (lines.length) out.set(id, lines);
    }
    return out;
  }
  const { rows } = await db.query(
    `SELECT erp_customer_id, to_char(cashflow_date, 'YYYY-MM-DD') AS date, round(amount_amd)::float8 AS amount FROM erp_cashflow_lines
      WHERE erp_customer_id = ANY($1) AND amount_amd > 0 AND cashflow_date <= $2::date ORDER BY erp_customer_id, cashflow_date DESC, id DESC`,
    [erpIds, stopDay]
  );
  for (const r of rows) out.set(r.erp_customer_id, [...(out.get(r.erp_customer_id) ?? []), { date: r.date, amount: r.amount }]);
  return out;
}

async function erpIdsOf(db, ids) {
  const { rows } = await db.query("SELECT id, NULLIF(btrim(erp_customer_id), '') AS erp FROM customers WHERE id = ANY($1)", [ids]);
  return new Map(rows.map((r) => [r.id, r.erp]));
}

const cleanIds = (ids) => [...new Set((ids ?? []).map(Number).filter(Number.isInteger))];

/**
 * Map(customerId -> [entries] newest first): the live debt's payments + the Excel lines up to the stop day. Empty Map while the Excel is
 * live (callers keep their own list). `adj`: a liveAdjustments result the caller already has (not computed twice).
 */
export async function paymentHistory(db, customerIds, { adj = null } = {}) {
  const ids = cleanIds(customerIds);
  const out = new Map();
  const stop = ids.length ? await excelStopped(db) : null;
  if (!stop) return out;
  const [live, erpOf] = await Promise.all([adj ?? liveAdjustments(db, ids), erpIdsOf(db, ids)]);
  const lines = await excelLines(db, [...new Set([...erpOf.values()].filter(Boolean))], stop.day);
  for (const id of ids) {
    const excel = (lines.get(erpOf.get(id)) ?? []).map((l) => ({ source: "excel", date: l.date, amount: l.amount, confirmed: true, at: null, rep_ids: [], payment_ids: [], row_ids: [], parts: [] }));
    const list = [...liveEntries(live.get(id)), ...excel].sort(newestFirst);
    if (list.length) out.set(id, list);
  }
  return out;
}

/**
 * Map(customerId -> { date, amount }) of the newest CONFIRMED payment (a pending rep payment is not "the last payment"), for the card, the
 * lists and the task title. Empty Map while the Excel is live. The Excel side is only the newest line per customer (the server's copy of
 * the cashflow lines, else one row per customer from the table); `adj` as in paymentHistory.
 */
export async function lastPayments(db, customerIds, { adj = null } = {}) {
  const ids = cleanIds(customerIds);
  const out = new Map();
  const stop = ids.length ? await excelStopped(db) : null;
  if (!stop) return out;
  const [live, erpOf, copy] = await Promise.all([adj ?? liveAdjustments(db, ids), erpIdsOf(db, ids), cashflowByCustomer(db)]);
  const erpIds = [...new Set([...erpOf.values()].filter(Boolean))];
  const excelDays = await excelLastPaymentDays(db, erpIds, stop.day);
  let excelLast = new Map();
  if (copy) {
    for (const e of erpIds) {
      const l = lastPayment(copy.get(e), stop.day);
      if (l) excelLast.set(e, { date: l.date, amount: Math.round(Number(l.amount)) });
    }
  } else if (erpIds.length) {
    const { rows } = await db.query(
      `SELECT DISTINCT ON (erp_customer_id) erp_customer_id, to_char(cashflow_date, 'YYYY-MM-DD') AS date, round(amount_amd)::float8 AS amount
         FROM erp_cashflow_lines WHERE erp_customer_id = ANY($1) AND amount_amd > 0 AND cashflow_date <= $2::date
        ORDER BY erp_customer_id, cashflow_date DESC, id DESC`,
      [erpIds, stop.day]
    );
    excelLast = new Map(rows.map((r) => [r.erp_customer_id, { date: r.date, amount: r.amount }]));
  }
  for (const id of ids) {
    const app = liveEntries(live.get(id)).find((e) => e.confirmed);
    const excel = excelLast.get(erpOf.get(id));
    const last = laterOfExcelDay(app && (!excel || app.date >= excel.date) ? { date: app.date, amount: app.amount } : excel, excelDays.get(erpOf.get(id)));
    if (last) out.set(id, last);
  }
  return out;
}

/**
 * The money of one customer's history recorded since a moment (task closing, downpayment chaser): the live entries recorded at or after
 * `since`, + the Excel lines dated on or after `excelFromDay` (the Excel has days only). Pending rep payments count (money in hand).
 */
export function moneySince(entries, { since, excelFromDay, by = "recorded" }) {
  const at = new Date(since).getTime();
  const after = (t) => t != null && new Date(t).getTime() >= at;
  // by "recorded" (debt tasks): when the money was entered in the app. By "date" (downpayment chaser, Codex on #829): when it was PAID -- a
  // payment entered on the 23rd for the 12th does not cover an order of the 20th -- the payment's own moment, or the row's day for her
  // own remainder (on or after excelFromDay, like an Excel line)
  const counts = (x) => (by === "date" ? (x.paid_at != null ? after(x.paid_at) : x.day != null && x.day >= excelFromDay) : after(x.at));
  return (entries ?? []).reduce((sum, e) => {
    if (e.source === "excel") return e.date >= excelFromDay ? sum + e.amount : sum;
    // each piece by its own moment: one row may hold money recorded before the moment and money recorded after it
    if (e.parts?.length) return sum + e.parts.reduce((n, x) => n + (counts(x) ? x.amount : 0), 0);
    return counts(e) ? sum + e.amount : sum;
  }, 0);
}

/** The "not confirmed yet" part of KAD OS while stopped: the live debt's entries not confirmed (rep payments waiting for approval that no row
 *  of hers records -- one she already typed is her money, confirmed), { amount, count }. `adj` = that customer's liveAdjustments entry. */
export function pendingRepPayments(adj) {
  const open = liveEntries(adj).filter((e) => !e.confirmed);
  return { amount: open.reduce((s, e) => s + e.amount, 0), count: open.length };
}

/** The "not confirmed yet" orders of KAD OS while stopped: the app orders of the live debt the accountant has not marked RECORDED, less their
 *  decided returns (liveDebt.js LIVE_APP_ORDERS_SQL: delivered inside its window, not held by the Excel). `adj` = that customer's
 *  liveAdjustments entry. AMD. */
export async function deliveredNotRecordedAmd(db = pool, customerId, adj) {
  const orders = adj?.orders ?? [];
  if (!orders.length) return 0;
  const { rows } = await db.query("SELECT id FROM orders WHERE id = ANY($1) AND status = 'delivered'", [orders.map((o) => o.app_order_id)]);
  const delivered = new Set(rows.map((r) => r.id));
  return Math.round(orders.filter((o) => delivered.has(o.app_order_id)).reduce((s, o) => s + o.total, 0));
}

const DAY_MS = 86400000;
/** 'YYYY-MM-DD' + n days. */
export const shiftDay = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
