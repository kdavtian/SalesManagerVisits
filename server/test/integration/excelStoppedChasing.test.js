// Plan step X3 (owner decisions 2026-12-25): debt chasing, the payment history and the customer card from the app once the Excel stopped.
//   - an app order is overdue by ITS OWN payment term from its delivery day (0 = on delivery); the customer's term when it has none;
//   - one payment history: the Excel lines up to the stop, then her Cashflow rows, bank / card payments, pending rep payments, each once;
//   - KAD OS "not confirmed yet" = delivered-not-recorded app orders + pending rep payments;
//   - visit priorities, reorder follow-ups, the downpayment chaser, debt-task closing, the statement and the website mirror follow the app.
// While the Excel is live every reader answers as before. Made-up data only. Runs alone (isolated-tests.txt): it sets the company-wide
// "Excel stopped" setting.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder, trackPayment, testBaseUrl } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { forgetAppSaleLines } from "../../src/reports/appSaleLines.js";
import { liveDebtMap, liveAdjustments } from "../../src/money/liveDebt.js";
import { paymentHistory, lastPayments, moneySince } from "../../src/money/customerPayments.js";
import { visitPriorities } from "../../src/field/visitPriorities.js";
import { createDebtCollectionTasks, createReorderFollowupTasks, autoTaskDiagnostics } from "../../src/money/debtCollectionTasks.js";
import { autoCompleteCollectionTasks } from "../../src/team/taskAutoComplete.js";
import { afterLedgerIncome } from "../../src/money/ledgerIncome.js";
import { downpaymentChase } from "../../src/team/vaghinak/chasers.js";
import { wholesaleCustomersPayload, customersForPush, platformBody } from "../../src/erp/platformSync.js";
import { refreshOrderRhythm } from "../../src/orders/orderRhythm.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now().toString(36).slice(-6);
const STOP_AT = "2026-12-11T06:00:00Z"; // 10:00 Yerevan
const LAST_DAY = "2026-12-09";
const noon = (day) => `${day}T12:00:00+04:00`;
const DAY_MS = 86400000;
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const today = yerevanToday();

const users = {};
const cookies = {};
const cust = {};
let oilCat;
let settingsBefore;
let seq = 0;
const taskIds = [];

async function setStopped(on, { lastDay = LAST_DAY } = {}) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $1 WHERE id = 1", [STOP_AT, lastDay]);
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
}
async function newCustomer(key, { erp = true, ...rest } = {}) {
  cust[key] = await createCustomer({ created_by: users.rep.id, ...(erp ? { erp_customer_id: `X3${key}${stamp}` } : {}), ...rest });
  return cust[key];
}
// an app order delivered on `day` (noon, Yerevan); created the day before
async function order(customer, day, total, { status = "delivered", term = null, created = null, down = null } = {}) {
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, recorded, total_amd, order_code, updated_at, created_at, payment_term_days, downpayment_amd)
     VALUES ($1, $2, $3, $3 = 'recorded', $4, $5, $6::timestamptz, COALESCE($7::timestamptz, $6::timestamptz - interval '1 day'), $8, $9) RETURNING id`,
    [customer.id, users.rep.id, status, total, `X3-${stamp}-${(seq += 1)}`, noon(day), created, term, down]
  );
  trackOrder(o.id);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'packed_stock_out', 'delivered', $2)", [o.id, noon(day)]);
  return o.id;
}
async function repPayment(customer, day, amount, status = "pending", rep = null, { createdAt = null } = {}) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id, created_at)
     VALUES ($1, $2, $3, $4, $5, 'X3 Rep', $6, $5, $5, COALESCE($7::timestamptz, now())) RETURNING id`,
    [customer.id, customer.name, amount, noon(day), (rep ?? users.rep).id, status, createdAt]
  );
  trackPayment(p.id);
  return p.id;
}
async function bankPayment(customer, day, amount, method = "bank") {
  const { rows: [p] } = await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, created_by, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'bank') RETURNING id`,
    [customer.id, customer.name, amount, noon(day), day, method, users.accountant.id]
  );
  return p.id;
}
async function cashRow(customer, day, amount, { origin = "manual", byId = false, createdAt = null } = {}) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, customer_id, origin, created_by, created_at)
     VALUES ($1, $2, 'AMD', $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, now())) RETURNING id`,
    [day, amount, oilCat, byId ? null : customer.erp_customer_id, byId ? customer.id : null, origin, users.accountant.id, createdAt]
  );
  return r.id;
}
async function excelLine(customer, day, amount) {
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, $2, $3)", [customer.erp_customer_id, day, amount]);
}
async function debtTask(customer, { createdAgo = "1 hour" } = {}) {
  const { rows: [t] } = await pool.query(
    `INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, auto_kind, created_at)
     VALUES ('X3 collect', $1, $2, $3, current_date, 'debt_collection', now() - $4::interval) RETURNING id`,
    [users.admin.id, users.rep.id, customer.id, createdAgo]
  );
  taskIds.push(t.id);
  return t.id;
}
const taskOf = async (id) => (await pool.query("SELECT status, outcome FROM tasks WHERE id = $1", [id])).rows[0];
const liveOf = async (c, day) =>
  (await liveDebtMap(pool, [{ id: c.id, erp_customer_id: c.erp_customer_id, debt_amd: null, credit_term_days: 45 }], day)).get(c.id);

test.before(async () => {
  await startTestServer();
  settingsBefore = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  for (const role of ["admin", "accountant", "sales_manager"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
  users.rep = users.sales_manager;
  users.partner = await createUser("sales_manager", { name: `KAD OS - X3 ${stamp}` });
  cookies.partner = await loginAs(users.partner.email);
  oilCat = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order'")).rows[0]?.id
    ?? (await pool.query("INSERT INTO cash_categories (name, kind) VALUES ('Oil order', 'income') RETURNING id")).rows[0].id;
});

test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [
    settingsBefore.excel_stopped_at, settingsBefore.excel_last_order_day, settingsBefore.excel_stopped_set_at,
  ]);
  forgetExcelStopped();
  const ids = Object.values(cust).map((c) => c.id);
  const erps = Object.values(cust).map((c) => c.erp_customer_id).filter(Boolean);
  await pool.query("DELETE FROM partner_links WHERE user_id = $1", [users.partner.id]);
  await pool.query("DELETE FROM tasks WHERE id = ANY($1) OR customer_id = ANY($2)", [taskIds, ids]);
  await pool.query("DELETE FROM vaghinak_messages WHERE user_id = $1", [users.rep.id]).catch(() => {});
  await pool.query("DELETE FROM payment_cash_links WHERE cash_entry_id IN (SELECT id FROM cash_entries WHERE customer_id = ANY($1) OR btrim(erp_customer_id) = ANY($2))", [ids, erps]);
  await pool.query("DELETE FROM cash_entries WHERE customer_id = ANY($1) OR btrim(erp_customer_id) = ANY($2)", [ids, erps]);
  await pool.query("DELETE FROM customer_payments WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = ANY($1)", [erps]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = ANY($1)", [erps]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [erps]);
  await pool.query("DELETE FROM customer_order_rhythm WHERE erp_customer_id = ANY($1)", [erps]);
  await pool.query("DELETE FROM payments WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM orders WHERE customer_id = ANY($1)", [ids]);
  await cleanupAll();
  await stopTestServer();
  await pool.end();
});

test("an app order is overdue by its own term from its delivery day: on delivery the next day, 30 days after 30; none = the customer's", async () => {
  const c = await newCustomer("term", { erp: false });
  const D = "2026-12-15";
  const cod = await order(c, D, 100000, { term: 0 });
  await setStopped(true);
  const next = await liveOf(c, shift(D, 1));
  assert.equal(next.debt_amd, 100000);
  assert.equal(next.aging.overdue_amd, 100000, "cash on delivery: overdue the day after the delivery");
  assert.equal(next.aging.invoices[0].term_days, 0);
  await pool.query("UPDATE orders SET payment_term_days = 30 WHERE id = $1", [cod]);
  assert.equal((await liveOf(c, shift(D, 30))).aging.overdue_amd, 0, "30 days: due on day 30, not late yet");
  assert.equal((await liveOf(c, shift(D, 31))).aging.overdue_amd, 100000, "30 days: late on day 31");
  await pool.query("UPDATE orders SET payment_term_days = NULL WHERE id = $1", [cod]);
  assert.equal((await liveOf(c, shift(D, 31))).aging.overdue_amd, 0, "no term on the order: the customer's 45 days");
  assert.equal((await liveOf(c, shift(D, 46))).aging.overdue_amd, 100000);
  // live: the customer's term as before (the order's own term is not read)
  await pool.query("UPDATE orders SET payment_term_days = 0 WHERE id = $1", [cod]);
  await setStopped(false);
  const adj = (await liveAdjustments(pool, [c.id])).get(c.id);
  assert.equal(adj?.orders?.[0]?.term_days, undefined, "live: no own term on the app order");
});

test("card of a customer with no Excel row shows the live debt; the Excel's 'Data error' bucket is not read once stopped", async () => {
  const c = await newCustomer("card", { erp: false, assigned_manager_id: users.rep.id });
  await order(c, shift(today, -3), 75000, { term: 0 });
  const e = await newCustomer("carderr", { assigned_manager_id: users.rep.id });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, debt_amd, aging_bucket, synced_at) VALUES ($1, 0, 'Data error - review', now())", [e.erp_customer_id]);
  await setStopped(false);
  assert.equal((await apiRequest(`/api/customers/${e.id}`, { cookie: cookies.admin })).data.erp_aging_bucket, "Data error - review", "live: as before");
  assert.equal((await apiRequest(`/api/customers/${c.id}`, { cookie: cookies.admin })).data.live_debt, undefined, "live: no Excel figure, nothing computed");
  await setStopped(true);
  const card = (await apiRequest(`/api/customers/${c.id}`, { cookie: cookies.admin })).data;
  assert.equal(card.live_debt.debt_amd, 75000);
  assert.equal(card.live_debt.excel_stopped_day, "2026-12-11");
  assert.ok(card.debt_summary.overdue_amd > 0, "cash on delivery 3 days ago: overdue");
  assert.equal((await apiRequest(`/api/customers/${e.id}`, { cookie: cookies.admin })).data.erp_aging_bucket, null);
  // a recorded app order is the card's newest order (it is not "in the Excel" any more)
  const rec = await order(c, shift(today, -1), 1000, { status: "recorded" });
  forgetAppSaleLines();
  // an older client (no ?app=1): the old shape, the recorded order among the app orders it lists itself
  assert.ok((await apiRequest(`/api/customers/${c.id}`, { cookie: cookies.admin })).data.app_orders_not_in_excel.some((o) => o.id === rec));
  const again = (await apiRequest(`/api/customers/${c.id}?app=1`, { cookie: cookies.admin })).data;
  // plan X5c: a delivered / recorded sale is in the order list itself (flagged "app"), so the on-the-way list does not add it a second time
  assert.equal(String(again.erp_last_order_date).slice(0, 10), shift(today, -1));
  assert.ok(!again.app_orders_not_in_excel.some((o) => o.id === rec));
  const list = (await apiRequest(`/api/customers/${c.id}/erp-orders?scope=all&app=1`, { cookie: cookies.admin })).data;
  assert.ok(list.some((o) => o.source === "app" && o.app_order_id === rec && o.total_amd === 1000));
  // the statement: the app's own id names the file when there is no ERP id
  const res = await fetch(`${testBaseUrl()}/api/customers/${c.id}/debt-statement`, { headers: { Cookie: cookies.accountant } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition"), new RegExp(`Debt-statement-C${c.id}-${today}\\.pdf`));
});

test("one payment history: Excel lines up to the stop, her Cashflow row, a bank payment, a pending rep payment; an X2-linked pair once", async () => {
  const c = await newCustomer("hist", { assigned_manager_id: users.rep.id });
  await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2)", [users.partner.id, c.id]);
  await excelLine(c, "2026-12-05", 10000);
  await excelLine(c, "2026-12-20", 777); // a stray line after the stop: never in the history
  await cashRow(c, "2026-12-15", 20000); // the accountant's own row (by ERP id)
  await bankPayment(c, "2026-12-16", 30000);
  await repPayment(c, "2026-12-17", 5000); // waiting for approval
  // X2: an approved rep payment and the Cashflow row the app made for it -- one piece of money
  const paid = await repPayment(c, "2026-12-18", 8000, "approved");
  const row = await cashRow(c, "2026-12-18", 8000, { origin: "app", byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, 8000, 'app')", [paid, row]);
  await order(c, "2026-12-14", 200000); // so Debt balances lists the customer

  await setStopped(false);
  assert.equal((await paymentHistory(pool, [c.id])).size, 0, "live: not used");
  assert.equal((await lastPayments(pool, [c.id])).size, 0);
  const liveKad = (await apiRequest("/api/partner/payments", { cookie: cookies.partner })).data;
  assert.deepEqual(liveKad.payments.map((p) => p.amount), [777, 10000], "live: the Excel cash book, as before");

  await setStopped(true);
  const items = (await paymentHistory(pool, [c.id])).get(c.id);
  assert.deepEqual(items.map((p) => [p.date, p.source, p.amount, p.confirmed]), [
    ["2026-12-18", "cashflow", 8000, true],
    ["2026-12-17", "rep", 5000, false],
    ["2026-12-16", "bank", 30000, true],
    ["2026-12-15", "cashflow", 20000, true],
    ["2026-12-05", "excel", 10000, true],
  ]);
  // the app's part is exactly what the live debt takes off
  const adj = (await liveAdjustments(pool, [c.id])).get(c.id);
  assert.equal(items.filter((p) => p.source !== "excel").reduce((n, p) => n + p.amount, 0), adj.payments_amd);
  // KAD OS
  const kad = (await apiRequest("/api/partner/payments", { cookie: cookies.partner })).data;
  assert.equal(kad.total, 5);
  assert.equal(kad.total_amount, 73000);
  assert.deepEqual(kad.payments[1], { date: "2026-12-17", amount: 5000, confirmed: false });
  const bal = (await apiRequest("/api/partner/balance", { cookie: cookies.partner })).data;
  assert.equal(bal.payments.length, 5);
  // the card sheet and the card's last payment
  const sheet = (await apiRequest(`/api/customers/${c.id}/payments-received`, { cookie: cookies.admin })).data;
  assert.deepEqual(sheet.rows.map((r) => [r.source, r.amount_amd, r.status ?? null]), [
    ["cashflow", 8000, "approved"], ["app", 5000, "pending"], ["bank", 30000, "approved"], ["cashflow", 20000, "approved"], ["excel", 10000, null],
  ]);
  assert.equal(sheet.total_amd, 73000);
  const card = (await apiRequest(`/api/customers/${c.id}`, { cookie: cookies.admin })).data;
  assert.deepEqual(card.last_payment, { date: "2026-12-18", amount_amd: 8000 });
  // the customer list
  const list = (await apiRequest(`/api/customers?include_payment=1&search=${encodeURIComponent(c.name)}`, { cookie: cookies.admin })).data;
  const mine = list.find((r) => r.id === c.id);
  assert.equal(mine.last_payment_date, "2026-12-18");
  assert.equal(mine.last_payment_amd, 8000);
  // Debt balances
  const db = (await apiRequest("/api/debt-balances", { cookie: cookies.admin })).data.rows.find((r) => r.internal_customer_id === c.id);
  assert.ok(db, "listed");
  assert.equal(db.last_payment_date, "2026-12-18");
  assert.equal(db.last_payment_amount, 8000);
});

test("KAD OS 'not confirmed yet' = delivered app orders not recorded + rep payments waiting for approval, as of now", async () => {
  const c = await newCustomer("kad", { erp: false });
  await pool.query("DELETE FROM partner_links WHERE user_id = $1", [users.partner.id]);
  await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2)", [users.partner.id, c.id]);
  await order(c, shift(today, -2), 50000);
  await order(c, shift(today, -4), 20000, { status: "recorded" });
  await repPayment(c, shift(today, -1), 5000);
  await order(c, "2026-10-15", 300000); // still 'delivered', long before the live debt's window: in the Excel already, not "not confirmed"
  await setStopped(true);
  assert.equal((await lastPayments(pool, [c.id])).get(c.id), undefined, "a pending payment is not 'the last payment'");
  const before = Date.now();
  const b = (await apiRequest("/api/partner/balance", { cookie: cookies.partner })).data;
  assert.equal(b.unconfirmed_orders_amd, 50000);
  assert.equal(b.unconfirmed_payments_amd, 5000);
  assert.equal(b.unconfirmed_amd, 45000);
  assert.equal(b.debt_amd, 65000, "the debt: both orders less the payment");
  assert.ok(Date.parse(b.as_of) >= before - 1000, "as of now");
  const pays = (await apiRequest("/api/partner/payments", { cookie: cookies.partner })).data;
  assert.equal(pays.total, 1, "a customer without an ERP id has a history too");
});

test("visit priorities: a customer who ordered in the app yesterday is not dormant; the app's value counts", async () => {
  const c = await newCustomer("dorm", { assigned_manager_id: users.rep.id });
  for (const back of [130, 120, 110, 100]) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd, qty) VALUES ($1, $2, $3, 10000, 1)", [c.erp_customer_id, `X3-DO-${back}-${stamp}`, shift(today, -back)]);
  }
  await setStopped(false);
  const reasonsOf = async () => (await visitPriorities(users.rep.id, 500)).find((p) => p.customer_id === c.id)?.reasons.map((r) => r.type) ?? [];
  assert.ok((await reasonsOf()).includes("dormant"), "live: dormant by the Excel");
  await setStopped(true);
  assert.ok((await reasonsOf()).includes("dormant"), "stopped, no app order yet: still dormant");
  await order(c, shift(today, -1), 3000000, { status: "recorded", term: 365, created: noon(shift(today, -1)) });
  assert.ok(!(await reasonsOf()).includes("dormant"), "ordered in the app yesterday: not dormant");
});

test("reorder follow-ups use the app's orders: a customer without an ERP id gets one, an app order since the rhythm holds it back", async () => {
  const noErp = await newCustomer("reo", { erp: false, assigned_manager_id: users.rep.id });
  for (const back of [70, 60, 50, 40]) await order(noErp, shift(today, -back), 1000, { status: "recorded", term: 365, created: noon(shift(today, -back)) });
  const held = await newCustomer("reoheld", { assigned_manager_id: users.rep.id });
  for (const back of [90, 80, 70, 60]) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd, qty) VALUES ($1, $2, $3, 10000, 1)", [held.erp_customer_id, `X3-RO-${back}-${stamp}`, shift(today, -back)]);
  }
  await order(held, shift(today, -2), 5000, { status: "submitted", term: 365, created: noon(shift(today, -2)) });
  await setStopped(false);
  await createReorderFollowupTasks(new Date(), { notify: false });
  const tasksOf = async (c) => (await pool.query("SELECT id FROM tasks WHERE customer_id = $1 AND auto_kind = 'reorder_followup'", [c.id])).rows.length;
  assert.equal(await tasksOf(noErp), 0, "live: only the Excel's orders make a rhythm");
  // (the Excel's last order day 100 days back: these app orders are inside the live debt's window, never taken as in the Excel)
  await setStopped(true, { lastDay: shift(today, -100) });
  await createReorderFollowupTasks(new Date(), { notify: false });
  assert.equal(await tasksOf(noErp), 1, "stopped: the app's order days make the rhythm");
  assert.equal(await tasksOf(held), 0, "an app order after the Excel's last: not late");
});

test("downpayment chaser sees a bank transfer once the Excel stopped", async () => {
  const c = await newCustomer("down", { assigned_manager_id: users.rep.id });
  await order(c, shift(today, -1), 100000, { down: 40000, created: noon(shift(today, -2)) });
  const { rows: [t] } = await pool.query(
    "INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, auto_kind) VALUES ('X3 down', $1, $2, $3, current_date, 'downpayment') RETURNING id",
    [users.admin.id, users.rep.id, c.id]
  );
  taskIds.push(t.id);
  const run = () => downpaymentChase({ db: pool, day: today, settings: { mode: "shadow", dailyCap: 5 }, pick: () => 0, now: new Date() });
  await setStopped(true);
  await run();
  assert.equal((await taskOf(t.id)).status, "open", "nothing paid yet");
  await bankPayment(c, shift(today, -1), 40000);
  await setStopped(false);
  await run();
  assert.equal((await taskOf(t.id)).status, "open", "live: a bank payment reaches the chaser only through the Excel, as before");
  await setStopped(true);
  await run();
  assert.equal((await taskOf(t.id)).status, "done", "stopped: the bank transfer paid the downpayment");
});

test("a debt task closes as paid on an accountant Cashflow row, and on two small bank payments that add up over 20,000", async () => {
  await setStopped(true);
  // 1. the overdue debt is paid by her own row: closed as paid (it used to close as 'no money')
  const a = await newCustomer("task1", { assigned_manager_id: users.rep.id });
  await order(a, shift(today, -10), 60000, { term: 0 });
  const t1 = await debtTask(a);
  const row = await cashRow(a, today, 60000);
  await afterLedgerIncome(row, users.accountant.id);
  assert.deepEqual(await taskOf(t1), { status: "done", outcome: "paid" });
  // the same through the daily run (closeOnLiveDebt counts her row as money since the task)
  const a2 = await newCustomer("task1b", { erp: false, assigned_manager_id: users.rep.id });
  await order(a2, shift(today, -10), 60000, { term: 0 });
  const t1b = await debtTask(a2);
  await cashRow(a2, today, 60000, { byId: true });
  await createDebtCollectionTasks(new Date(), { notify: false });
  assert.deepEqual(await taskOf(t1b), { status: "done", outcome: "paid" });
  // 2. two bank payments of 12,000: together over the 20,000 threshold, the rest still owed -> partial
  const b = await newCustomer("task2", { assigned_manager_id: users.rep.id });
  await order(b, shift(today, -10), 100000, { term: 0 });
  const t2 = await debtTask(b);
  await bankPayment(b, today, 12000);
  assert.equal(await autoCompleteCollectionTasks({ customerId: b.id, actorId: users.accountant.id, amountAmd: 12000 }), 0, "12,000 alone: not enough");
  await bankPayment(b, today, 12000);
  assert.equal(await autoCompleteCollectionTasks({ customerId: b.id, actorId: users.accountant.id, amountAmd: 12000 }), 1);
  assert.deepEqual(await taskOf(t2), { status: "done", outcome: "partial" });
  // diagnostics: only the customers overdue on the live debt are counted
  const d = await autoTaskDiagnostics(new Date());
  assert.equal(d.paid_in_app, 0, "stopped: the bucket is empty, the live debt alone says who is overdue");
});

test("the website mirror sends the live debt, also for a customer with no Excel row", async () => {
  const c = await newCustomer("web");
  await order(c, shift(today, -2), 33000);
  const x = await newCustomer("webxl");
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, debt_amd, synced_at) VALUES ($1, 50000, now())", [x.erp_customer_id]);
  await order(x, shift(today, -2), 7000);
  await setStopped(false);
  let rows = await wholesaleCustomersPayload(pool);
  assert.equal(rows.find((r) => r.erp_customer_id === c.erp_customer_id), undefined, "live: only customers in the Excel");
  assert.equal(Number(rows.find((r) => r.erp_customer_id === x.erp_customer_id).debt_amd), 50000, "live: the Excel figure");
  await setStopped(true);
  rows = await wholesaleCustomersPayload(pool);
  assert.equal(rows.find((r) => r.erp_customer_id === c.erp_customer_id).debt_amd, "33000");
  assert.equal(rows.find((r) => r.erp_customer_id === x.erp_customer_id).debt_amd, "57000");
});

// ---- review of X3: the history is the live debt's own list -------------------------------------------------------------------------
const historyOf = async (c) => (await paymentHistory(pool, [c.id])).get(c.id) ?? [];
const appTotal = (list) => list.filter((e) => e.source !== "excel").reduce((n, e) => n + e.amount, 0);
const debtPaymentsOf = async (c) => (await liveAdjustments(pool, [c.id])).get(c.id)?.payments_amd ?? 0;

test("review probes: a bank payment and her row for the same line, a pending payment and her pre-typed row -- one entry each, the task stays open", async () => {
  await setStopped(true);
  // (a) bank 12,000 + her row for the same statement line
  const a = await newCustomer("probea", { assigned_manager_id: users.rep.id });
  await order(a, shift(today, -10), 100000, { term: 0 });
  const ta = await debtTask(a);
  await bankPayment(a, today, 12000);
  await cashRow(a, today, 12000, { origin: "bank" });
  const ha = await historyOf(a);
  assert.deepEqual(ha.map((e) => [e.source, e.amount]), [["cashflow", 12000]], "one entry, as her row");
  assert.equal(appTotal(ha), await debtPaymentsOf(a));
  assert.equal(await autoCompleteCollectionTasks({ customerId: a.id, actorId: users.accountant.id, amountAmd: 12000 }), 0);
  assert.equal((await taskOf(ta)).status, "open", "12,000 once: under the 20,000 threshold");
  // (b) a pending 15,000 rep payment + her manual 15,000 row typed before she approves it
  const b = await newCustomer("probeb", { assigned_manager_id: users.rep.id });
  await order(b, shift(today, -10), 100000, { term: 0 });
  const tb = await debtTask(b);
  await repPayment(b, today, 15000);
  await cashRow(b, today, 15000);
  const hb = await historyOf(b);
  assert.deepEqual(hb.map((e) => [e.source, e.amount, e.confirmed]), [["cashflow", 15000, true]]);
  assert.equal(appTotal(hb), await debtPaymentsOf(b));
  assert.equal(await autoCompleteCollectionTasks({ customerId: b.id, actorId: users.rep.id, amountAmd: 15000 }), 0);
  assert.equal((await taskOf(tb)).status, "open");
});

test("the cut is the stop moment: a row after it, an X2 'add row' before it, an unbooked pre-stop bank payment, an approved payment on the check card -- each once", async () => {
  const c = await newCustomer("cut", { assigned_manager_id: users.rep.id });
  // her row dated the stop day, typed after the stop moment, next to an Excel line of the same day and amount (another payment)
  await excelLine(c, "2026-12-11", 40000);
  await cashRow(c, "2026-12-11", 40000, { createdAt: "2026-12-11T10:00:00Z" });
  // X2: approved before the stop, "Add a row" on the check card -> the app's row, linked
  const p1 = await repPayment(c, "2026-12-08", 21000, "approved");
  const r1 = await cashRow(c, "2026-12-08", 21000, { origin: "app", byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, 21000, 'app')", [p1, r1]);
  await pool.query("INSERT INTO payment_cash_checks (payment_id, reason, decision, decided_at) VALUES ($1, 'before_stop', 'add_row', now())", [p1]);
  // a bank payment before the stop the Excel never booked
  await bankPayment(c, "2026-12-05", 33000);
  // approved before the stop, waiting on the check card (no row yet)
  const p2 = await repPayment(c, "2026-12-10", 17000, "approved");
  await pool.query("INSERT INTO payment_cash_checks (payment_id, reason) VALUES ($1, 'before_stop')", [p2]);
  await setStopped(true);
  const h = await historyOf(c);
  assert.deepEqual(h.map((e) => [e.date, e.source, e.amount]), [
    ["2026-12-11", "cashflow", 40000], // hers, typed after the stop
    ["2026-12-11", "excel", 40000], // the Excel's own line of that day: another payment
    ["2026-12-10", "rep", 17000],
    ["2026-12-08", "cashflow", 21000],
    ["2026-12-05", "bank", 33000],
  ], "each once");
  assert.equal(h.filter((e) => e.source === "cashflow" && e.amount === 40000).length, 1);
  assert.equal(appTotal(h), await debtPaymentsOf(c), "the history's app part = what the live debt takes off");
  assert.equal(await debtPaymentsOf(c), 40000 + 21000 + 33000 + 17000, "her row after the stop moment is not taken as the Excel's line of that day");
});

test("money since a task counts genuinely separate payments: 12,000 + 12,000 bank payments -> partial", async () => {
  await setStopped(true);
  const c = await newCustomer("sep", { assigned_manager_id: users.rep.id });
  await order(c, shift(today, -10), 100000, { term: 0 });
  const t = await debtTask(c);
  await bankPayment(c, shift(today, -1), 12000);
  await bankPayment(c, today, 12000);
  assert.equal(await autoCompleteCollectionTasks({ customerId: c.id, actorId: users.accountant.id, amountAmd: 12000 }), 1);
  assert.deepEqual(await taskOf(t), { status: "done", outcome: "partial" });
  // and the downpayment chaser reads the same list: a bank payment + her row for it is 12,000, not 24,000
  const d = await newCustomer("downpair", { assigned_manager_id: users.rep.id });
  await order(d, shift(today, -1), 100000, { down: 20000, created: noon(shift(today, -2)) });
  const { rows: [dt] } = await pool.query(
    "INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, auto_kind) VALUES ('X3 down pair', $1, $2, $3, current_date, 'downpayment') RETURNING id",
    [users.admin.id, users.rep.id, d.id]
  );
  taskIds.push(dt.id);
  await bankPayment(d, shift(today, -1), 12000);
  await cashRow(d, shift(today, -1), 12000, { origin: "bank" });
  await downpaymentChase({ db: pool, day: today, settings: { mode: "shadow", dailyCap: 5 }, pick: () => 0, now: new Date() });
  assert.equal((await taskOf(dt.id)).status, "open", "12,000 of 20,000: still missing");
});

test("an old unmatched app order the Excel holds is not counted twice in the rhythm or the value", async () => {
  const c = await newCustomer("old", { assigned_manager_id: users.rep.id });
  const excelDays = ["2026-09-20", "2026-10-05", "2026-10-20", "2026-11-05"];
  for (const d of excelDays) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd, qty) VALUES ($1, $2, $3, 10000, 1)", [c.erp_customer_id, `X3-OLD-${d}-${stamp}`, d]);
  }
  // the 5 Nov Excel order is this app order of 3 Nov, never matched: before the live debt's window (Excel's last day - 14)
  await order(c, "2026-11-03", 500000, { status: "recorded", created: noon("2026-11-02") });
  await setStopped(true);
  await refreshOrderRhythm(pool, { withAppOrders: true });
  const { rows: [rr] } = await pool.query("SELECT order_days FROM customer_order_rhythm WHERE erp_customer_id = $1", [c.erp_customer_id]);
  assert.equal(rr.order_days, excelDays.filter((d) => d >= shift(today, -400)).length, "the Excel's days only");
  const pr = (await visitPriorities(users.rep.id, 500)).find((p) => p.customer_id === c.id);
  const expected = Math.round((excelDays.filter((d) => d >= shift(today, -183)).length * 10000) / 6);
  assert.equal(pr.money_kind, "monthly");
  assert.equal(pr.money_amd, expected, "the value per month without the old app order");
});

test("a rep keeps seeing their own collection after approval (as her Cashflow row), and only their own", async () => {
  const other = await createUser("sales_manager");
  const c = await newCustomer("repown", { assigned_manager_id: other.id });
  await pool.query("UPDATE customers SET checkin_for_all = true WHERE id = $1", [c.id]); // an office every rep may visit: not this rep's money
  const mine = await repPayment(c, shift(today, -2), 9000, "approved");
  const row = await cashRow(c, shift(today, -2), 9000, { origin: "app", byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, 9000, 'app')", [mine, row]);
  await repPayment(c, shift(today, -1), 4000, "pending", other); // the other rep's
  await bankPayment(c, shift(today, -1), 50000); // the customer's other money
  await setStopped(true);
  const sheet = (await apiRequest(`/api/customers/${c.id}/payments-received`, { cookie: cookies.sales_manager })).data;
  // (shown as their own approved collection: the row's total is not theirs to see)
  assert.deepEqual(sheet.rows.map((r) => [r.source, r.amount_amd, r.status]), [["app", 9000, "approved"]]);
  const all = (await apiRequest(`/api/customers/${c.id}/payments-received`, { cookie: cookies.admin })).data;
  assert.equal(all.rows.length, 3);
});

test("website push: always the products AND the wholesale customers (the shape the website has always had); a failed live debt fails the push", async () => {
  await setStopped(true);
  const failing = { query: async (sql) => (/app_settings/.test(sql) && !/erp_customer_data/.test(sql) ? pool.query(sql) : Promise.reject(new Error("boom"))) };
  await assert.rejects(() => customersForPush(failing));
  const list = await customersForPush(pool);
  assert.ok(Array.isArray(list));
  assert.deepEqual(Object.keys(platformBody([{ erp_product_id: "P1" }], list)).sort(), ["products", "wholesale_customers"]);
});

test("a row typed after the stop but dated before it, for money the Excel's last workbook holds, is not counted twice", async () => {
  const c = await newCustomer("backdated", { assigned_manager_id: users.rep.id });
  await excelLine(c, "2026-12-05", 26000);
  await cashRow(c, "2026-12-05", 26000, { createdAt: "2026-12-20T09:00:00Z" });
  await setStopped(true);
  const h = await historyOf(c);
  assert.deepEqual(h.map((e) => [e.date, e.source, e.amount]), [["2026-12-05", "excel", 26000]], "once, as the Excel line");
  assert.equal(await debtPaymentsOf(c), 0, "in the Excel's debt already: not taken off again");
});

// ---- second review of X3 ---------------------------------------------------------------------------------------------------------------
test("KAD OS: a pending payment her row already records is not 'not confirmed'", async () => {
  const c = await newCustomer("kadpair", { erp: false });
  await pool.query("DELETE FROM partner_links WHERE user_id = $1", [users.partner.id]);
  await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2)", [users.partner.id, c.id]);
  await order(c, shift(today, -2), 80000, { status: "recorded" });
  await repPayment(c, shift(today, -1), 15000);
  await cashRow(c, shift(today, -1), 15000, { byId: true });
  await setStopped(true);
  const b = (await apiRequest("/api/partner/balance", { cookie: cookies.partner })).data;
  assert.equal(b.unconfirmed_payments_amd, 0);
  assert.equal(b.unrecorded_amd, 0);
  assert.equal(b.debt_amd, 65000, "the money counts once in the debt");
});

test("rep privacy: one row holding rep A's 20,000 and rep B's 30,000 -- rep A sees 20,000 only", async () => {
  const other = await createUser("sales_manager");
  const c = await newCustomer("shared", { assigned_manager_id: other.id });
  await pool.query("UPDATE customers SET checkin_for_all = true WHERE id = $1", [c.id]);
  const pa = await repPayment(c, shift(today, -2), 20000, "approved");
  const pb = await repPayment(c, shift(today, -2), 30000, "approved", other);
  const row = await cashRow(c, shift(today, -2), 50000, { byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $3, 20000, 'confirmed'), ($2, $3, 30000, 'confirmed')", [pa, pb, row]);
  await setStopped(true);
  const mine = (await apiRequest(`/api/customers/${c.id}/payments-received`, { cookie: cookies.sales_manager })).data;
  assert.deepEqual(mine.rows.map((r) => [r.source, r.amount_amd, r.status]), [["app", 20000, "approved"]]);
  assert.equal(mine.total_amd, 20000);
  const admin = (await apiRequest(`/api/customers/${c.id}/payments-received`, { cookie: cookies.admin })).data;
  assert.deepEqual(admin.rows.map((r) => [r.source, r.amount_amd]), [["cashflow", 50000]], "the accountant's view: her one row");
});

test("rounding: fractional payments add up the same in the history and the live debt", async () => {
  const c = await newCustomer("round", { erp: false });
  await repPayment(c, shift(today, -2), 10000.5);
  await repPayment(c, shift(today, -1), 20000.5);
  await setStopped(true);
  const h = await historyOf(c);
  assert.equal(appTotal(h), await debtPaymentsOf(c));
  assert.equal(appTotal(h), 30002, "each payment in whole AMD (10,001 + 20,001)");
});

// ---- Codex on #829: one row, money recorded before and after a moment --------------------------------------------------------------------
test("money since a moment counts each piece of a row by its own moment: 10,000 before the order, 20,000 after -> 20,000, the downpayment is paid", async () => {
  const c = await newCustomer("parts", { assigned_manager_id: users.rep.id });
  await order(c, shift(today, -1), 100000, { down: 20000, created: noon(shift(today, -2)) });
  const { rows: [t] } = await pool.query(
    "INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, auto_kind) VALUES ('X3 down parts', $1, $2, $3, current_date, 'downpayment') RETURNING id",
    [users.admin.id, users.rep.id, c.id]
  );
  taskIds.push(t.id);
  const before = await repPayment(c, shift(today, -5), 10000, "approved", null, { createdAt: noon(shift(today, -5)) });
  const after = await repPayment(c, today, 20000, "approved");
  const row = await cashRow(c, today, 30000, { byId: true });
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $3, 10000, 'confirmed'), ($2, $3, 20000, 'confirmed')", [before, after, row]);
  await setStopped(true);
  const h = await historyOf(c);
  assert.deepEqual(h.map((e) => [e.source, e.amount]), [["cashflow", 30000]], "shown as her one row");
  const cutoff = new Date(Date.parse(noon(shift(today, -2))) - 86400000);
  assert.equal(moneySince(h, { since: cutoff, excelFromDay: shift(today, -3) }), 20000);
  await downpaymentChase({ db: pool, day: today, settings: { mode: "shadow", dailyCap: 5 }, pick: () => 0, now: new Date() });
  assert.equal((await taskOf(t.id)).status, "done", "20,000 paid since the order: the downpayment is in");
});

test("a row's own remainder typed after the task counts toward closing it", async () => {
  await setStopped(true);
  const c = await newCustomer("remainder", { assigned_manager_id: users.rep.id });
  await order(c, shift(today, -10), 100000, { term: 0 });
  const p = await repPayment(c, shift(today, -2), 10000, "approved", null, { createdAt: noon(shift(today, -2)) });
  const t = await debtTask(c);
  const row = await cashRow(c, today, 30000, { byId: true }); // typed now: 10,000 of the rep's (before the task) + 20,000 of her own
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, 10000, 'confirmed')", [p, row]);
  const h = await historyOf(c);
  assert.deepEqual(h.map((e) => [e.source, e.amount]), [["cashflow", 30000]]);
  const { rows: [{ created_at: since }] } = await pool.query("SELECT created_at FROM tasks WHERE id = $1", [t]);
  assert.equal(moneySince(h, { since, excelFromDay: shift(today, 1) }), 20000, "only the part typed after the task");
  assert.equal(await autoCompleteCollectionTasks({ customerId: c.id, actorId: users.accountant.id, amountAmd: 1000 }), 1);
  assert.deepEqual(await taskOf(t), { status: "done", outcome: "partial" });
});

// ---- Codex on #829 (2): the downpayment chaser goes by the day the money was PAID, not the day it was entered ----------------------------
test("downpayment: a collection dated before the order (entered after it) does not cover it; one paid within the day before it does", async () => {
  const c = await newCustomer("backpay", { assigned_manager_id: users.rep.id });
  const created = noon(shift(today, -5)); // the order of "the 20th"
  await order(c, shift(today, -4), 100000, { down: 20000, created });
  const { rows: [t] } = await pool.query(
    "INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, auto_kind) VALUES ('X3 down backdated', $1, $2, $3, current_date, 'downpayment') RETURNING id",
    [users.admin.id, users.rep.id, c.id]
  );
  taskIds.push(t.id);
  const run = () => downpaymentChase({ db: pool, day: today, settings: { mode: "shadow", dailyCap: 5 }, pick: () => 0, now: new Date() });
  await setStopped(true);
  // collected "on the 12th", entered now ("the 23rd")
  await repPayment(c, shift(today, -13), 20000, "pending");
  await run();
  assert.equal((await taskOf(t.id)).status, "open", "paid long before the order: not its downpayment");
  // collected "on the 19th" (inside the one-day allowance before the order), entered now
  const p19 = await repPayment(c, shift(today, -6), 20000, "pending");
  await pool.query("UPDATE payments SET payment_date = $2::timestamptz - interval '20 hours' WHERE id = $1", [p19, created]);
  await run();
  assert.equal((await taskOf(t.id)).status, "done", "paid within a day before the order: covers it");
});
