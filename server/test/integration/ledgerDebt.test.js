// Owner, 2026-12-21: "accountant records debt collections through app, but the debt balance doesn't change at all". The accountant types
// customer payments on the Cashflow screen (the app's cash ledger) only, not in the Excel, while the Excel is in charge. Such a row now
// lowers the live debt everywhere (Debt balances, the customer card, the credit check, the papers) until the Excel shows the money, and
// the same money is never taken off twice (a rep's collection the row books, a bank payment, the Excel's own line).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackPayment } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { runBooks } from "../../src/money/payments2/books.js";
import { runBridge } from "../../src/money/payments2/bridge.js";
import { liveBalance } from "../../src/money/liveDebt.js";
import { creditSnapshot } from "../../src/orders/creditLimit.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const s = Date.now().toString(36);
const DEBT = 500000;
let admin, acc, rep, accCookie, repCookie, cashAcc, bankAcc, oil, expense, cutoverBefore;
const made = [];
const daysAgo = (n) => new Date(Date.parse(`${yerevanToday()}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);

async function debtor(key) {
  const erp = `LD-${key}-${s}`;
  const c = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id, erp_customer_id: erp });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, synced_at) VALUES ($1, 'x', $2, now())", [erp, DEBT]);
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd) VALUES ($1, $2, CURRENT_DATE - 30, $3)", [erp, `${erp}-1`, DEBT]);
  made.push(erp);
  return { ...c, erp };
}
const ledgerRow = (c, amount, { date = yerevanToday(), category = oil, direction = "in" } = {}) =>
  apiRequest("/api/cashflow/entries", { method: "POST", cookie: accCookie, body: { date, direction, amount, account_id: cashAcc, category_id: category, erp_customer_id: c.erp } });
// the server keeps a copy of the Excel cashflow lines (cashflowCopy.js), read again when their version changes
const bumpCashflow = () => pool.query("UPDATE data_versions SET version = version + 1 WHERE table_name = 'erp_cashflow_lines'").catch(() => {});
const excelLine = async (c, amount, day = yerevanToday()) => {
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, $2, $3)", [c.erp, day, amount]);
  await bumpCashflow();
};
async function balanceRow(c) {
  const r = await apiRequest("/api/debt-balances", { cookie: accCookie });
  assert.equal(r.status, 200);
  return r.data.rows.find((x) => x.internal_customer_id === c.id) ?? { remaining_balance: 0, unrecorded_amd: 0 };
}
async function everywhere(c, expected, label) {
  const row = await balanceRow(c);
  assert.equal(row.remaining_balance, expected, `${label}: Debt balances`);
  const card = await apiRequest(`/api/customers/${c.id}`, { cookie: accCookie });
  assert.equal(card.data.live_debt.debt_amd, expected, `${label}: customer card`);
  assert.equal((await creditSnapshot(pool, c.id)).debt, expected, `${label}: credit check`);
  assert.equal(await liveBalance(pool, c.id), expected, `${label}: papers`);
  return row;
}

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  acc = await createUser("accountant");
  rep = await createUser("sales_manager");
  accCookie = await loginAs(acc.email);
  repCookie = await loginAs(rep.email);
  cashAcc = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`LD cash ${s}`])).rows[0].id;
  bankAcc = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`LD bank ${s}`])).rows[0].id;
  oil = (await pool.query("SELECT id FROM cash_categories WHERE name = 'Oil order'")).rows[0].id;
  expense = (await pool.query("SELECT id FROM cash_categories WHERE kind = 'expense' ORDER BY id LIMIT 1")).rows[0].id;
  // the rows count from the payments cutover: moved back so a row older than 60 days can be tested
  cutoverBefore = (await pool.query("SELECT to_char(payments_cutover, 'YYYY-MM-DD') AS d FROM app_settings WHERE id = 1")).rows[0].d;
  await pool.query("UPDATE app_settings SET payments_cutover = $1 WHERE id = 1", [daysAgo(120)]);
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET payments_cutover = $1 WHERE id = 1", [cutoverBefore]);
  const ids = (await pool.query("SELECT id FROM customers WHERE erp_customer_id = ANY($1)", [made])).rows.map((r) => r.id);
  await pool.query("DELETE FROM tasks WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM payment_book_links WHERE payment_id IN (SELECT id FROM customer_payments WHERE customer_id = ANY($1))", [ids]);
  await pool.query("DELETE FROM customer_payments WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM cash_entry_log WHERE entry_id IN (SELECT id FROM cash_entries WHERE btrim(erp_customer_id) = ANY($1))", [made]);
  await pool.query("DELETE FROM cash_entries WHERE btrim(erp_customer_id) = ANY($1)", [made]);
  await pool.query("DELETE FROM cash_accounts WHERE id = ANY($1)", [[cashAcc, bankAcc]]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = ANY($1)", [made]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = ANY($1)", [made]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [made]);
  await cleanupAll();
  await stopTestServer();
});

test("the accountant's customer row on the Cashflow screen lowers the debt on every screen", async () => {
  const c = await debtor("one");
  await everywhere(c, DEBT, "before");
  const r = await ledgerRow(c, 100000);
  assert.equal(r.status, 201);
  const row = await everywhere(c, DEBT - 100000, "after");
  assert.equal(row.excel_balance, DEBT, "the Excel figure stays visible");
  assert.equal(row.unrecorded_amd, 100000, "shown as money the Excel does not have yet");
  // a second payment adds up; the books track running changes nothing
  await ledgerRow(c, 50000, { date: daysAgo(2) });
  await runBridge(pool);
  await runBooks(pool);
  await everywhere(c, DEBT - 150000, "two rows");
});

test("a rep's collection the accountant then enters on the Cashflow screen is taken off once (before and after the books track)", async () => {
  const c = await debtor("rep");
  const p = await apiRequest("/api/payments", { method: "POST", cookie: repCookie, body: { customer_id: c.id, amount_amd: 100000, payment_date: new Date().toISOString() } });
  assert.equal(p.status, 201);
  trackPayment(p.data.id);
  await everywhere(c, DEBT - 100000, "rep collected");
  await ledgerRow(c, 100000);
  await everywhere(c, DEBT - 100000, "accountant entered it, books track not run yet");
  await runBridge(pool);
  await runBooks(pool);
  const { rows: links } = await pool.query(
    "SELECT l.entry_key FROM payment_book_links l JOIN customer_payments cp ON cp.id = l.payment_id WHERE cp.legacy_payment_id = $1",
    [p.data.id]
  );
  assert.equal(links.length, 1, "the books track booked the rep's payment with the accountant's row");
  // before the fix: the payment counted as "in the Excel" and nothing lowered the debt any more (back to 500,000)
  await everywhere(c, DEBT - 100000, "after the books track");
});

test("once the Excel shows the money, the row stops counting (the Excel debt already holds it)", async () => {
  const c = await debtor("excel");
  await ledgerRow(c, 80000, { date: daysAgo(1) });
  await everywhere(c, DEBT - 80000, "not in the Excel yet");
  await pool.query("UPDATE erp_customer_data SET debt_amd = $2 WHERE erp_customer_id = $1", [c.erp, DEBT - 80000]);
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, $2, 80000)", [c.erp, yerevanToday()]);
  await bumpCashflow();
  await everywhere(c, DEBT - 80000, "in the Excel");
});

test("a row older than 60 days still counts (the Excel may never get it); money out, an expense and an Excel row do not", async () => {
  const c = await debtor("old");
  await ledgerRow(c, 30000, { date: daysAgo(75) });
  await ledgerRow(c, 20000, { category: expense });
  await ledgerRow(c, 10000, { direction: "out" });
  await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin) VALUES (CURRENT_DATE, 40000, 'AMD', 40000, $1, $2, $3, 'excel')",
    [oil, cashAcc, c.erp]
  );
  await everywhere(c, DEBT - 30000, "only the old customer row");
  // before the payments cutover: not counted (those rows were typed in the Excel as well)
  await pool.query("UPDATE app_settings SET payments_cutover = $1 WHERE id = 1", [daysAgo(60)]);
  try {
    await everywhere(c, DEBT, "before the cutover");
  } finally {
    await pool.query("UPDATE app_settings SET payments_cutover = $1 WHERE id = 1", [daysAgo(120)]);
  }
});

test("a bank payment and the statement line added as a ledger row are the same money: taken off once", async () => {
  const c = await debtor("bank");
  const b = await apiRequest("/api/payments2/bank/payments", { method: "POST", cookie: accCookie, body: { customer_id: c.id, amount: 60000, account_id: bankAcc, day: yerevanToday(), method: "bank" } });
  assert.equal(b.status, 201);
  await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin) VALUES (CURRENT_DATE, 60000, 'AMD', 60000, $1, $2, $3, 'bank')",
    [oil, bankAcc, c.erp]
  );
  await everywhere(c, DEBT - 60000, "before the books track");
  await runBridge(pool);
  await runBooks(pool);
  await everywhere(c, DEBT - 60000, "after the books track");
});

test("the row closes the customer's open debt-collection task, as a rep's collection does", async () => {
  const c = await debtor("task");
  await pool.query(
    `INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, due_is_next_visit, auto_kind, task_kind)
     VALUES ('collect', $1, $2, $3, CURRENT_DATE, true, 'debt_collection', 'collect_debt')`,
    [admin.id, rep.id, c.id]
  );
  await ledgerRow(c, DEBT);
  // closed right after the save answer is sent (the save itself never waits for it)
  let status = "open";
  for (let i = 0; i < 40 && status === "open"; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    status = (await pool.query("SELECT status FROM tasks WHERE customer_id = $1 AND auto_kind = 'debt_collection'", [c.id])).rows[0].status;
  }
  assert.equal(status, "done");
});

test("the Excel books the row in parts (30,000 + 20,000 for one 50,000 row): the row stops counting", async () => {
  const c = await debtor("parts");
  await ledgerRow(c, 50000);
  await everywhere(c, DEBT - 50000, "not in the Excel yet");
  await pool.query("UPDATE erp_customer_data SET debt_amd = $2 WHERE erp_customer_id = $1", [c.erp, DEBT - 50000]);
  await excelLine(c, 30000);
  await excelLine(c, 20000, daysAgo(1));
  await everywhere(c, DEBT - 50000, "in the Excel in two lines");
});

test("two rep collections (30,000 + 20,000) the accountant enters as one 50,000 row: 50,000 off, not 100,000", async () => {
  const c = await debtor("group");
  for (const amount of [30000, 20000]) {
    const p = await apiRequest("/api/payments", { method: "POST", cookie: repCookie, body: { customer_id: c.id, amount_amd: amount, payment_date: new Date().toISOString() } });
    assert.equal(p.status, 201);
    trackPayment(p.data.id);
  }
  await ledgerRow(c, 50000);
  await everywhere(c, DEBT - 50000, "before the books track");
  await runBridge(pool);
  await runBooks(pool);
  await everywhere(c, DEBT - 50000, "after the books track");
});

test("one Excel line answers for one piece of money: a rep payment the Excel holds and a different row of the same amount", async () => {
  const c = await debtor("pool");
  // the rep's 100,000 is in the Excel (line + debt); the accountant's 100,000 two days later is another payment, Excel does not have it
  const p = await apiRequest("/api/payments", { method: "POST", cookie: repCookie, body: { customer_id: c.id, amount_amd: 100000, payment_date: new Date(Date.parse(`${daysAgo(3)}T09:00:00Z`)).toISOString() } });
  assert.equal(p.status, 201);
  trackPayment(p.data.id);
  await pool.query("UPDATE erp_customer_data SET debt_amd = $2 WHERE erp_customer_id = $1", [c.erp, DEBT - 100000]);
  await excelLine(c, 100000, daysAgo(3));
  await everywhere(c, DEBT - 100000, "the rep's payment is in the Excel");
  await ledgerRow(c, 100000, { date: daysAgo(1), category: oil });
  // the row pairs with the rep's payment (same amount, within 5 days) = the same money, which the Excel holds: nothing more is taken off
  await everywhere(c, DEBT - 100000, "the row is the rep's payment");
  // a second, different 100,000 from the accountant: no Excel line left for it
  await ledgerRow(c, 100000);
  await everywhere(c, DEBT - 200000, "a second payment");
});

test("a deleted row stops counting at once", async () => {
  const c = await debtor("del");
  const r = await ledgerRow(c, 70000);
  await everywhere(c, DEBT - 70000, "typed");
  const d = await apiRequest(`/api/cashflow/entries/${r.data.id}`, { method: "DELETE", cookie: accCookie });
  assert.equal(d.status, 200);
  await everywhere(c, DEBT, "deleted");
});

test("the books track's choice stands: a later payment of the same amount does not take the booked payment's row", async () => {
  const c = await debtor("choice");
  const pay = async (day) => {
    const p = await apiRequest("/api/payments", { method: "POST", cookie: repCookie, body: { customer_id: c.id, amount_amd: 100000, payment_date: new Date(Date.parse(`${day}T09:00:00Z`)).toISOString() } });
    assert.equal(p.status, 201);
    trackPayment(p.data.id);
    return p.data.id;
  };
  const first = await pay(daysAgo(3));
  await ledgerRow(c, 100000, { date: daysAgo(1) });
  await runBridge(pool);
  await runBooks(pool);
  const { rows } = await pool.query("SELECT 1 FROM payment_book_links l JOIN customer_payments cp ON cp.id = l.payment_id WHERE cp.legacy_payment_id = $1", [first]);
  assert.equal(rows.length, 1, "the first payment is booked with the accountant's row");
  // a second, different collection one day from the row: the row is still the first payment's money, the second one counts on its own
  await pay(yerevanToday());
  await everywhere(c, DEBT - 200000, "two collections, one row");
});

test("a payment the Excel sync approved uses up its own Excel line: a different row of the same amount still counts", async () => {
  const c = await debtor("fromerp");
  const p = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, erp_customer_id_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id, approved_from_erp)
     VALUES ($1, 'x', $2, 100000, $3, $4, 'Rep', 'approved', $4, $4, true) RETURNING id`,
    [c.id, c.erp, new Date(Date.parse(`${daysAgo(2)}T09:00:00Z`)).toISOString(), rep.id]
  );
  trackPayment(p.rows[0].id);
  await pool.query("UPDATE erp_customer_data SET debt_amd = $2 WHERE erp_customer_id = $1", [c.erp, DEBT - 100000]);
  await excelLine(c, 100000, daysAgo(2));
  await ledgerRow(c, 100000, { date: daysAgo(2) }); // the accountant's record of that same payment
  await everywhere(c, DEBT - 100000, "the same money, in the Excel");
  await ledgerRow(c, 100000, { date: daysAgo(1) }); // another 100,000: no Excel line left for it
  await everywhere(c, DEBT - 200000, "another payment");
});

test("a row confirmed as a second, real movement (\"both are right\") is not cancelled by the Excel line it was checked against", async () => {
  const c = await debtor("twin");
  await pool.query("UPDATE erp_customer_data SET debt_amd = $2 WHERE erp_customer_id = $1", [c.erp, DEBT - 40000]);
  await excelLine(c, 40000);
  await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin) VALUES ($1, 40000, 'AMD', 40000, $2, $3, $4, 'excel')",
    [yerevanToday(), oil, cashAcc, c.erp]
  );
  const first = await ledgerRow(c, 40000);
  assert.equal(first.status, 409, "the app warns that Excel has the same movement");
  const r = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: accCookie, body: { date: yerevanToday(), direction: "in", amount: 40000, account_id: cashAcc, category_id: oil, erp_customer_id: c.erp, confirm_twin: true } });
  assert.equal(r.status, 201);
  await everywhere(c, DEBT - 80000, "the Excel's 40,000 and the accountant's second 40,000");
});

test("a payment the books track booked partly with an Excel row and partly with the accountant's row: only the app part is taken off", async () => {
  const c = await debtor("mixed");
  // the rep collects 100,000; the Excel holds 60,000 of it (line + debt), the accountant types the other 40,000 on the Cashflow screen
  const p = await apiRequest("/api/payments", { method: "POST", cookie: repCookie, body: { customer_id: c.id, amount_amd: 100000, payment_date: new Date().toISOString() } });
  assert.equal(p.status, 201);
  trackPayment(p.data.id);
  await pool.query("UPDATE erp_customer_data SET debt_amd = $2 WHERE erp_customer_id = $1", [c.erp, DEBT - 60000]);
  await excelLine(c, 60000);
  await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin) VALUES ($1, 60000, 'AMD', 60000, $2, $3, $4, 'excel')",
    [yerevanToday(), oil, cashAcc, c.erp]
  );
  await ledgerRow(c, 40000);
  await runBridge(pool);
  await runBooks(pool);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM payment_book_links l JOIN customer_payments cp ON cp.id = l.payment_id WHERE cp.legacy_payment_id = $1", [p.data.id]);
  assert.equal(rows[0].n, 2, "booked with the Excel row and the accountant's row");
  await everywhere(c, DEBT - 100000, "60,000 in the Excel + 40,000 typed in the app");
});

test("a \"both are right\" row that records a rep's collection keeps its confirmation", async () => {
  const c = await debtor("twinpair");
  // the Excel holds another 40,000 of today (line + Cash row + debt); the rep collects a distinct 40,000, the accountant types it too
  await pool.query("UPDATE erp_customer_data SET debt_amd = $2 WHERE erp_customer_id = $1", [c.erp, DEBT - 40000]);
  await excelLine(c, 40000);
  await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin) VALUES ($1, 40000, 'AMD', 40000, $2, $3, $4, 'excel')",
    [yerevanToday(), oil, cashAcc, c.erp]
  );
  const p = await apiRequest("/api/payments", { method: "POST", cookie: repCookie, body: { customer_id: c.id, amount_amd: 40000, payment_date: new Date().toISOString() } });
  assert.equal(p.status, 201);
  trackPayment(p.data.id);
  const r = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: accCookie, body: { date: yerevanToday(), direction: "in", amount: 40000, account_id: cashAcc, category_id: oil, erp_customer_id: c.erp, confirm_twin: true } });
  assert.equal(r.status, 201);
  await everywhere(c, DEBT - 80000, "the Excel's 40,000 and the rep's distinct 40,000");
});
