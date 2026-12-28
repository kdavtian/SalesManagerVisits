// A cash expense recorded in Cashflow and taken out again (docs/money-plan.md M4, money/expenseRecording.js). Made-up data only. Runs alone.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { purgeUser } from "../../src/team/userPurge.js";

const stamp = Date.now().toString(36).slice(-6);
const users = {};
const cookies = {};
let settings;
let office;
let fuel;
const stop = async (on) => {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '20 days', excel_last_order_day = (now() - interval '21 days')::date, excel_stopped_set_at = now() WHERE id = 1");
  else await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [settings.excel_stopped_at, settings.excel_last_order_day, settings.excel_stopped_set_at]);
  forgetExcelStopped();
};
test.before(async () => {
  await startTestServer();
  for (const [key, role] of [["admin", "admin"], ["accountant", "accountant"], ["director", "sales_director"], ["rep", "sales_manager"]]) {
    users[key] = await createUser(role);
    cookies[key] = await loginAs(users[key].email);
  }
  ({ rows: [settings] } = await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1"));
  await stop(true);
  office = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`Office ${stamp}`])).rows[0].id;
  fuel = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'fuel'")).rows[0].id;
});
test.after(async () => {
  await stop(false);
  await pool.query("DELETE FROM cash_expenses");
  await cleanupAll();
  await stopTestServer();
});
const api = (who, method, url, body) => apiRequest(url, { method, cookie: cookies[who], ...(body ? { body } : {}) });
const expense = async (amount, purpose = `fuel ${stamp}`) => (await api("rep", "POST", "/api/cash-expenses", { amount_amd: amount, purpose })).data;
const record = (e, body = { category_id: fuel }, who = "accountant") => api(who, "POST", `/api/cash-expenses/${e.id}/record`, body);
const unrecord = (e, body = { reason: "by mistake" }, who = "accountant") => api(who, "POST", `/api/cash-expenses/${e.id}/unrecord`, body);
const row = async (e, who = "accountant") => (await api(who, "GET", "/api/cash-expenses")).data.rows.find((r) => r.id === e.id);
const onDesk = async (id) => Number((await pool.query("SELECT COALESCE(SUM(amount_amd), 0) AS s FROM cash_entries WHERE account_id = $1", [id])).rows[0].s);
const typed = async (amount) => (await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, info, origin) VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, $1, 'AMD', $1, $2, $3, 'typed', 'manual') RETURNING id", [-amount, fuel, office])).rows[0].id;

test("recorded: money out of the desk of whoever paid; locked until taken out; taken out with a reason, the expense stays", async () => {
  const accounts = async () => (await pool.query("SELECT count(*)::int AS n FROM cash_accounts")).rows[0].n;
  const e = await expense(5000);
  const before = await accounts();
  const c = (await api("accountant", "GET", `/api/cash-expenses/${e.id}/record`)).data;
  assert.match(c.own_desk, /^SM .* desk/);
  assert.ok(c.categories.some((x) => x.id === fuel) && c.desks.some((d) => d.id === office));
  assert.equal(await accounts(), before, "looking makes no desk");
  assert.equal((await record(e, {})).data.code, "category");
  const done = await record(e);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const { rows: [{ id: desk }] } = await pool.query("SELECT cash_desk_of($1) AS id", [users.rep.id]);
  assert.equal(await onDesk(desk), -5000);
  const now = await row(e);
  assert.deepEqual([now.recorded, now.category, now.recorded_by_name], [true, "Fuel", users.accountant.name]);
  assert.equal((await api("rep", "PATCH", `/api/cash-expenses/${e.id}`, { amount_amd: 1 })).data.code, "recorded");
  assert.equal((await api("admin", "DELETE", `/api/cash-expenses/${e.id}`)).data.code, "recorded");
  const del = await api("admin", "DELETE", `/api/cashflow/entries/${now.cash_entry_id}`);
  assert.ok([403, 409].includes(del.status), "not from Cashflow either");
  assert.equal((await record(e)).data.code, "recorded");

  assert.equal((await unrecord(e, {})).data.code, "reason_required");
  assert.equal((await unrecord(e, { reason: "wrong", amount: 1 })).data.code, "changed");
  assert.equal((await unrecord(e)).status, 200);
  assert.equal(await onDesk(desk), 0);
  assert.equal((await row(e)).recorded, false);
  assert.equal((await api("rep", "PATCH", `/api/cash-expenses/${e.id}`, { amount_amd: 5500 })).status, 200);
  const { rows: log } = await pool.query("SELECT action, reason FROM audit_log WHERE entity = 'cash_expense' AND entity_id = $1 ORDER BY id", [String(e.id)]);
  assert.deepEqual(log.map((l) => l.action), ["create", "record", "unrecord", "update"]);
  assert.equal(log[2].reason, "by mistake");
});

test("another desk gave the money back: out of that desk; the same words get the same kind next time; the Not recorded list", async () => {
  const words = `tyres ${stamp}`;
  const e = await expense(7000, words);
  const start = await onDesk(office);
  await record(e, { category_id: fuel, desk_id: office });
  assert.equal((await onDesk(office)) - start, -7000);
  const next = await expense(7100, words.toUpperCase());
  assert.equal((await api("accountant", "GET", `/api/cash-expenses/${next.id}/record`)).data.category_id, fuel);
  const open = (await api("accountant", "GET", "/api/cash-expenses?recorded=no")).data.rows.map((r) => r.id);
  assert.ok(open.includes(next.id) && !open.includes(e.id));
  const bank = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`Bank ${stamp}`])).rows[0].id;
  assert.equal((await record(next, { category_id: fuel, desk_id: bank })).data.code, "desk");
});

test("the same sum typed by hand: asked, never guessed; tied it is not counted twice, and it stays when the expense is taken out", async () => {
  const e = await expense(8800);
  const mine = await typed(8800);
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE amount_amd = -8800")).rows[0].n;
  const asked = await record(e);
  assert.deepEqual([asked.status, asked.data.code, asked.data.rows.map((r) => r.id)], [409, "held", [mine]]);
  assert.equal((await row(e)).recorded, false, "a look-alike is not recorded");
  assert.equal((await record(e, { answer: "in_cashflow", row_id: mine })).status, 200);
  assert.equal(await count(), 1);
  const other = await expense(8800);
  assert.equal((await record(other, { answer: "in_cashflow", row_id: mine })).data.code, "row_taken", "one row, one expense");
  await unrecord(e);
  assert.equal(await count(), 1);
  assert.equal((await record(e, { category_id: fuel, answer: "add_row" })).status, 200);
  assert.equal(await count(), 2);
});

test("a row being changed at the moment it is chosen is not taken; clearing a person's records waits for the recorded ones", async () => {
  const e = await expense(6600);
  const mine = await typed(6600);
  const other = await pool.connect();
  try {
    await other.query("BEGIN");
    await other.query("UPDATE cash_entries SET amount = -9900, amount_amd = -9900 WHERE id = $1", [mine]);
    const waiting = record(e, { answer: "in_cashflow", row_id: mine });
    await new Promise((r) => setTimeout(r, 300));
    await other.query("COMMIT");
    assert.equal((await waiting).data.code, "row_taken");
  } finally {
    other.release();
  }
  const gone = await createUser("sales_manager");
  const { rows: [x] } = await pool.query("INSERT INTO cash_expenses (user_id, amount_amd, purpose) VALUES ($1, 3300, 'x') RETURNING *", [gone.id]);
  await record(x);
  const refused = await api("admin", "DELETE", `/api/users/${gone.id}/records`);
  assert.deepEqual([refused.status, refused.data.mustResolve.cash_expenses_in_cashflow], [409, 1]);
  await unrecord(x);
  assert.equal((await api("admin", "DELETE", `/api/users/${gone.id}/records`)).status, 204);
});

test("two at once: once; other people cannot; the old Excel's own is not recorded again; while the Excel leads, nothing is", async () => {
  const e = await expense(9100);
  assert.deepEqual((await Promise.all([record(e), record(e, undefined, "admin")])).map((r) => r.status).sort(), [200, 409]);
  for (const who of ["rep", "director"]) {
    assert.equal((await record(e, undefined, who)).status, 403);
    assert.equal((await unrecord(e, undefined, who)).status, 403);
    assert.equal((await api(who, "GET", `/api/cash-expenses/${e.id}/record`)).status, 403);
  }
  const old = await expense(9200);
  await pool.query("UPDATE cash_expenses SET created_at = now() - interval '30 days' WHERE id = $1", [old.id]);
  await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, origin) VALUES ((now() - interval '29 days')::date, -9200, 'AMD', -9200, $1, 'excel')", [fuel]);
  assert.equal((await row(old)).recorded, true);
  assert.equal((await record(old)).data.code, "in_excel");
  await stop(false);
  const live = await expense(9300);
  assert.equal((await record(live)).data.code, "excel_live");
  await stop(true);
});

test("money that already belongs to something else is shown, not tied; salary is no cash expense; the sum on the screen counts", async () => {
  const e = await expense(5100);
  assert.equal((await record(e, { category_id: fuel, amount: 5000 })).data.code, "changed");
  const salary = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'salary'")).rows[0].id;
  assert.equal((await record(e, { category_id: salary })).data.code, "category");
  assert.ok(!(await api("accountant", "GET", `/api/cash-expenses/${e.id}/record`)).data.categories.some((c) => c.id === salary));
  const tender = await typed(5100);
  await pool.query("UPDATE cash_entries SET tender_kept = true WHERE id = $1", [tender]);
  const asked = await record(e);
  assert.deepEqual([asked.data.code, asked.data.rows.map((r) => r.fits)], ["held", [false]]);
  assert.equal((await record(e, { answer: "in_cashflow", row_id: tender })).data.code, "row_taken");
  assert.equal((await record(e, { category_id: fuel, answer: "add_row" })).status, 200);
  const put = await api("admin", "PUT", `/api/cashflow/entries/${(await row(e)).cash_entry_id}`, {});
  assert.deepEqual([put.status, put.data.code], [409, "from_expense"]);
});

test("the old Excel: one row answers for one expense, the second is asked about; three booked as one bigger row are asked about", async () => {
  const past = async (e, days) => pool.query("UPDATE cash_expenses SET created_at = now() - make_interval(days => $2) WHERE id = $1", [e.id, days]);
  const excel = (amount) => pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, origin) VALUES ((now() - interval '40 days')::date, $1, 'AMD', $1, $2, 'excel')", [-amount, fuel]);
  const [a, b, part] = [await expense(5103), await expense(5103), await expense(10105)];
  for (const e of [a, b, part]) await past(e, 41);
  await excel(5103);
  await excel(30315);
  assert.deepEqual([(await row(a)).recorded, (await row(b)).recorded], [true, false]);
  assert.equal((await record(a, { category_id: fuel, answer: "add_row" })).data.code, "in_excel");
  assert.equal((await record(b)).data.code, "held");
  assert.equal((await record(b, { category_id: fuel, answer: "add_row" })).status, 200);
  const asked = await record(part);
  assert.deepEqual([asked.data.code, asked.data.excel.map((r) => r.amount)], ["held", [30315]]);
});

test("a purged test user's recorded expenses leave Cashflow with them", async () => {
  const gone = await createUser("sales_manager");
  const { rows: [e] } = await pool.query("INSERT INTO cash_expenses (user_id, amount_amd, purpose) VALUES ($1, 4400, 'x') RETURNING *", [gone.id]);
  assert.equal((await record(e)).status, 200);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await purgeUser(client, gone.id, users.admin.id);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE amount_amd = -4400")).rows[0].n, 0);
});
