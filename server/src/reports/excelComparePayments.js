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
//   missing_in_app   nothing in the app, and adding it on the Cashflow screen with the Excel's date lowers the debt (tried: wouldCount)
//   blocked          nothing in the app, but added with the Excel's date it would NOT lower the debt: dated before the Excel stopped, the live
//                    debt takes it for a line of the last upload, or for an app payment settled as "in the Excel" (liveDebt.js
//                    settleLedger). Somebody told to add it would add it twice. how: 'add_on' (the day it counts on), 'move' (it is already on
//                    Cashflow without lowering the debt: give that row this day), 'approve' (the debt would take it for a rep's payment of
//                    the same amount that waits for approval: approve that one first), 'by_hand'. add_on and move are tried before they are said
//   unknown          the customer's ID is on no card: no debt to lower until there is one
//   missing_in_excel nothing in the Excel
//   reversed         taken back in the Excel itself (the same amount below zero within MATCH_DAYS): no money (only counted)
// Payments dated before the payments cutover are not compared (`from` of the answer): the live debt counts no Cashflow row from before it.
//   refunds          the other Excel rows below zero: counted apart, the history holds money received only
import { pool } from "../db/pool.js";
import { fillMissingRates, normalizeCashRow, readCashSheet, ymd } from "../money/cashflow.js";
import { paymentHistory, shiftDay } from "../money/customerPayments.js";
import { liveAdjustments } from "../money/liveDebt.js";
import { excelHasSame, markTwinChecked } from "../money/cashTwins.js";
import { excelStopped } from "../erp/excelStopped.js";
import { CompareError } from "./excelCompare.js";

const MATCH_DAYS = 5; // the books' own rule (payments2/matching.js, paymentExcelMatch.js)
const MAX_PARTS = 4; // the books' MAX_GROUP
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
  const counted = { rows: new Set(), payments: new Set(), bank: new Map() }; // what the history holds: cash_entries / payments ids, the rest by day
  const out = [];
  for (const c of customers) {
    for (const [i, p] of (history.get(c.id) ?? []).entries()) {
      if (p.date < first || p.date > last || p.amount <= 0) continue;
      out.push({ key: `${c.id}-${i}`, customer: `c${c.id}`, erp: c.erp, name: c.name, date: p.date, amount: p.amount, source: p.source, confirmed: p.confirmed });
      for (const id of p.row_ids) counted.rows.add(id);
      for (const id of p.payment_ids) counted.payments.add(id);
      for (const x of p.parts) {
        if (x.payment_id != null) continue;
        const k = `${c.id}|${x.day}|${x.amount}`;
        counted.bank.set(k, (counted.bank.get(k) ?? 0) + 1);
      }
    }
  }
  // the last upload's lines the history does not list: of customers the app does not know (no card), and any dated after the stop's day (typed
  // ahead, or a wrong date): the Excel's debt holds them all the same
  const known = new Map(customers.filter((c) => c.erp).map((c) => [c.erp, c]));
  const { rows: strangers } = await db.query(
    `SELECT id, btrim(erp_customer_id) AS erp, to_char(cashflow_date, 'YYYY-MM-DD') AS date, round(amount_amd)::float8 AS amount FROM erp_cashflow_lines
      WHERE amount_amd > 0 AND cashflow_date BETWEEN $1::date AND $2::date AND (cashflow_date > $3::date OR NOT (btrim(erp_customer_id) = ANY($4::text[])))`,
    [first, last, stopDay, [...known.keys()]]
  );
  for (const s of strangers) out.push({ key: `x-${s.id}`, customer: known.has(s.erp) ? `c${known.get(s.erp).id}` : `e${s.erp}`, erp: s.erp, name: known.get(s.erp)?.name ?? null, date: s.date, amount: s.amount, source: "excel", confirmed: true });
  return { app: out, customers: known, counted };
}

// 2 to MAX_PARTS of `list` that add up to `total`: the first found, or null.
function addsUp(list, total) {
  const l = list.slice(0, 12);
  const pick = [];
  const walk = (start, left) => {
    if (Math.abs(left) <= 1 && pick.length >= 2) return true;
    if (pick.length === MAX_PARTS || left < 1) return false;
    for (let i = start; i < l.length; i++) {
      pick.push(l[i]);
      if (walk(i + 1, left - l[i].amount)) return true;
      pick.pop();
    }
    return false;
  };
  return walk(0, total) ? [...pick] : null;
}

// The app's own records of this money that the history leaves out because they do not lower the debt (matched with a line of the last upload,
// settled as "in the Excel", from before the payments cutover, expired): of these customers, from `first` to `last`. `counted` = the ids the
// history does hold.
async function silentRecords(db, customerIds, first, last, counted) {
  if (!customerIds.length) return [];
  const { rows } = await db.query(
    `SELECT 'cashflow' AS source, e.id, c.id AS customer_id, to_char(e.entry_date, 'YYYY-MM-DD') AS date, round(e.amount_amd)::float8 AS amount
       FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND lower(k.name) = 'oil order'
       JOIN customers c ON c.id = e.customer_id OR btrim(c.erp_customer_id) = btrim(e.erp_customer_id)
      WHERE e.origin <> 'excel' AND e.amount_amd > 0 AND c.id = ANY($1::int[]) AND e.entry_date BETWEEN $2::date AND $3::date
     UNION ALL
     SELECT 'rep', p.id, p.customer_id, to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD'), round(p.amount_amd)::float8 FROM payments p
      WHERE p.customer_id = ANY($1::int[]) AND p.status IN ('pending', 'approved') AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $2::date AND $3::date
     UNION ALL
     SELECT cp.method, cp.id, cp.customer_id, to_char(cp.pay_day, 'YYYY-MM-DD'), round(cp.amount_amd)::float8 FROM customer_payments cp
      WHERE cp.customer_id = ANY($1::int[]) AND cp.legacy_payment_id IS NULL AND cp.voided_at IS NULL AND cp.method IN ('bank', 'card') AND cp.pay_day BETWEEN $2::date AND $3::date`,
    [customerIds, first, last]
  );
  // (a bank / card payment has no id in the history: known by its customer, day and amount)
  const bank = new Map(counted.bank);
  return rows.filter((r) => {
    if (r.source === "cashflow") return !counted.rows.has(r.id);
    if (r.source === "rep") return !counted.payments.has(r.id);
    const k = `${r.customer_id}|${r.date}|${r.amount}`;
    if (!bank.get(k)) return true;
    bank.set(k, bank.get(k) - 1);
    return false;
  });
}

// Would each payment, added on the Cashflow screen dated `day`, lower the debt? Tried for real and rolled back: the rows go in as that screen
// makes them (a second movement beside the same Excel one is confirmed there, cashTwins.js) and the live debt says which it takes off.
// tries: [{ customer_id, erp_customer_id, day, amount }] -> Set of the ones that count.
async function wouldCount(tries) {
  const counted = new Set();
  if (!tries.length) return counted;
  const client = await pool.connect();
  let broken;
  try {
    await client.query("BEGIN");
    const { rows: [cat] } = await client.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order' ORDER BY id LIMIT 1");
    if (!cat) return counted;
    const byRow = new Map();
    for (const x of tries) {
      const v = { entry_date: x.day, amount: x.amount, currency: "AMD", erp_customer_id: x.erp_customer_id, category_id: cat.id, account_id: null };
      const { rows: [row] } = await client.query(
        "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, origin) VALUES ($1, $2, 'AMD', $2, $3, $4, 'manual') RETURNING id",
        [x.day, x.amount, cat.id, x.erp_customer_id]
      );
      if (await excelHasSame(v, client)) await markTwinChecked(client, row.id, null);
      byRow.set(row.id, x);
    }
    const live = await liveAdjustments(client, [...new Set(tries.map((x) => x.customer_id))]);
    for (const adj of live.values()) for (const item of adj.ledger_items ?? []) if (item.kind === "ledger" && byRow.get(item.id)?.amount === item.amount) counted.add(byRow.get(item.id));
    return counted;
  } catch (err) {
    broken = err;
    throw err;
  } finally {
    await client.query("ROLLBACK").catch((err) => (broken = err));
    client.release(broken);
  }
}

// Would the debt drop by the row's amount if this Cashflow row carried `day`? The same way: changed, read, rolled back.
async function moveCounts({ id, customer_id, amount }, day) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query("BEGIN");
    const off = async () => (await liveAdjustments(client, [customer_id])).get(customer_id)?.payments_amd ?? 0;
    const before = await off();
    // a row that records an app payment is read-only on the Cashflow screen
    const { rowCount } = await client.query("UPDATE cash_entries e SET entry_date = $2 WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.cash_entry_id = e.id)", [id, day]);
    return rowCount > 0 && Math.abs((await off()) - before - amount) <= 1;
  } catch (err) {
    broken = err;
    throw err;
  } finally {
    await client.query("ROLLBACK").catch((err) => (broken = err));
    client.release(broken);
  }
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
  // several smaller app payments nobody explains, close to it: perhaps its parts
  for (const e of excel) {
    const around = usedE.has(e) ? [] : near(e, app, usedA).filter((a) => a.source !== "excel" && a.amount < e.amount);
    if (around.reduce((n, a) => n + a.amount, 0) * 3 >= e.amount) put("perhaps", [e], around);
  }
  for (const e of excel) if (!usedE.has(e)) put("missing_in_app", [e], []);
  for (const a of app) if (!usedA.has(a)) put("missing_in_excel", [], [a]);
  return groups;
}

/** The lists described above for from..to (YYYY-MM-DD, both included), or null while the Excel is live. `sheet` = parsePaymentsSheet's result. */
export async function comparePayments(sheet, { from: asked, to }, db = pool) {
  const stop = await excelStopped(db);
  if (!stop) return null;
  const { rows: [{ cutover }] } = await db.query("SELECT to_char(COALESCE((SELECT payments_cutover FROM app_settings WHERE id = 1), DATE '2026-11-01'), 'YYYY-MM-DD') AS cutover");
  const from = asked < cutover ? cutover : asked;
  // the rows around the period too: a payment dated on both sides of its edge still finds its pair
  const first = shiftDay(from, -LATE_DAYS);
  const last = shiftDay(to, LATE_DAYS);
  const around = sheet.payments.filter((p) => p.date >= first && p.date <= last);
  const { app, customers, counted } = await appPayments(db, around, from, to, stop.day);
  const excel = around.map((p) => {
    const c = customers.get(p.erp_customer_id);
    return { ...p, customer_id: c?.id ?? null, customer: c ? `c${c.id}` : `e${p.erp_customer_id}`, name: c?.name ?? null };
  });
  const inPeriod = (x) => x.date >= from && x.date <= to;
  const out = { missing_in_app: [], blocked: [], unknown: [], perhaps: [], not_approved: [], missing_in_excel: [], same: { count: 0, amount: 0 }, in_copy: { count: 0, amount: 0 }, reversed: { count: 0, amount: 0 } };
  const groups = pairPayments(excel, app);
  // taken back in the Excel itself: no money came. A refund the last upload holds is in the Excel's debt already; each other one takes back the
  // nearest payment of its amount, an earlier one first -- which may well be one the app has: then nothing here is reversed
  const { rows: heldRefunds } = await db.query(
    `SELECT btrim(erp_customer_id) AS erp, to_char(cashflow_date, 'YYYY-MM-DD') AS date, round(-amount_amd)::float8 AS amount FROM erp_cashflow_lines
      WHERE amount_amd < 0 AND cashflow_date BETWEEN $1::date AND $2::date`,
    [first, last]
  );
  const refunds = sheet.refunds.filter((r) => {
    const i = heldRefunds.findIndex((h) => h.erp === r.erp_customer_id && h.date === r.date && Math.abs(h.amount - r.amount) <= 1);
    if (i >= 0) heldRefunds.splice(i, 1);
    return i < 0;
  });
  const takenBack = new Set();
  const spent = new Set();
  for (const r of refunds) {
    const e = excel
      .filter((x) => !takenBack.has(x) && x.erp_customer_id === r.erp_customer_id && Math.abs(x.amount - r.amount) <= 1 && days(x.date, r.date) <= MATCH_DAYS)
      .sort((a, b) => Number(a.date > r.date) - Number(b.date > r.date) || days(a.date, r.date) - days(b.date, r.date))[0];
    if (!e) continue;
    takenBack.add(e);
    spent.add(r);
  }
  const missing = [];
  for (const g of groups) {
    if (g.kind !== "missing_in_app") continue;
    const e = g.excel[0];
    if (takenBack.has(e)) g.kind = "reversed";
    else if (!e.customer_id) g.kind = "unknown";
    else if (inPeriod(e)) missing.push({ g, customer_id: e.customer_id, erp_customer_id: e.erp_customer_id, day: e.date, amount: e.amount });
  }
  // a record of exactly this money the debt does not count: this payment's own when it is nearer to it than to a line of the last upload
  const nextDay = shiftDay(stop.day, 1);
  const silent = await silentRecords(db, [...new Set(missing.map((x) => x.customer_id))], shiftDay(from, -MATCH_DAYS), shiftDay(to, MATCH_DAYS), counted);
  const uploaded = app.filter((a) => a.source === "excel");
  const used = new Set();
  const fresh = [];
  for (const x of missing) {
    const own = silent
      .filter((r) => !used.has(r) && r.customer_id === x.customer_id && Math.abs(r.amount - x.amount) <= 1 && days(r.date, x.day) <= MATCH_DAYS
        && !uploaded.some((a) => a.customer === `c${x.customer_id}` && Math.abs(a.amount - r.amount) <= 1 && days(a.date, r.date) <= days(r.date, x.day)))
      .sort((a, b) => Number(b.source === "cashflow") - Number(a.source === "cashflow") || days(a.date, x.day) - days(b.date, x.day))[0];
    if (!own) {
      fresh.push(x);
      continue;
    }
    used.add(own);
    const movable = own.source === "cashflow" && own.date <= stop.day && (await moveCounts(own, nextDay));
    Object.assign(x.g, { kind: "blocked", how: movable ? "move" : "by_hand", day: movable ? nextDay : null, app: [{ ...own, customer: `c${x.customer_id}`, confirmed: true }] });
  }
  const counts = await wouldCount(fresh);
  const later = fresh.filter((x) => !counts.has(x)).map((x) => ({ ...x, day: nextDay }));
  const countsLater = await wouldCount(later);
  const waiting = groups.filter((g) => g.kind === "not_approved").flatMap((g) => g.app).concat(groups.filter((g) => g.kind === "missing_in_excel" && !g.app[0].confirmed).map((g) => g.app[0]));
  for (const x of later) {
    const rep = waiting.find((a) => a.customer === `c${x.customer_id}` && Math.abs(a.amount - x.amount) <= 1);
    const own = missing.find((m) => m.g === x.g);
    if (rep && days(rep.date, own.day) <= MATCH_DAYS) Object.assign(x.g, { kind: "blocked", how: "approve", day: null });
    else Object.assign(x.g, { kind: "blocked", ...(countsLater.has(x) ? { how: "add_on", day: x.day } : { how: "by_hand", day: null }) });
  }
  for (const g of groups) {
    const held = g.excel.filter(inPeriod);
    if (["same", "in_copy", "reversed"].includes(g.kind)) {
      out[g.kind].count += held.length;
      out[g.kind].amount += held.reduce((n, e) => n + e.amount, 0);
      continue;
    }
    if (!held.length && !g.app.some(inPeriod)) continue;
    const who = g.excel[0] ?? g.app[0];
    const other = g.excel.length && g.app.length && g.app[0].customer !== g.excel[0].customer;
    out[g.kind].push({
      customer_name: who.name, erp_customer_id: who.erp_customer_id ?? who.erp ?? "", ...(g.kind === "blocked" ? { how: g.how, day: g.day } : {}),
      excel: g.excel.map((e) => ({ order_id: e.account ?? "", date: e.date, amount: e.amount, row: e.row })),
      app: g.app.map((a) => ({ source: a.source, date: a.date, amount: a.amount, confirmed: a.confirmed, ...(other ? { customer_name: a.name ?? a.erp ?? "" } : {}) })),
    });
  }
  const newest = (r) => (r.excel[0] ?? r.app[0]).date;
  for (const k of ["missing_in_app", "blocked", "unknown", "perhaps", "not_approved", "missing_in_excel"]) out[k].sort((a, b) => newest(b).localeCompare(newest(a)));
  const total = (list) => ({ count: list.length, amount: list.reduce((n, p) => n + p.amount, 0) });
  return {
    ...out, from, skipped: sheet.skipped.filter((d) => d == null || (d >= from && d <= to)).length, refunds: total(sheet.refunds.filter((r) => inPeriod(r) && !spent.has(r))),
    excel: { ...total(sheet.payments.filter(inPeriod)), last_day: sheet.payments.reduce((d, p) => (p.date > d ? p.date : d), "") || null },
  };
}
