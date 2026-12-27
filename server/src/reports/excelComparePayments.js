// "Compare with Excel", the payments (owner, 2026-12-27: "yes, start the payments comparison"): the customer payments of the picked workbook
// ("Oil order" rows of its Cashflow sheet) next to the app's. It only reads. The app's side is the one payment history the live debt itself
// is made of (money/customerPayments.js: her Cashflow rows, bank / card payments and rep payments, a pair counted once, + the lines of the
// last Excel upload), so "missing in the app" means exactly: this money does not lower the customer's debt. That history exists once the
// Excel is stopped; while it is live the answer is null.
//
// Every Excel payment of the period ends in one list, and so does every app payment of it:
//   same           one app payment of the same customer and amount within MATCH_DAYS days (only counted)
//   in_copy        the last Excel upload holds it, so it already lowers the debt: nobody may enter it again (only counted)
//   not_approved   both have it, the rep's payment waits for approval in the app
//   perhaps        no exact pair, but an app payment nobody explains is near: the same customer (one typed as several, several as one, another
//                  amount or a day further off), or another customer with exactly this amount (typed under the wrong customer): a check
//   missing_in_app / missing_in_excel   nothing on the other side
//   refunds        Excel rows below zero: counted apart, the history holds money received only
import { pool } from "../db/pool.js";
import { fillMissingRates, normalizeCashRow, readCashSheet, ymd } from "../money/cashflow.js";
import { paymentHistory, shiftDay } from "../money/customerPayments.js";
import { excelStopped } from "../erp/excelStopped.js";
import { CompareError } from "./excelCompare.js";

const MATCH_DAYS = 5; // the books' own rule (payments2/matching.js, paymentExcelMatch.js)
const NEAR_DAYS = 14; // another amount of the same size
const LATE_DAYS = 60; // exactly the same amount
const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

/** The customer payments of the workbook: { payments: [{ row, erp_customer_id, date, amount, account }], refunds: [...], skipped: [date or null] }. */
export function parsePaymentsSheet(workbook) {
  let raw;
  try {
    raw = readCashSheet(workbook);
  } catch (err) {
    throw new CompareError(err.message);
  }
  const out = { payments: [], refunds: [], skipped: [] };
  const rows = [];
  for (const r of raw) {
    if (String(r.for ?? "").trim().toLowerCase() !== "oil order") continue;
    const n = normalizeCashRow(r);
    if (n.skip || !n.erp_customer_id) out.skipped.push(n.date ?? ymd(r.date));
    else rows.push({ ...n, row: r.excel_row });
  }
  fillMissingRates(rows);
  for (const n of rows) {
    const p = { row: n.row, erp_customer_id: n.erp_customer_id, date: n.date, amount: Math.round(Math.abs(n.amount_amd)), account: n.account };
    if (n.fx_missing) out.skipped.push(n.date);
    else if (p.amount > 0) (n.amount_amd < 0 ? out.refunds : out.payments).push(p);
  }
  return out;
}

// The app's payments around the period, one entry per piece of money: { key, erp, name, date, amount, source, confirmed, account }.
async function appPayments(db, excel, from, to, stopDay) {
  const first = shiftDay(from, -LATE_DAYS);
  const last = shiftDay(to, LATE_DAYS);
  const erpIds = [...new Set(excel.map((e) => e.erp_customer_id))];
  // everyone with money around the period on either side; the history then decides what counts
  const { rows: customers } = await db.query(
    `SELECT c.id, c.name, btrim(c.erp_customer_id) AS erp FROM customers c
      WHERE btrim(c.erp_customer_id) = ANY($1::text[])
         OR c.id IN (SELECT customer_id FROM payments WHERE (payment_date AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $2::date AND $3::date)
         OR c.id IN (SELECT customer_id FROM customer_payments WHERE pay_day BETWEEN $2::date AND $3::date)
         OR c.id IN (SELECT customer_id FROM cash_entries WHERE entry_date BETWEEN $2::date AND $3::date)
         OR btrim(c.erp_customer_id) IN (SELECT btrim(erp_customer_id) FROM cash_entries WHERE entry_date BETWEEN $2::date AND $3::date AND origin <> 'excel')
         OR btrim(c.erp_customer_id) IN (SELECT btrim(erp_customer_id) FROM erp_cashflow_lines WHERE cashflow_date BETWEEN $2::date AND $3::date)`,
    [erpIds, first, last]
  );
  const history = await paymentHistory(db, customers.map((c) => c.id));
  const out = [];
  for (const c of customers) {
    for (const [i, p] of (history.get(c.id) ?? []).entries()) {
      if (p.date < first || p.date > last || p.amount <= 0) continue;
      out.push({ key: `${c.id}-${i}`, customer: `c${c.id}`, erp: c.erp, name: c.name, date: p.date, amount: p.amount, source: p.source, confirmed: p.confirmed });
    }
  }
  // the last upload's lines of customers the app does not know (no card, no history)
  const known = new Set(customers.map((c) => c.erp));
  const { rows: strangers } = await db.query(
    `SELECT id, btrim(erp_customer_id) AS erp, to_char(cashflow_date, 'YYYY-MM-DD') AS date, round(amount_amd)::float8 AS amount FROM erp_cashflow_lines
      WHERE amount_amd > 0 AND cashflow_date BETWEEN $1::date AND LEAST($2::date, $3::date) AND NOT (btrim(erp_customer_id) = ANY($4::text[]))`,
    [first, last, stopDay, [...known].filter(Boolean)]
  );
  for (const s of strangers) out.push({ key: `x-${s.id}`, customer: `e${s.erp}`, erp: s.erp, name: null, date: s.date, amount: s.amount, source: "excel", confirmed: true });
  return { app: out, customers: new Map(customers.filter((c) => c.erp).map((c) => [c.erp, c])) };
}

// 2 or 3 of `list` that add up to `total`: the first found, or null.
function addsUp(list, total) {
  const l = list.slice(0, 12);
  for (let i = 0; i < l.length; i++) {
    for (let j = i + 1; j < l.length; j++) {
      const two = l[i].amount + l[j].amount;
      if (Math.abs(two - total) <= 1) return [l[i], l[j]];
      for (let k = j + 1; k < l.length; k++) if (Math.abs(two + l[k].amount - total) <= 1) return [l[i], l[j], l[k]];
    }
  }
  return null;
}

/** Pure: who answers for whom. `excel` and `app` rows carry customer, date, amount (app: source, confirmed). -> [{ kind, excel: [], app: [] }] */
export function pairPayments(excel, app) {
  const groups = [];
  const usedE = new Set();
  const usedA = new Set();
  const put = (kind, es, as) => {
    es.forEach((e) => usedE.add(e));
    as.forEach((a) => usedA.add(a));
    groups.push({ kind, excel: es, app: as });
  };
  const bucket = (list, keyOf) => {
    const m = new Map();
    for (const x of list) m.set(keyOf(x), [...(m.get(keyOf(x)) ?? []), x]);
    return m;
  };
  // the closest pairs first, one to one. ok(e, a) -> a rank (lower = surer) or null
  const pass = (keyE, keyA, rank, kindOf) => {
    const byKey = bucket(app.filter((a) => !usedA.has(a)), keyA);
    const found = [];
    for (const e of excel) {
      if (usedE.has(e)) continue;
      for (const a of byKey.get(keyE(e)) ?? []) {
        const r = rank(e, a);
        if (r != null) found.push({ e, a, r, far: days(e.date, a.date), gap: Math.abs(e.amount - a.amount) });
      }
    }
    found.sort((x, y) => x.r - y.r || x.gap - y.gap || x.far - y.far);
    for (const { e, a } of found) if (!usedE.has(e) && !usedA.has(a)) put(kindOf(a), [e], [a]);
  };
  const equal = (e, a) => Math.abs(e.amount - a.amount) <= 1;
  const own = (x) => x.customer;
  const kind = (a) => (a.source === "excel" ? "in_copy" : a.confirmed ? "same" : "not_approved");
  // 1. the line of the last upload itself (same day), then the same amount within the books' days
  pass(own, own, (e, a) => (equal(e, a) && a.source === "excel" && e.date === a.date ? 0 : null), kind);
  pass(own, own, (e, a) => (equal(e, a) && days(e.date, a.date) <= MATCH_DAYS ? 0 : null), kind);
  // 2. one typed as several, several as one
  const near = (x, list, used) => list.filter((y) => !used.has(y) && y.customer === x.customer && days(x.date, y.date) <= MATCH_DAYS);
  for (const e of excel) {
    const parts = usedE.has(e) ? null : addsUp(near(e, app, usedA), e.amount);
    if (parts) put("perhaps", [e], parts);
  }
  for (const a of app) {
    const parts = usedA.has(a) ? null : addsUp(near(a, excel, usedE), a.amount);
    if (parts) put("perhaps", parts, [a]);
  }
  // 3. what is unexplained on both sides: the same customer first, then exactly this amount under another customer
  const sameSize = (e, a) => Math.min(e.amount, a.amount) * 3 >= Math.max(e.amount, a.amount);
  pass(own, own, (e, a) => (equal(e, a) && days(e.date, a.date) <= LATE_DAYS ? 0 : sameSize(e, a) && days(e.date, a.date) <= NEAR_DAYS ? 1 : null), () => "perhaps");
  pass((e) => e.amount, (a) => a.amount, (e, a) => (a.source !== "excel" && days(e.date, a.date) <= MATCH_DAYS ? 0 : null), () => "perhaps");
  for (const e of excel) if (!usedE.has(e)) put("missing_in_app", [e], []);
  for (const a of app) if (!usedA.has(a)) put("missing_in_excel", [], [a]);
  return groups;
}

/** The lists described above for from..to (YYYY-MM-DD, both included), or null while the Excel is live. `sheet` = parsePaymentsSheet's result. */
export async function comparePayments(sheet, { from, to }, db = pool) {
  const stop = await excelStopped(db);
  if (!stop) return null;
  // the rows around the period too: a payment dated on both sides of its edge still finds its pair
  const first = shiftDay(from, -LATE_DAYS);
  const last = shiftDay(to, LATE_DAYS);
  const around = sheet.payments.filter((p) => p.date >= first && p.date <= last);
  const { app, customers } = await appPayments(db, around, from, to, stop.day);
  const excel = around.map((p) => {
    const c = customers.get(p.erp_customer_id);
    return { ...p, customer: c ? `c${c.id}` : `e${p.erp_customer_id}`, name: c?.name ?? null };
  });
  const inPeriod = (x) => x.date >= from && x.date <= to;
  const out = { missing_in_app: [], perhaps: [], not_approved: [], missing_in_excel: [], same: { count: 0, amount: 0 }, in_copy: { count: 0, amount: 0 } };
  for (const g of pairPayments(excel, app)) {
    const held = g.excel.filter(inPeriod);
    if (g.kind === "same" || g.kind === "in_copy") {
      out[g.kind].count += held.length;
      out[g.kind].amount += held.reduce((n, e) => n + e.amount, 0);
      continue;
    }
    if (!held.length && !g.app.some(inPeriod)) continue;
    const who = g.excel[0] ?? g.app[0];
    const other = g.excel.length && g.app.length && g.app[0].customer !== g.excel[0].customer;
    out[g.kind].push({
      customer_name: who.name, erp_customer_id: who.erp_customer_id ?? who.erp ?? "",
      excel: g.excel.map((e) => ({ order_id: e.account ?? "", date: e.date, amount: e.amount, row: e.row })),
      app: g.app.map((a) => ({ source: a.source, date: a.date, amount: a.amount, confirmed: a.confirmed, ...(other ? { customer_name: a.name ?? a.erp ?? "" } : {}) })),
    });
  }
  const newest = (r) => (r.excel[0] ?? r.app[0]).date;
  for (const k of ["missing_in_app", "perhaps", "not_approved", "missing_in_excel"]) out[k].sort((a, b) => newest(b).localeCompare(newest(a)));
  const total = (list) => ({ count: list.length, amount: list.reduce((n, p) => n + p.amount, 0) });
  return {
    ...out, skipped: sheet.skipped.filter((d) => d == null || (d >= from && d <= to)).length, refunds: total(sheet.refunds.filter(inPeriod)),
    excel: { ...total(sheet.payments.filter(inPeriod)), last_day: sheet.payments.reduce((d, p) => (p.date > d ? p.date : d), "") || null },
  };
}
