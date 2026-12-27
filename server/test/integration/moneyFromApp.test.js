// Plan step X5c-A (owner decisions 2026-12-27): money figures from the app once the Excel stopped --
//   - the credit-limit suggestion counts the app's DELIVERED sales net of returns (reports/appSales.js), never an undelivered order, and the
//     "without a limit" count of Operations control matches the suggestion list (customers without an ERP id too);
//   - debt as of a day after the stop (Debt balances, Customer debt report) = the live debt with what came after the day undone
//     (money/debtAsOf.js): as of today it IS the live debt for every customer; a customer without an ERP id is included;
//   - the Payments report lists every payment the live debt counts, by kind, each once (a rep payment and its Cashflow row are one row);
//   - Legacy balances read the last payment and the sales from the app; the customer debt report's last payment is the payment history's.
// While the Excel is live every reader answers as before. Made-up data only. Runs alone (isolated-tests.txt): it sets the company-wide
// "Excel stopped" setting and compares company-wide lists.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder, trackPayment } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { forgetAppSaleLines } from "../../src/reports/appSaleLines.js";
import { liveAdjustments, liveDebtMap } from "../../src/money/liveDebt.js";
import { debtAsOfMap } from "../../src/money/debtAsOf.js";
import { creditLimitSuggestions } from "../../src/orders/creditLimitSuggest.js";
import { paymentsFromApp } from "../../src/money/paymentsReport.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now().toString(36).slice(-6);
const STOP_AT = "2026-12-11T06:00:00Z"; // 10:00 Yerevan
const LAST_DAY = "2026-12-09";
const PAST = "2026-12-18";
const noon = (day) => `${day}T12:00:00+04:00`;
const today = yerevanToday();

const users = {};
let cookie;
let oilCat;
let settingsBefore;
let seq = 0;
const c = {};

async function setStopped(on) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $1 WHERE id = 1", [STOP_AT, LAST_DAY]);
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
  forgetAppSaleLines();
}
async function both(fn) {
  await setStopped(false);
  const live = await fn();
  await setStopped(true);
  const stopped = await fn();
  return { live, stopped };
}
async function customer(key, { erp = true, debt = null, balance0 = null, lastPaid = null } = {}) {
  const erpId = erp ? `X5C${key}${stamp}` : null;
  c[key] = await createCustomer({ created_by: users.admin.id, name: `X5c ${key} ${stamp}`, ...(erpId ? { erp_customer_id: erpId } : {}) });
  if (erpId && debt != null) {
    await pool.query("INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, balance0_amd, last_payment_date) VALUES ($1, $2, $3, $4, $5)", [erpId, c[key].name, debt, balance0, lastPaid]);
  }
  return c[key];
}
// an app order delivered on `day` (noon Yerevan), or made that day and not delivered
async function order(cu, day, total, { status = "delivered", matched = null } = {}) {
  const done = ["delivered", "recorded"].includes(status);
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, recorded, total_amd, order_code, created_at, updated_at, erp_matched_order_id)
     VALUES ($1, $2, $3, $3 = 'recorded', $4, $5, $6::timestamptz - interval '1 day', $6::timestamptz, $7) RETURNING id`,
    [cu.id, users.admin.id, status, total, `X5C-${stamp}-${(seq += 1)}`, noon(day), matched]
  );
  trackOrder(o.id);
  if (done) await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'on_the_way', 'delivered', $2)", [o.id, noon(day)]);
  return o.id;
}
const returnOf = (orderId, cu, day, credit) =>
  pool.query(
    `INSERT INTO order_returns (order_id, customer_id, kind, status, reason, order_status_at_request, credit_amd, requested_at, decided_at)
     VALUES ($1, $2, 'return', 'approved', 'other', 'delivered', $3, $4, $4)`,
    [orderId, cu.id, credit, noon(day)]
  );
async function repPayment(cu, day, amount, status = "pending") {
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, $2, $3, $4, $5, 'X5c Rep', $6, $5, $5) RETURNING id`,
    [cu.id, cu.name, amount, noon(day), users.rep.id, status]
  );
  trackPayment(p.id);
  return p.id;
}
const bankPayment = (cu, day, amount) =>
  pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, created_by, source)
     VALUES ($1, $2, $3, $4, $5, 'bank', $6, $6, 'bank')`,
    [cu.id, cu.name, amount, noon(day), day, users.accountant.id]
  );
async function cashRow(cu, day, amount, { origin = "manual", byId = false } = {}) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, customer_id, origin, created_by)
     VALUES ($1, $2, 'AMD', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [day, amount, oilCat, byId ? null : cu.erp_customer_id, byId ? cu.id : null, origin, users.accountant.id]
  );
  return r.id;
}
const excelPayment = (cu, day, amount) => pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, $2, $3)", [cu.erp_customer_id, day, amount]);
const excelOrder = (cu, id, day, revenue) =>
  pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, qty, revenue_amd) VALUES ($1, $2, $3, 'X5CP', 'Castrol', 'Edge', 1, $4)", [cu.erp_customer_id, id, day, revenue]);
const get = async (path) => {
  const r = await apiRequest(path, { cookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const mine = (rows, key = "internal_customer_id") => new Map(rows.filter((r) => Object.values(c).some((x) => x.id === r[key])).map((r) => [r[key], r]));

test.before(async () => {
  await startTestServer();
  settingsBefore = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  for (const role of ["admin", "accountant", "sales_manager"]) users[role] = await createUser(role);
  users.rep = users.sales_manager;
  cookie = await loginAs(users.admin.email);
  oilCat = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order'")).rows[0]?.id
    ?? (await pool.query("INSERT INTO cash_categories (name, kind) VALUES ('Oil order', 'income') RETURNING id")).rows[0].id;

  // A: Excel debt 100,000 (balance0 109,000 - its Excel payment 9,000 on 5 Dec); after the stop: an order of 15 Dec (50,000, 10,000 of it
  // returned on 20 Dec), one of 22 Dec (30,000), an undelivered one; a rep payment of 16 Dec with the Cashflow row the app made for it,
  // her own row of 19 Dec, a bank payment of 21 Dec, a rep payment of 23 Dec waiting for approval
  const a = await customer("A", { debt: 100000, balance0: 109000, lastPaid: "2026-12-05" });
  await excelPayment(a, "2026-12-05", 9000);
  const o1 = await order(a, "2026-12-15", 50000);
  await returnOf(o1, a, "2026-12-20", 10000);
  await order(a, "2026-12-22", 30000);
  await order(a, "2026-12-16", 40000, { status: "confirmed" });
  const pair = await repPayment(a, "2026-12-16", 20000, "approved");
  const row = await cashRow(a, "2026-12-16", 20000, { origin: "app", byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, 20000, 'app')", [pair, row]);
  await cashRow(a, "2026-12-19", 7000);
  await bankPayment(a, "2026-12-21", 15000);
  await repPayment(a, "2026-12-23", 5000);
  // B: no ERP id -- an order of 14 Dec (60,000), her row of 24 Dec (25,000)
  const b = await customer("B", { erp: false });
  await order(b, "2026-12-14", 60000);
  await cashRow(b, "2026-12-24", 25000, { byId: true });
  // C: Excel debt 50,000 = an Excel order the app order is linked to; its return decided on 21 Dec (12,000) the Excel can no longer book
  const cc = await customer("C", { debt: 50000, balance0: 0, lastPaid: "2026-11-01" });
  await excelOrder(cc, `X5CX-${stamp}-1`, "2026-12-05", 50000);
  const held = await order(cc, "2026-12-04", 50000, { status: "recorded", matched: `X5CX-${stamp}-1` });
  await returnOf(held, cc, "2026-12-21", 12000);
  // D: credit suggestion -- Excel 1,200,000 in the last 6 months; app: delivered 600,000 less a 120,000 return; 900,000 not delivered
  const d = await customer("D", { debt: 0, balance0: 0 });
  await excelOrder(d, `X5CX-${stamp}-2`, "2026-11-01", 1200000);
  const od = await order(d, "2026-12-15", 600000);
  await returnOf(od, d, "2026-12-17", 120000);
  await order(d, "2026-12-20", 900000, { status: "confirmed" });
  // E: no ERP id, no limit, no history (the 300,000 floor)
  await customer("E", { erp: false });
  // F: legacy (opening balance 150,000 of 200,000), "never paid" by the Excel; after the stop her row of 20 Dec and a sale of 22 Dec
  const f = await customer("F", { debt: 200000, balance0: 150000 });
  await cashRow(f, "2026-12-20", 10000);
  await order(f, "2026-12-22", 40000);
  // G: "never paid" by the Excel, a recent Excel order; paid by bank on 20 Dec -> no longer legacy once stopped
  const g = await customer("G", { debt: 80000, balance0: 0 });
  await excelOrder(g, `X5CX-${stamp}-3`, "2026-12-01", 80000);
  await bankPayment(g, "2026-12-20", 30000);
  // H (review M1): Excel debt 100,000 with 30,000 of it frozen; a bank payment of 20 Dec (10,000)
  const h = await customer("H", { debt: 100000, balance0: 100000, lastPaid: "2026-11-01" });
  await pool.query("UPDATE customers SET frozen_credit_amd = 30000 WHERE id = $1", [h.id]);
  await bankPayment(h, "2026-12-20", 10000);
  // I (review M2): the workbook's last payment day (8 Dec) is newer than its Cashflow lines (20 Nov); legacy (opening 90 % of the debt)
  const i = await customer("I", { debt: 100000, balance0: 90000, lastPaid: "2026-12-08" });
  await excelPayment(i, "2026-11-20", 5000);
  // K (review L1): a rep payment of 16 Dec that her Cashflow row of 19 Dec records; Excel debt 50,000
  const k = await customer("K", { debt: 50000, balance0: 50000, lastPaid: "2026-11-01" });
  const kPay = await repPayment(k, "2026-12-16", 20000, "approved");
  const kRow = await cashRow(k, "2026-12-19", 20000, { origin: "app", byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, 20000, 'app')", [kPay, kRow]);
  // M (Codex on #851): one Cashflow row of 19 Dec (50,000) records a rep payment of 16 Dec (20,000) and one of 19 Dec (30,000)
  const m = await customer("M", { debt: 100000, balance0: 100000, lastPaid: "2026-11-01" });
  const m16 = await repPayment(m, "2026-12-16", 20000, "approved");
  const m19 = await repPayment(m, "2026-12-19", 30000, "approved");
  const mRow = await cashRow(m, "2026-12-19", 50000, { origin: "app", byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $3, 20000, 'app'), ($2, $3, 30000, 'app')", [m16, m19, mRow]);
  // L (review L4): an Excel order of 600,000 (20 Nov) the app order is linked to; 200,000 of it returned on 20 Dec
  const l = await customer("L", { debt: 0, balance0: 0 });
  await excelOrder(l, `X5CX-${stamp}-4`, "2026-11-20", 600000);
  const lHeld = await order(l, "2026-11-20", 600000, { status: "recorded", matched: `X5CX-${stamp}-4` });
  await returnOf(lHeld, l, "2026-12-20", 200000);
  // an Excel payment line of an ERP id no app customer has (review L3)
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, '2026-12-03', 4000)", [`X5CORPHAN${stamp}`]);
});

test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [
    settingsBefore.excel_stopped_at, settingsBefore.excel_last_order_day, settingsBefore.excel_stopped_set_at,
  ]);
  forgetExcelStopped();
  const ids = Object.values(c).map((x) => x.id);
  const erpIds = Object.values(c).map((x) => x.erp_customer_id).filter(Boolean);
  await pool.query("DELETE FROM payment_cash_links WHERE cash_entry_id IN (SELECT id FROM cash_entries WHERE customer_id = ANY($1) OR erp_customer_id = ANY($2))", [ids, erpIds]);
  await pool.query("DELETE FROM cash_entries WHERE customer_id = ANY($1) OR erp_customer_id = ANY($2)", [ids, erpIds]);
  await pool.query("DELETE FROM customer_payments WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM order_returns WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1))", [ids]);
  await pool.query("DELETE FROM orders WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = ANY($1)", [erpIds]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = ANY($1)", [[...erpIds, `X5CORPHAN${stamp}`]]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [erpIds]);
  await cleanupAll();
  await stopTestServer();
});

test("credit suggestion: + delivered app sales net of returns once stopped, never an undelivered order; the count matches the list", async () => {
  const s = await both(() => creditLimitSuggestions(pool));
  const dLive = s.live.find((r) => r.customer_id === c.D.id);
  const dStopped = s.stopped.find((r) => r.customer_id === c.D.id);
  assert.equal(dLive.monthly_avg_amd, 200000, "live: the Excel's 1,200,000 / 6");
  assert.equal(dLive.suggested_amd, 400000);
  assert.equal(dStopped.monthly_avg_amd, 280000, "stopped: + (600,000 - 120,000) / 6; the 900,000 not delivered adds nothing");
  assert.equal(dStopped.suggested_amd, 600000); // 280,000 x 45/30 x 1.25 = 525,000 -> 600,000
  assert.equal(s.live.some((r) => r.customer_id === c.E.id), false, "live: customers with an ERP code only");
  const e = s.stopped.find((r) => r.customer_id === c.E.id);
  assert.deepEqual([e.suggested_amd, e.has_history], [300000, false], "a customer with no history keeps the floor");
  // review L4: a return decided after the stop on an order the Excel holds comes off: (600,000 - 200,000) / 6
  assert.equal(s.live.find((r) => r.customer_id === c.L.id).monthly_avg_amd, 100000);
  assert.equal(s.stopped.find((r) => r.customer_id === c.L.id).monthly_avg_amd, 66667);

  const api = await both(() => get("/api/ops/credit-limits"));
  for (const mode of ["live", "stopped"]) assert.equal(api[mode].without_limit, api[mode].suggestions.length, `${mode}: the count is the list (opsControl count rule)`);
});

test("debt as of a day: as of today = the live debt for every customer; a past day undoes later deliveries, payments, returns", async () => {
  // live: the Excel's history, as before (balance0 + Excel orders - Excel payments up to the day; customers with an ERP id only)
  await setStopped(false);
  const liveAsOf = mine((await get(`/api/debt-balances?date=${PAST}`)).rows);
  assert.equal(liveAsOf.get(c.A.id).excel_balance, 100000, "live: 109,000 - 9,000, no app item");
  assert.equal(liveAsOf.has(c.B.id), false, "live: a customer without an ERP id has no Excel history");

  await setStopped(true);
  const live = mine((await get("/api/debt-balances")).rows);
  const asOfToday = mine((await get(`/api/debt-balances?date=${today}`)).rows);
  assert.deepEqual([...asOfToday.keys()].sort(), [...live.keys()].sort(), "the same customers");
  for (const [id, r] of live) {
    assert.equal(asOfToday.get(id).remaining_balance, r.remaining_balance, `customer ${id}: as of today = live`);
    assert.equal(asOfToday.get(id).advance_amd, r.advance_amd);
  }
  // and = the live debt itself (liveDebt.js, net of the frozen credit as the live list), every customer of the database
  const { rows: all } = await pool.query("SELECT c.id, c.erp_customer_id, e.debt_amd::float8 AS debt_amd, COALESCE(c.credit_term_days, 45) AS credit_term_days FROM customers c LEFT JOIN erp_customer_data e ON e.erp_customer_id = c.erp_customer_id");
  const [gross, asOfMap] = await Promise.all([liveDebtMap(pool, all, today), debtAsOfMap(pool, all, today)]);
  for (const r of all) assert.equal(asOfMap.get(r.id).live.debt_amd, gross.get(r.id).debt_amd, `customer ${r.id}: debtAsOfMap(today) = liveDebtMap`);
  assert.equal(live.get(c.A.id).remaining_balance, 123000); // 100,000 + 40,000 + 30,000 - 20,000 - 7,000 - 15,000 - 5,000
  assert.equal(live.get(c.B.id).remaining_balance, 35000);
  assert.equal(live.get(c.C.id).remaining_balance, 38000);
  // review M1: the frozen part is netted every day (a freeze has no date)
  assert.equal(live.get(c.H.id).remaining_balance, 60000);
  assert.equal(asOfToday.get(c.H.id).remaining_balance, 60000);
  assert.equal(asOfToday.get(c.H.id).frozen_amd, 30000);

  const past = mine((await get(`/api/debt-balances?date=${PAST}`)).rows);
  assert.equal(past.get(c.A.id).remaining_balance, 130000, "18 Dec: 100,000 + the 15 Dec order in full (its return came on 20 Dec) - the 16 Dec payment");
  assert.equal(past.get(c.A.id).unrecorded_amd, 20000);
  assert.equal(past.get(c.A.id).last_payment_date, "2026-12-16", "the newest payment by that day");
  assert.equal(past.get(c.B.id).remaining_balance, 60000, "a customer without an ERP id is included");
  assert.equal(past.get(c.C.id).remaining_balance, 50000, "the return decided on 21 Dec is not taken off yet");
  assert.equal(past.get(c.H.id).remaining_balance, 70000, "18 Dec: 100,000 less the frozen 30,000; the 20 Dec payment not yet");
  // review L1: a payment counts on the day it was PAID (16 Dec), not the day of the row that records it (19 Dec)
  const d17 = mine((await get("/api/debt-balances?date=2026-12-17")).rows);
  assert.equal(d17.get(c.K.id).remaining_balance, 30000);
  assert.equal(d17.get(c.K.id).last_payment_date, "2026-12-16");
  // Codex on #851: each piece of a row on its own day -- as of 17 Dec only the 16 Dec 20,000 is paid
  assert.equal(d17.get(c.M.id).remaining_balance, 80000);
  assert.equal(d17.get(c.M.id).last_payment_date, "2026-12-16");
  assert.equal(live.get(c.M.id).remaining_balance, 50000);
  assert.equal(asOfToday.get(c.M.id).remaining_balance, 50000);
  const d20 = mine((await get("/api/debt-balances?date=2026-12-20")).rows);
  assert.equal(d20.get(c.A.id).remaining_balance, 113000, "20 Dec: the return and her 19 Dec row count, the 21 Dec bank payment not yet");
  // the aging is on that day: the 15 Dec order is not overdue on 18 Dec (45 days), the Excel's opening part is
  assert.equal(past.get(c.A.id).overdue_amd, 80000);

  // the customer debt report: the same figures
  const report = async (date) => mine((await get(`/api/reports/customer-debt${date ? `?date=${date}` : ""}`)).customers, "customer_id");
  const [rLive, rToday, rPast] = [await report(null), await report(today), await report(PAST)];
  for (const [id, r] of rLive) assert.equal(rToday.get(id).estimated_debt_amd, r.estimated_debt_amd, `report customer ${id}: as of today = live`);
  assert.equal(rPast.get(c.A.id).estimated_debt_amd, 130000);
  assert.equal(rPast.get(c.B.id).estimated_debt_amd, 60000);
  assert.equal(rPast.get(c.C.id).estimated_debt_amd, 50000);
  assert.equal(rPast.get(c.H.id).estimated_debt_amd, 70000, "the report nets the frozen part too");
  assert.equal(rToday.get(c.H.id).estimated_debt_amd, rLive.get(c.H.id).estimated_debt_amd);
});

test("Payments report: every payment the live debt counts, by kind, each once (no rep payment beside its Cashflow row)", async () => {
  await setStopped(false);
  const liveReport = await get("/api/reports/erp-payments?from=2026-12-01&to=2026-12-31");
  const liveA = liveReport.rows.filter((r) => r.erp_customer_id === c.A.erp_customer_id);
  assert.deepEqual(liveA.map((r) => [r.date, Number(r.amount_amd)]), [["2026-12-05", 9000]], "live: the Excel's Cashflow lines, as before");
  assert.equal(liveReport.from_app, undefined);

  await setStopped(true);
  const r = await get(`/api/reports/erp-payments?from=2026-12-01&to=${today}`);
  assert.equal(r.from_app, true);
  const ofA = r.rows.filter((x) => x.customer_id === c.A.id).map((x) => [x.date, x.kind, x.amount_amd, x.confirmed]);
  assert.deepEqual(ofA, [
    ["2026-12-23", "rep", 5000, false],
    ["2026-12-21", "bank", 15000, true],
    ["2026-12-19", "cashflow", 7000, true],
    ["2026-12-16", "cashflow", 20000, true], // the rep payment and the row the app made for it: one row
    ["2026-12-05", "excel", 9000, true],
  ]);
  assert.deepEqual(r.rows.filter((x) => x.customer_id === c.B.id).map((x) => [x.kind, x.amount_amd, x.erp_customer_id]), [["cashflow", 25000, null]], "a customer without an ERP id");
  // the total of the days after the stop = the payments the live debt counts, customer by customer and in all
  const after = await get(`/api/reports/erp-payments?from=2026-12-12&to=${today}`);
  const adj = await liveAdjustments(pool, Object.values(c).map((x) => x.id));
  for (const x of Object.values(c)) {
    const listed = after.rows.filter((row) => row.customer_id === x.id).reduce((s, row) => s + row.amount_amd, 0);
    assert.equal(listed, adj.get(x.id)?.payments_amd ?? 0, `customer ${x.name}`);
  }
  const t = after.totals;
  assert.equal(t.total_amd, after.rows.reduce((s, row) => s + row.amount_amd, 0));
  assert.equal(Object.values(t.by_kind).reduce((s, k) => s + k.amount, 0), t.total_amd, "the kinds add up to the total");
  assert.equal(t.by_kind.excel.count, 0, "no Excel line after the stop");
  // review L1: the rep payment of 16 Dec her 19 Dec row records is listed on 16 Dec
  assert.deepEqual(r.rows.filter((x) => x.customer_id === c.K.id).map((x) => [x.date, x.kind, x.amount_amd]), [["2026-12-16", "cashflow", 20000]]);
  // Codex on #851: the row holding payments of 16 and 19 Dec is listed on both days with its parts; in all once (50,000)
  assert.deepEqual(r.rows.filter((x) => x.customer_id === c.M.id).map((x) => [x.date, x.kind, x.amount_amd]), [["2026-12-19", "cashflow", 30000], ["2026-12-16", "cashflow", 20000]]);
  const only16 = await get("/api/reports/erp-payments?from=2026-12-16&to=2026-12-16");
  assert.deepEqual(only16.rows.filter((x) => x.customer_id === c.M.id).map((x) => x.amount_amd), [20000], "the period filters on the day each part was paid");
  // review L3: up to the stop the report totals what the old (Excel) report did, an ERP id with no app customer included
  const early = await get("/api/reports/erp-payments?from=2026-12-01&to=2026-12-11");
  const orphan = early.rows.find((x) => x.erp_customer_id === `X5CORPHAN${stamp}`);
  assert.deepEqual([orphan?.kind, orphan?.amount_amd, orphan?.customer_id], ["excel", 4000, null]);
  await setStopped(false);
  const old = await get("/api/reports/erp-payments?from=2026-12-01&to=2026-12-11");
  await setStopped(true);
  assert.equal(early.totals.total_amd, Number(old.totals.total_amd));
  assert.equal(early.totals.payment_count, old.totals.payment_count);
  const repOnly = await paymentsFromApp(pool, { from: "2026-12-01", to: today, managerId: users.rep.id });
  assert.equal(repOnly.rows.some((x) => x.erp_customer_id === `X5CORPHAN${stamp}`), false, "a sales manager sees own customers only");
  // review L5: an unknown period key reads like the Excel path (periodCondition: this month)
  const bogus = await get("/api/reports/erp-payments?period=bogus");
  const month = await get("/api/reports/erp-payments?period=month");
  assert.deepEqual(bogus.totals, month.totals);
  // search: a 5-digit amount, and the customer's name
  const byName = await get(`/api/reports/erp-payments?from=2026-12-01&to=${today}&q=${encodeURIComponent(c.A.name)}`);
  assert.deepEqual(new Set(byName.rows.map((x) => x.customer_id)), new Set([c.A.id]));
  const byAmount = await get(`/api/reports/erp-payments?from=2026-12-01&to=${today}&q=15000`);
  assert.ok(byAmount.rows.length >= 1 && byAmount.rows.every((x) => x.amount_amd === 15000));
});

test("Legacy balances and the last payment: from the app once stopped", async () => {
  const lb = await both(() => get("/api/ops/legacy-balances"));
  const fl = lb.live.items.find((r) => r.customer_id === c.F.id);
  assert.deepEqual([fl.never_paid, fl.still_buying, fl.last_payment_date], [true, false, null], "live: the Excel's facts");
  assert.ok(lb.live.items.some((r) => r.customer_id === c.G.id), "live: G never paid by the Excel");
  const fs = lb.stopped.items.find((r) => r.customer_id === c.F.id);
  assert.deepEqual([fs.never_paid, fs.last_payment_date, fs.still_buying, fs.sales_90d_amd, fs.ever_ordered], [false, "2026-12-20", true, 40000, true]);
  assert.equal(lb.stopped.items.some((r) => r.customer_id === c.G.id), false, "G paid by bank, opening 0, recent order: not legacy");

  const report = await both(async () => mine((await get("/api/reports/customer-debt")).customers, "customer_id"));
  assert.equal(String(report.live.get(c.A.id).last_payment_date).slice(0, 10), "2026-12-16", "live: the newest of the Excel line / approved app payment");
  assert.equal(report.stopped.get(c.A.id).last_payment_date, "2026-12-21", "stopped: the payment history's newest confirmed (not the pending 23 Dec)");
  // review M2: the workbook's last payment day counts when newer than its Cashflow lines (capped at the stop's day)
  const iLegacy = lb.stopped.items.find((x) => x.customer_id === c.I.id);
  assert.deepEqual([iLegacy.never_paid, iLegacy.last_payment_date], [false, "2026-12-08"]);
  assert.equal(report.stopped.get(c.I.id).last_payment_date, "2026-12-08");
  const balances = mine((await get("/api/debt-balances")).rows);
  assert.equal(balances.get(c.I.id).last_payment_date, "2026-12-08");
  assert.equal(balances.get(c.A.id).last_payment_date, "2026-12-21");
  // last order / 12 months on Debt balances include the app's delivered sales (the 22 Dec order; 40,000 + 30,000)
  assert.deepEqual([balances.get(c.A.id).last_order_date, balances.get(c.A.id).orders_12m_amd], ["2026-12-22", 70000]);
  assert.deepEqual([balances.get(c.B.id).last_order_date, balances.get(c.B.id).orders_12m_amd], ["2026-12-14", 60000]);
});
