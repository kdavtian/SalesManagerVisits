// Record / unrecord a payment in Cashflow, and desks that follow the cash (docs/money-plan.md M2; owner, 2026-12-28: 1a, 2b, 3b).
// Made-up data only. Runs alone (isolated-tests.txt): it sets the one company-wide "Excel stopped" setting.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackPayment, trackHandoff } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";

const stamp = Date.now().toString(36).slice(-6);
const users = {};
const cookies = {};
let oil;
let seq = 0;
let settings;
let office;
test.before(async () => {
  await startTestServer();
  for (const [key, role] of [["admin", "admin"], ["ceo", "ceo"], ["accountant", "accountant"], ["director", "sales_director"], ["rep", "sales_manager"], ["rep2", "sales_manager"]]) {
    users[key] = await createUser(role);
    cookies[key] = await loginAs(users[key].email);
  }
  ({ rows: [settings] } = await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1"));
  await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '20 days', excel_last_order_day = (now() - interval '21 days')::date, excel_stopped_set_at = now() WHERE id = 1");
  forgetExcelStopped();
  oil = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order' LIMIT 1")).rows[0].id;
  office = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`Office ${stamp}`])).rows[0].id;
  await pool.query("INSERT INTO cash_desk_holders (account_id, user_id) VALUES ($1, $2)", [office, users.accountant.id]);
  const { rows: [ceoDesk] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`CEO ${stamp}`]);
  await pool.query("INSERT INTO cash_desk_holders (account_id, user_id) VALUES ($1, $2)", [ceoDesk.id, users.ceo.id]);
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [settings.excel_stopped_at, settings.excel_last_order_day, settings.excel_stopped_set_at]);
  await pool.query("TRUNCATE cash_desk_moves, cash_desk_move_items");
  await cleanupAll();
  await stopTestServer();
});

const api = (who, method, url, body) => apiRequest(url, { method, cookie: cookies[who], ...(body ? { body } : {}) });
const customer = () => createCustomer({ created_by: users.rep.id, erp_customer_id: `R${(seq += 1)}${stamp}` });
async function payment(amount, { by = users.rep, c = null } = {}) {
  c ??= await customer();
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id, erp_customer_id_snapshot)
     VALUES ($1, $2, $3, now() - interval '1 hour', $4, $5, 'pending', $4, $4, $6) RETURNING *`,
    [c.id, c.name, amount, by.id, by.name, c.erp_customer_id]
  );
  trackPayment(p.id);
  return { ...p, customer: c };
}
const record = (ids, who = "accountant", extra = {}) => api(who, "POST", "/api/payments/record", { ids: [].concat(ids), ...extra });
const unrecord = (id, who = "accountant", body = { reason: "by mistake" }) => api(who, "POST", `/api/payments/${id}/unrecord`, body);
const card = async (id, who = "accountant") => (await api(who, "GET", `/api/payments/${id}`)).data;
async function handOver(from, to, ids) {
  const r = await api(from, "POST", "/api/cash-handoffs", { to_user_id: users[to].id, payment_ids: ids });
  assert.ok(r.status < 300, JSON.stringify(r.data));
  const id = r.data.id ?? r.data.handoff?.id;
  trackHandoff(id);
  return id;
}
const confirm = async (who, id, body) => { const r = await api(who, "POST", `/api/cash-handoffs/${id}/confirm`, body); assert.equal(r.status, 200, JSON.stringify(r.data)); };
const deskOf = async (user) => (await pool.query("SELECT cash_desk_of($1) AS id", [users[user].id])).rows[0].id;
const balance = async (user) => Number((await pool.query("SELECT COALESCE(SUM(amount_amd), 0) AS amd FROM cash_entries WHERE account_id = $1", [await deskOf(user)])).rows[0].amd);
const balances = async (...who) => Promise.all(who.map(balance));
const income = async () => Number((await pool.query("SELECT COALESCE(SUM(e.amount_amd), 0) AS amd FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id WHERE k.kind <> 'internal'")).rows[0].amd);

test("recorded while the rep holds the cash: on the rep's desk; each approved hand-over moves it; approval adds nothing twice", async () => {
  const start = await balances("rep", "director", "accountant");
  const total = await income();
  const p = await payment(50000);
  assert.equal((await card(p.id)).can_record, true);
  const r = await record(p.id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.recorded.length, 1);
  const now = await card(p.id);
  assert.deepEqual([now.recorded, now.can_record, now.can_unrecord, now.status], [true, false, true, "pending"]);
  const at = async () => (await balances("rep", "director", "accountant")).map((b, i) => b - start[i]);
  assert.deepEqual(await at(), [50000, 0, 0]);
  const h1 = await handOver("rep", "director", [p.id]);
  assert.deepEqual(await at(), [50000, 0, 0], "sent, not approved: still the rep's");
  await confirm("director", h1);
  assert.deepEqual(await at(), [0, 50000, 0]);
  const h2 = await handOver("director", "accountant", [p.id]);
  await confirm("accountant", h2);
  assert.deepEqual(await at(), [0, 0, 50000]);
  assert.equal((await income()) - total, 50000, "the moves are neither income nor expense");
  assert.equal((await card(p.id)).status, "approved");

  // undone step by step: it was recorded by hand, so it stays in Cashflow and goes back with the cash
  assert.equal((await api("admin", "POST", `/api/cash-handoffs/${h2}/undo-confirm`, { reason: "not received" })).status, 200);
  assert.deepEqual(await at(), [0, 50000, 0]);
  assert.equal((await api("director", "POST", `/api/cash-handoffs/${h2}/take-back`, {})).status, 200);
  assert.equal((await api("admin", "POST", `/api/cash-handoffs/${h1}/undo-confirm`, { reason: "not received" })).status, 200);
  assert.deepEqual(await at(), [50000, 0, 0]);
  assert.equal((await card(p.id)).recorded, true);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_desk_moves WHERE handoff_id = ANY($1)", [[h1, h2]])).rows[0].n, 0);
});

test("not recorded before: the office's approval records it on the office desk", async () => {
  const start = await balances("rep", "accountant");
  const p = await payment(7000);
  await confirm("accountant", await handOver("rep", "accountant", [p.id]));
  assert.deepEqual((await balances("rep", "accountant")).map((b, i) => b - start[i]), [0, 7000]);
  assert.equal((await card(p.id)).recorded, true);
});

test("taken out: the warning, a reason, the row and its moves gone, the payment stays, nothing puts it back by itself; a person can", async () => {
  const start = await balances("rep", "director", "accountant");
  const p = await payment(20000);
  const other = await payment(5000);
  await record([p.id, other.id]);
  await confirm("director", await handOver("rep", "director", [p.id, other.id]));
  await confirm("accountant", await handOver("director", "accountant", [p.id, other.id]));
  const warn = (await api("ceo", "GET", `/api/payments/${p.id}/unrecord`)).data;
  assert.deepEqual([warn.amount, warn.desk, warn.stays], [20000, `Office ${stamp}`, false]);
  assert.equal((await unrecord(p.id, "accountant", {})).status, 400);
  assert.equal((await unrecord(p.id, "accountant", { reason: "wrong one", amount: 1 })).status, 409);
  assert.equal((await unrecord(p.id)).status, 200);
  assert.deepEqual((await balances("rep", "director", "accountant")).map((b, i) => b - start[i]), [0, 0, 5000], "the other payment of the hand-overs is untouched");
  let c = await card(p.id);
  assert.deepEqual([c.status, c.recorded, c.can_record], ["approved", false, true]);
  assert.match(c.history.at(-1).reason, /^Taken out of Cashflow \(Office .*\): by mistake$/);
  await pool.query("SELECT payment_cash_backfill()");
  assert.equal((await card(p.id)).recorded, false, "the backfill leaves it out");
  const list = (await api("accountant", "GET", `/api/payments?recorded=no&customer_id=${p.customer.id}`)).data.rows;
  assert.deepEqual(list.map((r) => r.id), [p.id]);
  // the numbers on the tabs of the Recording page
  const waiting = async () => (await api("accountant", "GET", "/api/payments/unrecorded-counts")).data;
  const before = await waiting();
  assert.ok(before.payments >= 1 && Number.isInteger(before.orders) && Number.isInteger(before.expenses));
  assert.equal((await api("rep", "GET", "/api/payments/unrecorded-counts")).status, 403);
  assert.equal((await record(p.id, "ceo")).status, 200);
  assert.equal((await waiting()).payments, before.payments - 1);
  c = await card(p.id);
  assert.equal(c.recorded, true);
  assert.deepEqual((await balances("rep", "director", "accountant")).map((b, i) => b - start[i]), [0, 0, 25000]);
  assert.ok((await pool.query("SELECT 1 FROM cash_entry_log WHERE action = 'delete' AND note LIKE $1", [`App payment ${p.id} %by mistake%`])).rows.length, "the log keeps the row that went");
});

test("her own rows: several answers instead of a guess; a row typed for exactly this payment goes with it, a bigger one stays", async () => {
  const own = async (c, amount) => (await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin, created_by) VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, $1, 'AMD', $1, $2, $3, $4, 'manual', $5) RETURNING id",
    [amount, oil, office, c.erp_customer_id, users.accountant.id])).rows[0].id;
  const p = await payment(30000);
  const big = await own(p.customer, 80000);
  const asked = await record(p.id);
  assert.deepEqual([asked.status, asked.data.code, asked.data.rows.map((r) => r.id)], [409, "held", [big]]);
  assert.equal((await pool.query("SELECT 1 FROM payment_cash_checks WHERE payment_id = $1", [p.id])).rows.length, 0, "only asked, nothing saved");
  assert.equal((await record(p.id, "accountant", { answer: "in_cashflow", row_ids: [big] })).status, 200);
  assert.equal((await api("accountant", "GET", `/api/payments/${p.id}/unrecord`)).data.stays, true);
  await unrecord(p.id);
  assert.equal((await pool.query("SELECT 1 FROM cash_entries WHERE id = $1", [big])).rows.length, 1);
  assert.equal((await record(p.id, "accountant", { answer: "add_row" })).status, 200);

  const q = await payment(12345);
  const exact = await own(q.customer, 12345);
  assert.equal((await record(q.id)).data.recorded[0].action, "adopted");
  await unrecord(q.id);
  assert.equal((await pool.query("SELECT 1 FROM cash_entries WHERE id = $1", [exact])).rows.length, 0);
});

test("the amount corrected: the record follows, on the desk of whoever has the cash; the rep no longer changes a recorded one", async () => {
  const start = await balances("rep", "director");
  const at = async () => (await balances("rep", "director")).map((b, i) => b - start[i]);
  const p = await payment(50000);
  const stay = await payment(3000);
  await record([p.id, stay.id]);
  const own = await api("rep", "POST", `/api/payments/${p.id}/amount`, { amount: 40000, reason: "typed wrong" });
  assert.deepEqual([own.status, own.data.code], [409, "recorded"]);
  const h = await handOver("rep", "director", [p.id, stay.id]);
  await confirm("director", h);
  const fix = await api("admin", "POST", `/api/cash-handoffs/${h}/payments/${p.id}/correct`, { action: "amount", amount: 40000, reason: "customer gave 40000" });
  assert.equal(fix.status, 200, JSON.stringify(fix.data));
  assert.deepEqual(await at(), [0, 43000]);
  assert.equal((await card(p.id)).recorded, true);
  const back = await api("admin", "POST", `/api/cash-handoffs/${h}/payments/${stay.id}/correct`, { action: "not_handed", reason: "stayed with the rep" });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.deepEqual(await at(), [3000, 40000]);
});

test("rows that move cash between desks are changed only through the hand-over", async () => {
  const p = await payment(9000);
  await record(p.id);
  const h = await handOver("rep", "director", [p.id]);
  await confirm("director", h);
  const { rows: [m] } = await pool.query("SELECT out_entry_id FROM cash_desk_moves WHERE handoff_id = $1", [h]);
  const r = await api("admin", "DELETE", `/api/cashflow/entries/${m.out_entry_id}`);
  assert.ok(r.status === 403 || r.status === 409, String(r.status));
  assert.equal((await pool.query("SELECT 1 FROM cash_entries WHERE id = $1", [m.out_entry_id])).rows.length, 1);
});

test("any age: a payment from long before the stop is recorded by hand; the old Excel's rows around it are shown first; one the Excel holds is not", async () => {
  const p = await payment(15000);
  const old = await payment(16000);
  const held = await payment(17000);
  const late = await payment(61000); // the Excel has the same sum, 8 days after
  const waiting = await payment(18000);
  await pool.query("UPDATE payments SET payment_date = now() - interval '90 days', status = 'approved', approved_at = now() - interval '89 days' WHERE id = ANY($1)", [[p.id, old.id, held.id, late.id]]);
  const line = (x, amount) => pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, (now() - interval '88 days')::date, $2)", [x.customer.erp_customer_id, amount]);
  await line(old, 44000);
  await line(held, 17000);
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, (now() - interval '82 days')::date, 61000)", [late.customer.erp_customer_id]);
  const same = await record(late.id);
  assert.deepEqual([same.data.code, same.data.excel.map((r) => r.amount)], ["held", [61000]], "the same sum on another day is asked about too");
  // approved just before the stop, on the check list, nothing like it anywhere: recorded without an empty question
  await pool.query("UPDATE payments SET payment_date = now() - interval '23 days', status = 'approved', approved_at = now() - interval '22 days' WHERE id = $1", [waiting.id]);
  await pool.query("SELECT payment_cash_backfill()");
  assert.equal((await pool.query("SELECT reason FROM payment_cash_checks WHERE payment_id = $1", [waiting.id])).rows[0]?.reason, "before_stop");
  assert.equal((await record(waiting.id)).status, 200);
  assert.equal((await card(p.id)).can_record, true);
  assert.equal((await record(p.id)).status, 200);
  assert.equal((await card(p.id)).recorded, true);
  const asked = await record(old.id);
  assert.deepEqual([asked.data.code, asked.data.excel.map((r) => r.amount)], ["held", [44000]]);
  assert.equal((await record(old.id, "accountant", { answer: "add_row" })).status, 200);
  assert.equal((await card(held.id)).can_record, false);
  assert.equal((await record(held.id, "accountant", { answer: "add_row" })).data.code, "in_excel");
});

test("a day filter is Yerevan's day: a payment after midnight there is today's", async () => {
  const p = await payment(1000);
  await pool.query("UPDATE payments SET payment_date = '2026-12-05T01:30:00+04:00' WHERE id = $1", [p.id]);
  const on = async (day) => (await api("accountant", "GET", `/api/payments?from=${day}&to=${day}&customer_id=${p.customer.id}`)).data.rows.length;
  assert.deepEqual([await on("2026-12-04"), await on("2026-12-05")], [0, 1]);
});

test("returned after a direct approval: the record is on the desk of who has the cash, and no desk is left with a wrong sum", async () => {
  const start = await balances("rep", "director", "ceo", "accountant");
  const at = async () => (await balances("rep", "director", "ceo", "accountant")).map((b, i) => b - start[i]);
  const p = await payment(50000);
  await record(p.id);
  const h = await handOver("rep", "director", [p.id]);
  await confirm("director", h);
  assert.equal((await api("ceo", "POST", `/api/payments/${p.id}/approve`, {})).status, 200);
  assert.deepEqual(await at(), [0, 0, 50000, 0]);
  const back = await api("admin", "POST", `/api/cash-handoffs/${h}/payments/${p.id}/correct`, { action: "not_handed", reason: "stayed with the rep" });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.deepEqual(await at(), [50000, 0, 0, 0]);
  await confirm("accountant", await handOver("rep", "accountant", [p.id]));
  assert.deepEqual(await at(), [0, 0, 0, 50000]);
});

test("two payments of one hand-over taken back at the same moment leave nothing behind", async () => {
  const start = await balances("rep", "director");
  for (let i = 0; i < 6; i++) {
    const [a, b] = [await payment(1000 + i), await payment(500 + i)];
    await record([a.id, b.id]);
    await confirm("director", await handOver("rep", "director", [a.id, b.id]));
    const r = await Promise.all([api("admin", "POST", `/api/payments/${a.id}/reject`, { reason: "wrong record" }), api("ceo", "POST", `/api/payments/${b.id}/reject`, { reason: "wrong record" })]);
    assert.deepEqual(r.map((x) => x.status), [200, 200]);
  }
  assert.deepEqual((await balances("rep", "director")).map((x, i) => x - start[i]), [0, 0]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_desk_moves m WHERE NOT EXISTS (SELECT 1 FROM cash_desk_move_items i WHERE i.move_id = m.id)")).rows[0].n, 0);
});

test("the amount corrected: an app row is made again without a question, a row typed for it gets the new amount, a shared one asks to record again", async () => {
  const own = async (c, amount) => (await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin, created_by) VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, $1, 'AMD', $1, $2, $3, $4, 'manual', $5) RETURNING id",
    [amount, oil, office, c.erp_customer_id, users.accountant.id])).rows[0].id;
  const fix = (p, amount) => api("admin", "POST", `/api/payments/${p.id}/amount`, { amount, reason: "typed wrong" });
  const a = await payment(30000);
  const big = await own(a.customer, 80000);
  await record(a.id, "accountant", { answer: "add_row" });
  assert.equal((await fix(a, 29000)).status, 200);
  assert.equal((await card(a.id)).recorded, true);

  const b = await payment(12345);
  const exact = await own(b.customer, 12345);
  await record(b.id);
  await fix(b, 12000);
  assert.equal((await card(b.id)).recorded, true);
  assert.equal(Number((await pool.query("SELECT amount_amd FROM cash_entries WHERE id = $1", [exact])).rows[0].amount_amd), 12000);

  const c = await payment(20000, { c: a.customer });
  await record(c.id, "accountant", { answer: "in_cashflow", row_ids: [big] });
  await fix(c, 21000);
  const now = await card(c.id);
  assert.deepEqual([now.recorded, now.can_record], [false, true]);
});

test("a look-alike row nobody tied is not \"recorded\"; Transfer stays an internal category", async () => {
  const p = await payment(7700);
  await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin) VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, 7700, 'AMD', 7700, $1, $2, $3, 'bank')",
    [oil, office, p.customer.erp_customer_id]);
  const c = await card(p.id);
  assert.deepEqual([c.recorded, c.can_record], [false, true]);
  assert.equal((await record(p.id)).data.code, "held");
  const { rows: [t] } = await pool.query("SELECT id, parent_id FROM cash_categories WHERE lower(name) = 'transfer'");
  const { rows: [goods] } = await pool.query("SELECT id FROM cash_categories WHERE is_group AND kind = 'expense' ORDER BY id LIMIT 1");
  for (const body of [{ name: "Moves" }, { parent_id: goods.id }]) assert.equal((await api("ceo", "PATCH", `/api/cashflow/categories/${t.id}`, body)).status, 409, JSON.stringify(body));
  if (t.parent_id) assert.equal((await api("ceo", "PATCH", `/api/cashflow/categories/${t.parent_id}`, { direction: "out", section: "operating" })).status, 409);
});

test("two at once record it once; other people cannot; a rejected one cannot be recorded; while the Excel leads, neither", async () => {
  const p = await payment(6000);
  const both = await Promise.all([record(p.id), record(p.id, "ceo")]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM payment_cash_links WHERE payment_id = $1", [p.id])).rows[0].n, 1);
  for (const who of ["rep", "director"]) {
    assert.equal((await record(p.id, who)).status, 403);
    assert.equal((await unrecord(p.id, who)).status, 403);
    assert.equal((await api(who, "GET", `/api/payments/${p.id}/unrecord`)).status, 403);
  }
  const q = await payment(6100);
  await api("admin", "POST", `/api/payments/${q.id}/reject`, { reason: "wrong record" });
  assert.equal((await record(q.id)).data.code, "rejected");
  await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
  const r = await payment(6200);
  assert.equal((await record(r.id)).data.code, "excel_live");
  assert.equal((await card(r.id)).can_record, false);
});
