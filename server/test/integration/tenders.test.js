// Tender deposits (owner, 2026-12-27): money paid for a tender is money to get back, not a cost; what comes back, what is kept, and who is told
// when it is late. Isolated: it stops the Excel.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { checkLateTenders } from "../../src/money/tenders.js";

const S = `ITT-${Date.now()}`;
const DAY = "2034-05-10"; // a month of its own, so the totals are this file's rows only
let admin, accountant, adminCookie, accCookie, dirCookie, repCookie, account;
const as = (cookie) => (method, path, body) => apiRequest(`/api/cashflow${path}`, { method, cookie, ...(body ? { body } : {}) });
let acc, adm;

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  accountant = await createUser("accountant");
  adminCookie = await loginAs(admin.email);
  accCookie = await loginAs(accountant.email);
  dirCookie = await loginAs((await createUser("operations_director")).email);
  repCookie = await loginAs((await createUser("sales_manager")).email);
  acc = as(accCookie);
  adm = as(adminCookie);
  account = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`${S} bank`])).rows[0].id;
});
test.after(async () => {
  await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [account]);
  await pool.query("DELETE FROM tasks WHERE auto_kind = 'tender_late' AND title LIKE $1", [`%${S}%`]);
  await pool.query("DELETE FROM tenders WHERE code LIKE $1", [`${S}%`]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [account]);
  await cleanupAll();
  await stopTestServer();
});
const money = (over) => ({ action: "pay", amount: 3750000, account_id: account, date: DAY, client_ref: `${S}-${Math.random()}`, ...over });
const month = async () => (await adm("GET", "/summary?from=2034-05-01&to=2034-05-31")).data;
const balance = async () => Number((await pool.query("SELECT COALESCE(SUM(amount), 0) AS b FROM cash_entries WHERE account_id = $1", [account])).rows[0].b);

test("a deposit is not a cost; it comes back in parts and the tender closes; more than is owed is refused", async () => {
  const made = await acc("POST", "/tenders", { code: `${S}-1`, holder: "Ministry", due_date: "2034-06-01", money: money() });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const id = made.data.tender.id;
  assert.equal(made.data.tender.owed_amd, 3750000);
  assert.equal(await balance(), -3750000);
  let m = await month();
  assert.deepEqual([m.in_amd, m.out_amd], [0, 0], "neither income nor expense");

  const back = await acc("POST", `/tenders/${id}/money`, money({ action: "return", amount: 750000 }));
  assert.equal(back.data.tender.owed_amd, 3000000);
  assert.equal(back.data.tender.returned_amd, 750000);
  const more = await acc("POST", `/tenders/${id}/money`, money({ action: "return", amount: 3000001 }));
  assert.deepEqual([more.status, more.data.code], [409, "too_much"]);
  const rest = await acc("POST", `/tenders/${id}/money`, money({ action: "return", amount: 3000000 }));
  assert.equal(rest.data.tender.owed_amd, 0);
  assert.equal(await balance(), 0);
  assert.equal((await acc("DELETE", `/tenders/${id}`)).data.code, "has_rows");
});

test("the same tap sent twice makes one row and one tender", async () => {
  const body = { code: `${S}-2`, money: money({ amount: 100000 }) };
  const a = await acc("POST", "/tenders", body);
  const b = await acc("POST", "/tenders", body);
  assert.equal(b.data.tender.id, a.data.tender.id);
  assert.equal(b.data.tender.rows.length, 1);
  const ret = money({ action: "return", amount: 40000 });
  const [x, y] = await Promise.all([acc("POST", `/tenders/${a.data.tender.id}/money`, ret), acc("POST", `/tenders/${a.data.tender.id}/money`, ret)]);
  assert.deepEqual([x.status, y.status], [200, 200]);
  assert.equal((await acc("GET", `/tenders/${a.data.tender.id}`)).data.tender.owed_amd, 60000);
  assert.equal((await acc("POST", "/tenders", { code: `${S}-2`.toLowerCase(), money: money() })).data.code, "exists");
});

test("a deposit the customer keeps becomes an expense, and the account's balance does not move", async () => {
  const { data } = await acc("POST", "/tenders", { code: `${S}-3`, money: money({ amount: 500000 }) });
  const id = data.tender.id;
  await acc("POST", `/tenders/${id}/money`, money({ action: "return", amount: 200000 }));
  const [before, was] = [await balance(), await month()];
  const kept = await acc("POST", `/tenders/${id}/money`, { action: "kept", date: DAY, client_ref: `${S}-k` });
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  const t = kept.data.tender;
  assert.deepEqual([t.paid_amd, t.returned_amd, t.lost_amd, t.owed_amd], [500000, 200000, 300000, 0]);
  assert.equal(await balance(), before);
  assert.equal((await month()).out_amd - was.out_amd, 300000);
});

test("a kept deposit is undone on the tender, both rows together; Cashflow refuses to change one of them alone", async () => {
  const { data } = await acc("POST", "/tenders", { code: `${S}-8`, money: money({ amount: 500000 }) });
  const id = data.tender.id;
  const [before, was] = [await balance(), await month()];
  const kept = (await acc("POST", `/tenders/${id}/money`, { action: "kept", date: DAY })).data.tender;
  const pair = kept.rows.filter((r) => r.account === null);
  assert.equal(pair.length, 2, "on no account: a bank statement never meets them");
  for (const r of pair) {
    assert.equal((await adm("DELETE", `/entries/${r.id}`)).data.code, "tender_kept");
    assert.equal((await adm("PUT", `/entries/${r.id}`, {})).data.code, "tender_kept");
  }
  const undone = (await acc("POST", `/tenders/${id}/money`, { action: "kept_undo" })).data.tender;
  assert.deepEqual([undone.owed_amd, undone.lost_amd, undone.kept, undone.rows.length], [500000, 0, false, 1]);
  assert.equal(await balance(), before);
  assert.equal((await month()).out_amd, was.out_amd);
});

test("money to get back always names its tender; a row moved to an ordinary category leaves it", async () => {
  const { rows: cats } = await pool.query("SELECT id, lower(name) AS name FROM cash_categories WHERE lower(name) IN ('tender deposits', 'office')");
  const cat = (n) => cats.find((c) => c.name === n).id;
  const entry = (category) => ({ date: DAY, direction: "out", amount: 900, account_id: account, category_id: cat(category) });
  assert.equal((await acc("POST", "/entries", entry("tender deposits"))).status, 400);
  const { data } = await acc("POST", "/tenders", { code: `${S}-9`, money: money({ amount: 1000 }) });
  const row = data.tender.rows[0].id;
  assert.equal((await acc("PUT", `/entries/${row}`, entry("tender deposits"))).status, 200, "its amount can be corrected");
  assert.equal((await acc("GET", `/tenders/${data.tender.id}`)).data.tender.owed_amd, 900);
  assert.equal((await acc("PUT", `/entries/${row}`, entry("office"))).status, 200);
  assert.equal((await acc("GET", `/entries/${row}`)).data.tender, null);
  assert.equal((await acc("DELETE", `/tenders/${data.tender.id}`)).status, 200);
});

test("the same new tender sent twice at once is one tender, a guarantee without a fee too; no such day is refused", async () => {
  for (const [n, m] of [["10", money({ amount: 5000 })], ["11", money({ action: "guarantee", amount: 7000 })]]) {
    const body = { code: `${S}-${n}`, money: m };
    const answers = await Promise.all([1, 2, 3].map(() => acc("POST", "/tenders", body)));
    assert.deepEqual(answers.map((r) => r.status), [200, 200, 200]);
    assert.equal(new Set(answers.map((r) => r.data.tender.id)).size, 1);
  }
  assert.equal((await acc("POST", "/tenders", { code: `${S}-12`, due_date: "2034-02-31" })).data.code, "date");
});

test("a bank guarantee moves no money: only its fee is an expense", async () => {
  const [before, was] = [await balance(), await month()];
  const { data } = await acc("POST", "/tenders", { code: `${S}-4`, money: money({ action: "guarantee", amount: 9000000, fee: 45000, until: "2035-05-10" }) });
  assert.deepEqual([data.tender.owed_amd, data.tender.guarantee_amd, data.tender.guarantee_until], [0, 9000000, "2035-05-10"]);
  assert.equal(await balance(), before - 45000);
  assert.equal((await month()).out_amd - was.out_amd, 45000);
});

test("lost: back within 7 days; won: the date must be chosen", async () => {
  const { data } = await acc("POST", "/tenders", { code: `${S}-5`, money: money({ amount: 1000 }) });
  const id = data.tender.id;
  assert.equal((await acc("PATCH", `/tenders/${id}`, { status: "won" })).data.code, "due_needed");
  assert.equal((await acc("PATCH", `/tenders/${id}`, { status: "won", due_date: "2035-01-01" })).data.tender.due_date, "2035-01-01");
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Yerevan" });
  const lost = (await acc("PATCH", `/tenders/${id}`, { status: "lost" })).data.tender;
  assert.equal(Math.round((Date.parse(lost.due_date) - Date.parse(today)) / 86400000), 7);
});

test("a row typed as Office becomes the tender's deposit and leaves the expenses; an Excel row only once the Excel stopped", async () => {
  const office = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'office'")).rows[0].id;
  const add = async (origin) => (await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, origin, info) VALUES ($1, -3750000, 'AMD', -3750000, $2, $3, $4, 'Tender') RETURNING id", [DAY, office, account, origin])).rows[0].id;
  const row = await add("manual");
  const was = await month();
  const r = await acc("POST", "/tenders/link", { entry_id: row, code: `${S}-6`, holder: "City" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.tender.owed_amd, 3750000);
  assert.equal(was.out_amd - (await month()).out_amd, 3750000);
  assert.equal((await acc("GET", `/entries/${row}`)).data.tender.code, `${S}-6`);

  const excel = await add("excel");
  const link = (as_) => as_("POST", "/tenders/link", { entry_id: excel, tender_id: r.data.tender.id });
  assert.equal((await link(adm)).data.code, "fixed_row", "the next Excel refresh would replace it");
  await pool.query("UPDATE app_settings SET excel_stopped_at = '2034-01-01', excel_last_order_day = '2034-01-01', excel_stopped_set_at = now() WHERE id = 1");
  forgetExcelStopped();
  assert.equal((await link(acc)).data.code, "fixed_row", "management only");
  assert.equal((await link(adm)).data.tender.owed_amd, 7500000);
});

test("who may: the operations director reads, a rep sees nothing", async () => {
  assert.equal((await as(dirCookie)("GET", "/tenders")).status, 200);
  assert.equal((await as(dirCookie)("POST", "/tenders", { code: `${S}-x`, money: money() })).status, 403);
  assert.equal((await as(repCookie)("GET", "/tenders")).status, 403);
});

test("late: one task for the accountant, the admin's 7 days later, once per date", async () => {
  const { data } = await acc("POST", "/tenders", { code: `${S}-7`, holder: "Late city", due_date: "2026-03-10", money: money({ amount: 700000 }) });
  const tasks = async () => (await pool.query("SELECT assignee_id FROM tasks WHERE auto_kind = 'tender_late' AND title LIKE $1", [`%${S}-7`])).rows.map((r) => r.assignee_id);
  const run = (day) => checkLateTenders(new Date(`${day}T08:00:00Z`), { force: true });
  await run("2026-03-10");
  assert.deepEqual(await tasks(), [], "not late on the day itself");
  await run("2026-03-11");
  assert.ok((await tasks()).includes(accountant.id));
  assert.ok(!(await tasks()).includes(admin.id));
  await run("2026-03-12");
  assert.equal((await tasks()).filter((x) => x === accountant.id).length, 1);
  await run("2026-03-18");
  assert.equal((await tasks()).filter((x) => x === admin.id).length, 1);
  // a new date starts again; money that came back asks for nothing
  await acc("PATCH", `/tenders/${data.tender.id}`, { due_date: "2026-04-01" });
  await acc("POST", `/tenders/${data.tender.id}/money`, money({ action: "return", amount: 700000 }));
  await run("2026-04-20");
  assert.equal((await tasks()).filter((x) => x === accountant.id).length, 1);
});
