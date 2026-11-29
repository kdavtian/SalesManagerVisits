// Plan item 1.6 (owner, 2026-11-29): "the books-track rule decides everywhere". Whether a payment is in the Excel is ONE decision
// (money/paymentExcelMatch.js): since the payments v2 cutover the books track (one Excel row may book several payments), before it the old
// one-line-per-payment rule. The "In Excel" chip, the "Not in Excel" number, the anti-fraud watch, the live debt and the credit check all
// read it, so 30,000 + 20,000 booked as one 50,000 row is booked everywhere and never subtracted twice from the Excel debt.
// Also: the bridge brings a copy back when the old payment is approved again after a rejection, and only admin / CEO void a bridged copy.
// Isolated (test/isolated-tests.txt): the copy and the matching act on every payment since the cutover.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { runBridge } from "../../src/money/payments2/bridge.js";
import { runBooks } from "../../src/money/payments2/books.js";
import { runAntiFraud } from "../../src/money/antiFraud.js";
import { liveAdjustments, liveBalance } from "../../src/money/liveDebt.js";
import { evaluateCredit } from "../../src/orders/creditLimit.js";
import { IN_EXCEL_SQL, EXCEL_MISSING_SQL, excelStateOf, settleWithCashflow } from "../../src/money/paymentExcelMatch.js";

const TAG = Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);
let admin, rep, director, cookies, account, category;
const customers = [];

async function shop(n, excelDebt) {
  const erp = `IPX${TAG}-${n}`;
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: erp });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, synced_at) VALUES ($1, 'x', $2, now())", [erp, excelDebt]);
  c.erp = erp;
  customers.push(c);
  return c;
}
async function oldPayment(c, amount, { daysAgo = 4, status = "approved", holder = rep } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, erp_customer_id_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot,
       status, created_by, current_holder_id)
     VALUES ($1, 'x', $2, $3, now() - make_interval(days => $4), $5, 'Rep', $6, $5, $7) RETURNING id`,
    [c.id, c.erp, amount, daysAgo, rep.id, status, holder.id]
  );
  return rows[0].id;
}
// the same Excel payment in both copies of the workbook's cash: the Cash table (books track) and the cashflow lines (old rule)
async function excelPayment(c, amount, daysAgo = 4, { cashTable = true, cashflow = true } = {}) {
  if (cashTable) {
    await pool.query(
      `INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, erp_customer_id, origin)
       VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date - $1::int, $2, $2, $3, $4, $5, 'excel')`,
      [daysAgo, amount, category, account, c.erp]
    );
  }
  if (cashflow) await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, (now() AT TIME ZONE 'Asia/Yerevan')::date - $2::int, $3)", [c.erp, daysAgo, amount]);
}
const chip = async (paymentId) => (await pool.query(`SELECT ${IN_EXCEL_SQL} AS in_excel, ${EXCEL_MISSING_SQL} AS missing FROM payments p WHERE p.id = $1`, [paymentId])).rows[0];
const copyOf = async (legacyId) => (await pool.query("SELECT * FROM customer_payments WHERE legacy_payment_id = $1", [legacyId])).rows[0];
const alertOf = async (paymentId) => (await pool.query("SELECT status FROM fraud_alerts WHERE dedupe_key = $1", [`nie:${paymentId}`])).rows[0];
const sync = async () => {
  await runBridge();
  await runBooks();
};

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  director = await createUser("sales_director");
  cookies = { admin: await loginAs(admin.email), rep: await loginAs(rep.email) };
  await pool.query("UPDATE app_settings SET payments_cutover = $1::date - 10 WHERE id = 1", [today]);
  account = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`Cash IPX${TAG}`])).rows[0].id;
  category = (await pool.query("SELECT id FROM cash_categories WHERE name = 'Oil order'")).rows[0].id;
});

test.after(async () => {
  const ids = customers.map((c) => c.id);
  const erps = customers.map((c) => c.erp);
  await pool.query("DELETE FROM fraud_alerts WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM customer_payments WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM payments WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM cash_entries WHERE erp_customer_id = ANY($1)", [erps]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = ANY($1)", [erps]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [erps]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [account]);
  await cleanupAll();
  await stopTestServer();
});

test("30,000 + 20,000 booked as one 50,000 Excel row: chip In Excel, no fraud alert, live debt = the Excel debt, credit check not fooled", async () => {
  // the Excel debt 100,000 already counts the 50,000 the accountant booked
  const c = await shop("group", 100000);
  const a = await oldPayment(c, 30000);
  const b = await oldPayment(c, 20000);
  await excelPayment(c, 50000);
  await sync();
  assert.equal((await copyOf(a)).books_state, "matched");
  assert.equal((await copyOf(b)).books_state, "matched");

  for (const id of [a, b]) assert.deepEqual(await chip(id), { in_excel: true, missing: false });
  const list = await apiRequest(`/api/payments?customer_id=${c.id}`, { cookie: cookies.admin });
  assert.equal(list.status, 200);
  const rows = (list.data.payments ?? list.data.rows ?? list.data).filter((p) => p.id === a || p.id === b);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((p) => p.in_excel === true), "the Payments list's chip says In Excel");

  await runAntiFraud();
  assert.equal(await alertOf(a), undefined);
  assert.equal(await alertOf(b), undefined);

  const adj = (await liveAdjustments(pool, [c.id])).get(c.id);
  assert.equal(adj?.payments_amd ?? 0, 0, "nothing subtracted from an Excel debt that already has it");
  assert.equal(await liveBalance(pool, c.id), 100000);
  await pool.query("UPDATE customers SET credit_limit_amd = 120000 WHERE id = $1", [c.id]);
  const credit = await evaluateCredit(pool, c.id, 30000);
  assert.equal(credit.debt, 100000);
  assert.equal(credit.exceeded, true, "130,000 is over the 120,000 limit (the old rule saw 80,000 and let it through)");
  const card = await apiRequest(`/api/customers/${c.id}`, { cookie: cookies.admin });
  assert.equal(card.data.live_debt.debt_amd, 100000);
  assert.equal(card.data.live_debt.payments_not_in_excel_amd, 0);
  // the customer card's "Payments received" lists the Excel row once, not the two app payments again
  const received = await apiRequest(`/api/customers/${c.id}/payments-received`, { cookie: cookies.admin });
  assert.deepEqual(received.data.rows.map((r) => [r.source, r.amount_amd]), [["excel", 50000]]);
});

test("one payment = one Excel row: booked, In Excel, nothing subtracted", async () => {
  const c = await shop("one", 60000);
  const id = await oldPayment(c, 40000);
  await excelPayment(c, 40000, 3);
  await sync();
  assert.equal((await copyOf(id)).books_state, "matched");
  assert.deepEqual(await chip(id), { in_excel: true, missing: false });
  assert.equal(await liveBalance(pool, c.id), 60000);
});

test("not booked: Not in Excel, a fraud alert, and the live debt and credit check count the payment", async () => {
  const c = await shop("open", 90000);
  const id = await oldPayment(c, 25000, { status: "pending" });
  // the Cash table is loaded past the payment's day (another customer's row today): the books track's "open" is a real answer
  await excelPayment(await shop("other", 0), 1000, 0);
  await sync();
  assert.equal((await copyOf(id)).books_state, "open");
  assert.deepEqual(await chip(id), { in_excel: false, missing: true });
  await runAntiFraud();
  assert.equal((await alertOf(id))?.status, "open");
  assert.equal(await liveBalance(pool, c.id), 65000);
  assert.equal((await evaluateCredit(pool, c.id, 0)).debt, 65000);
});

test("chip and anti-fraud follow the books track; the money never subtracts what the debt's own cashflow lines already hold", async () => {
  // the cashflow lines (they arrive with the Excel debt) show 15,000, the Cash table (books track) has no such row yet but is loaded past
  // that day: the chip says Not in Excel (the books track decides), the live debt does NOT subtract it again (owner: no double subtraction)
  const c = await shop("disagree", 50000);
  const id = await oldPayment(c, 15000);
  await excelPayment(c, 15000, 4, { cashTable: false });
  await sync();
  assert.equal((await copyOf(id)).books_state, "open");
  assert.deepEqual(await chip(id), { in_excel: false, missing: true });
  assert.equal(await liveBalance(pool, c.id), 50000);
  assert.equal((await evaluateCredit(pool, c.id, 0)).debt, 50000);
});

test("a stale Cash table (loaded only up to before the payment, or a mistyped future date) leaves the decision to the old rule", async () => {
  const c = await shop("stale", 40000);
  const id = await oldPayment(c, 16000, { daysAgo: 0 });
  await runBridge();
  // move every Excel row of the Cash table before today, plus one row dated next year that must not count as "loaded"
  const { rows: moved } = await pool.query(
    "UPDATE cash_entries SET entry_date = entry_date - 30 WHERE origin = 'excel' AND entry_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date RETURNING id"
  );
  await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, erp_customer_id, origin)
     VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date + 400, 1, 1, $1, $2, $3, 'excel')`,
    [category, account, c.erp]
  );
  try {
    assert.equal((await copyOf(id)).books_state, "open");
    assert.deepEqual(await chip(id), { in_excel: false, missing: false }); // the old rule: nothing found, but younger than 3 days
    await excelPayment(c, 16000, 0, { cashTable: false });
    assert.equal((await chip(id)).in_excel, true, "no books result: the cashflow line decides");
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE erp_customer_id = $1 AND entry_date > (now() AT TIME ZONE 'Asia/Yerevan')::date", [c.erp]);
    await pool.query("UPDATE cash_entries SET entry_date = entry_date + 30 WHERE id = ANY($1)", [moved.map((r) => r.id)]);
  }
});

test("no books result: a payment before the cutover and a copy voided by admin are judged by the old rule", async () => {
  const c = await shop("old", 70000);
  const before = await oldPayment(c, 11000, { daysAgo: 12 }); // the cutover is 10 days ago: never copied
  await excelPayment(c, 11000, 12, { cashTable: false });
  const voided = await oldPayment(c, 12000);
  await excelPayment(c, 12000, 4, { cashTable: false });
  await sync();
  assert.equal(await copyOf(before), undefined);
  const copy = await copyOf(voided);
  const r = await apiRequest(`/api/payments2/${copy.id}/void`, { method: "POST", cookie: cookies.admin, body: { reason: "kept in the old module" } });
  assert.equal(r.status, 200);
  assert.deepEqual(await chip(before), { in_excel: true, missing: false });
  assert.deepEqual(await chip(voided), { in_excel: true, missing: false });
  assert.equal(await liveBalance(pool, c.id), 70000);
});

test("excelStateOf: ERP first, then the books track, the old rule only when the books track has no result", () => {
  assert.deepEqual(excelStateOf({ fromErp: true, booksBooked: false, oldRule: () => false }), { inExcel: true, by: "erp" });
  assert.deepEqual(excelStateOf({ booksBooked: true, oldRule: () => false }), { inExcel: true, by: "books" });
  assert.deepEqual(excelStateOf({ booksBooked: false, oldRule: () => true }), { inExcel: false, by: "books" });
  assert.deepEqual(excelStateOf({ booksBooked: null, oldRule: () => true }), { inExcel: true, by: "old_rule" });
  // money: either copy of the Excel wins, so nothing is subtracted twice
  assert.deepEqual(excelStateOf({ booksBooked: false, oldRule: () => true }, { forMoney: true }), { inExcel: true, by: "old_rule" });
  assert.deepEqual(excelStateOf({ booksBooked: false, oldRule: () => false }, { forMoney: true }), { inExcel: false, by: "books" });
});

test("one payment booked by two Excel rows (30,000 + 20,000): a later unbooked 30,000 payment cannot borrow one of those rows", async () => {
  // the Excel debt 100,000 already holds the 50,000; the new 30,000 is not in the Excel yet -> live debt 70,000
  const c = await shop("parts", 100000);
  const booked = await oldPayment(c, 50000, { daysAgo: 4 });
  await excelPayment(c, 30000, 4);
  await excelPayment(c, 20000, 4);
  await sync();
  assert.equal((await copyOf(booked)).books_state, "matched");
  const fresh = await oldPayment(c, 30000, { daysAgo: 3, status: "pending" });
  await sync();
  assert.equal((await copyOf(fresh)).books_state, "open");
  assert.equal(await liveBalance(pool, c.id), 70000);
  assert.equal((await evaluateCredit(pool, c.id, 0)).debt, 70000);
  const received = await apiRequest(`/api/customers/${c.id}/payments-received`, { cookie: cookies.admin });
  assert.deepEqual(received.data.rows.filter((r) => r.source === "app").map((r) => r.amount_amd), [30000]);
});

test("settleWithCashflow: rows a booked payment uses are reserved once, other payments use their own line", () => {
  const day = (d) => new Date(d).getTime();
  const lines = [{ amount: 30000, ts: day("2026-11-20"), used: false }, { amount: 20000, ts: day("2026-11-20"), used: false }, { amount: 50000, ts: day("2026-11-21"), used: false }];
  const links = [{ key: "a", amount: 30000, day: "2026-11-20" }, { key: "b", amount: 20000, day: "2026-11-20" }];
  const shared = [{ key: "c", amount: 50000, day: "2026-11-21" }];
  const got = settleWithCashflow(
    [
      { id: 1, amount: 50000, ts: day("2026-11-20"), booksBooked: true, links },
      { id: 2, amount: 30000, ts: day("2026-11-21"), booksBooked: true, links: shared },
      { id: 3, amount: 20000, ts: day("2026-11-21"), booksBooked: true, links: shared },
      { id: 4, amount: 30000, ts: day("2026-11-22"), booksBooked: false, links: null },
    ],
    lines
  );
  assert.deepEqual([...got].sort(), [1, 2, 3]);
  assert.ok(lines.every((l) => l.used));
});

test("refreshBooksTrack: overlapping runs wait for each other, so a payment is booked once", async () => {
  const { refreshBooksTrack } = await import("../../src/money/payments2/books.js");
  const c = await shop("lock", 0);
  const id = await oldPayment(c, 37000);
  await excelPayment(c, 37000);
  await Promise.all([refreshBooksTrack(), refreshBooksTrack(), refreshBooksTrack()]);
  const copy = await copyOf(id);
  assert.equal(copy.books_state, "matched");
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM payment_book_links WHERE payment_id = $1", [copy.id]);
  assert.equal(rows[0].n, 1);
});

test("bridge: rejected, then approved again in the old module -> the copy is live again and booked afresh", async () => {
  const c = await shop("unvoid", 0);
  const id = await oldPayment(c, 33000, { status: "pending" });
  await runBridge();
  await pool.query("UPDATE payments SET status = 'rejected', rejection_reason = 'wrong shop' WHERE id = $1", [id]);
  await runBridge();
  assert.ok((await copyOf(id)).voided_at);
  await pool.query("UPDATE payments SET status = 'approved', rejection_reason = NULL WHERE id = $1", [id]);
  await excelPayment(c, 33000);
  const stats = await runBridge();
  assert.equal(stats.unvoided, 1);
  let copy = await copyOf(id);
  assert.equal(copy.voided_at, null);
  assert.equal(copy.void_reason, null);
  await runBooks();
  copy = await copyOf(id);
  assert.equal(copy.books_state, "matched");
  const history = await apiRequest(`/api/payments2/${copy.id}`, { cookie: cookies.admin });
  assert.deepEqual(history.data.events.map((e) => e.kind), ["copied_from_old", "voided", "unvoided", "booked_auto"]);
});

test("bridge: a copy voided by a person stays voided when the old payment is live", async () => {
  const c = await shop("byhand", 0);
  const id = await oldPayment(c, 34000, { holder: director });
  await runBridge();
  const copy = await copyOf(id);
  assert.equal((await apiRequest(`/api/payments2/${copy.id}/void`, { method: "POST", cookie: cookies.admin, body: { reason: "duplicate" } })).status, 200);
  assert.equal((await runBridge()).unvoided, 0);
  assert.ok((await copyOf(id)).voided_at);
});

test("void: a bridged copy is refused for the rep even while he holds the cash; admin may", async () => {
  const c = await shop("gate", 0);
  const id = await oldPayment(c, 35000, { status: "pending" });
  await runBridge();
  const copy = await copyOf(id);
  assert.equal(copy.cash_state, "collected");
  const r = await apiRequest(`/api/payments2/${copy.id}/void`, { method: "POST", cookie: cookies.rep, body: { reason: "typed twice" } });
  assert.equal(r.status, 403);
  assert.equal((await copyOf(id)).voided_at, null);
});
