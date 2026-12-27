// Old hand-overs nobody confirmed (owner, 2026-12-27; money/oldHandoffs.js): admin closes together those the Excel holds completely.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { moneyBoard } from "../../src/money/payments2/board.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

let rep, director, accountant, admin, ceo, customer;
const cookies = {};
const ERP = `OLD-${Date.now()}`;
test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  director = await createUser("sales_director");
  accountant = await createUser("accountant");
  admin = await createUser("admin");
  ceo = await createUser("ceo");
  for (const [k, u] of Object.entries({ rep, director, accountant, admin, ceo })) cookies[k] = await loginAs(u.email);
  customer = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id });
});
test.after(async () => {
  const { rows } = await pool.query("SELECT id FROM payments WHERE sales_manager_id = $1", [rep.id]);
  const ids = rows.map((r) => r.id);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = $1", [ERP]);
  await pool.query("DELETE FROM customer_payments WHERE legacy_payment_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM payment_status_history WHERE payment_id = ANY($1::int[])", [ids]);
  await pool.query("UPDATE payments SET pending_handoff_id = NULL WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM cash_handoffs WHERE from_user_id = ANY($1::int[])", [[rep.id, director.id, admin.id]]);
  await pool.query("DELETE FROM payments WHERE id = ANY($1::int[])", [ids]);
  await cleanupAll();
  await stopTestServer();
});

const AGO = 40;
const pay = async (amount, daysAgo = AGO) =>
  (await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, erp_customer_id_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, 'Shop', $2, $3, now() - $4::int * interval '1 day', $5, 'Rep', 'pending', $5, $5) RETURNING id`,
    [customer.id, ERP, amount, daysAgo, rep.id]
  )).rows[0].id;
const line = (amount, daysAgo = AGO) => pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, (now() AT TIME ZONE 'Asia/Yerevan')::date - $2::int, $3)", [ERP, daysAgo, amount]);
const hand = async (to, ids, daysAgo = AGO) => {
  const r = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.rep, body: { to_user_id: to.id, payment_ids: ids } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  await pool.query("UPDATE cash_handoffs SET submitted_at = now() - $2::int * interval '1 day' WHERE id = $1", [r.data.id, daysAgo]);
  return r.data.id;
};
const old = async (who = "admin") => (await apiRequest("/api/cash-handoffs/old", { cookie: cookies[who] }));
const close = (who, ids, reason = "checked with the accountant") => apiRequest("/api/cash-handoffs/old/close", { method: "POST", cookie: cookies[who], body: { handoff_ids: ids, reason } });

test("the list says what the Excel holds; only complete ones close, together, with a note, quietly", async () => {
  // two equal payments and ONE Excel line: that hand-over is not complete
  const [a, b, c, d, e] = [await pay(100001), await pay(20001), await pay(50001), await pay(50001), await pay(7001)];
  for (const x of [100001, 20001, 50001, 7001]) await line(x);
  const full = await hand(director, [a, b]);
  const partly = await hand(director, [c, d]);
  const toOffice = await hand(accountant, [e]);
  const fresh = await hand(director, [await pay(3001, 1)], 1);

  assert.equal((await old("ceo")).status, 403);
  assert.equal((await close("ceo", [full])).status, 403);
  const list = (await old()).data.handoffs;
  const row = (id) => list.find((h) => h.id === id);
  assert.deepEqual([row(full).ready, row(full).n, row(full).amd], [true, 2, 120002]);
  assert.deepEqual([row(partly).ready, row(partly).missing_n, row(partly).missing_amd], [false, 1, 50001]);
  assert.equal(row(toOffice).ready, true);
  assert.equal(row(fresh), undefined, "not old");

  assert.equal((await close("admin", [full], "")).data.code, "reason_required");
  assert.equal((await close("admin", [full, partly])).data.code, "not_all_in_excel");
  assert.equal((await close("admin", [full, fresh])).data.code, "changed");
  const status = async (id) => (await pool.query("SELECT status, confirmed_by, closed_old, confirm_note FROM cash_handoffs WHERE id = $1", [id])).rows[0];
  assert.equal((await status(full)).status, "pending", "all or none");

  const done = await close("admin", [full, toOffice]);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.deepEqual(await status(full), { status: "confirmed", confirmed_by: admin.id, closed_old: true, confirm_note: "checked with the accountant" });
  const { rows: paid } = await pool.query("SELECT status, current_holder_id AS holder, pending_handoff_id AS inside, approved_from_erp AS excel FROM payments WHERE id = ANY($1::int[])", [[a, b, e]]);
  for (const p of paid) assert.deepEqual(p, { status: "approved", holder: accountant.id, inside: null, excel: true });
  const { rows: onward } = await pool.query("SELECT amount_amd::float8 AS amd, status, closed_old FROM cash_handoffs WHERE from_user_id = $1 AND to_user_id = $2", [director.id, accountant.id]);
  assert.deepEqual(onward, [{ amd: 120002, status: "confirmed", closed_old: true }]);
  // quiet: no sheet for the Telegram group, nothing counted or received today
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM cash_sheets WHERE rep_id = $1", [rep.id])).rows[0].n, 0);
  const board = await moneyBoard(pool, yerevanToday());
  assert.ok(!board.counted.items.some((i) => i.amd === 120002));
  const today = (await apiRequest("/api/payments?received=today&status=approved", { cookie: cookies.admin })).data.rows.map((r) => r.id);
  for (const id of [a, b, e]) assert.ok(!today.includes(id));
  assert.equal((await status(partly)).status, "pending");
  assert.equal((await close("admin", [full])).data.code, "changed", "a second tap");
});

test("a closed one can be undone like any confirmation, and is then an ordinary waiting hand-over", async () => {
  const p = await pay(9001);
  await line(9001);
  const h = await hand(accountant, [p]);
  assert.equal((await close("admin", [h])).status, 200);
  const undone = await apiRequest(`/api/cash-handoffs/${h}/undo-confirm`, { method: "POST", cookie: cookies.admin, body: { reason: "the cash never came" } });
  assert.deepEqual([undone.status, undone.data.status, undone.data.closed_old, undone.data.confirm_note], [200, "pending", false, null]);
});

test("undone = as before the closing: a September payment is the rep's cash again, also when it is returned from the hand-over", async () => {
  const [p, q] = [await pay(9101, 100), await pay(9202, 100)];
  await line(9101, 100);
  await line(9202, 100);
  const h = await hand(director, [p, q], 99);
  assert.equal((await close("admin", [h])).status, 200);
  const { rows: [closed] } = await pool.query("SELECT approved_at < now() - interval '90 days' AS then, approved_from_erp AS excel FROM payments WHERE id = $1", [p]);
  assert.deepEqual(closed, { then: true, excel: true }, "months-old money is not approved today");
  const post = (id, what, body) => apiRequest(`/api/cash-handoffs/${id}/${what}`, { method: "POST", cookie: cookies.admin, body });
  const { rows: [onward] } = await pool.query("SELECT handoff_id AS id FROM cash_handoff_items WHERE payment_id = $1 AND handoff_id <> $2", [p, h]);
  assert.equal((await post(onward.id, "undo-confirm", { reason: "the cash never came" })).status, 200);
  assert.equal((await post(onward.id, "reject", { reason: "never came" })).status, 200);
  assert.equal((await post(h, `payments/${q}/correct`, { action: "not_handed", reason: "still with the rep" })).status, 200);
  assert.equal((await post(h, "undo-confirm", { reason: "the cash never came" })).status, 200);
  assert.equal((await post(h, "reject", { reason: "start over" })).status, 200);
  const { rows } = await pool.query("SELECT status, current_holder_id AS holder, approved_from_erp AS excel, approved_at FROM payments WHERE id = ANY($1::int[])", [[p, q]]);
  for (const r of rows) assert.deepEqual(r, { status: "pending", holder: rep.id, excel: false, approved_at: null });
  await hand(accountant, [p, q], 1); // he can hand it over again
});

test("booked partly with the Excel and partly with the accountant's own row: not in the Excel; the admin's own cash is not his to close", async () => {
  const p = await pay(100007);
  const h = await hand(director, [p]);
  const { rows: [cp] } = await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, sales_manager_id, cash_state, holder_id, source, legacy_payment_id, created_by, books_state)
     VALUES ($1, 'Shop', 100007, now(), current_date - $4::int, 'cash', $2, $2, 'collected', $2, 'bridge', $3, $2, 'matched') RETURNING id`,
    [customer.id, rep.id, p, AGO]
  );
  const link = (amount, row) => pool.query("INSERT INTO payment_book_links (payment_id, entry_key, entry_date, entry_amount_amd, excel_row, amount_amd, how) VALUES ($1, $2, current_date, $3, $4, $3, 'auto')", [cp.id, `k${amount}`, amount, row]);
  await link(60007, 5);
  await link(40000, null);
  const row = async (id) => (await old()).data.handoffs.find((x) => x.id === id);
  assert.equal((await row(h)).ready, false);
  await pool.query("UPDATE payment_book_links SET excel_row = 6 WHERE payment_id = $1", [cp.id]);
  assert.equal((await row(h)).ready, true, "two Excel rows together hold all of it");

  const own = await pay(8009);
  await line(8009);
  await pool.query("UPDATE payments SET current_holder_id = $2 WHERE id = $1", [own, admin.id]);
  const mine = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.admin, body: { to_user_id: accountant.id, payment_ids: [own] } });
  assert.equal(mine.status, 201, JSON.stringify(mine.data));
  await pool.query("UPDATE cash_handoffs SET submitted_at = now() - interval '40 days' WHERE id = $1", [mine.data.id]);
  assert.deepEqual([(await row(mine.data.id)).ready, (await row(mine.data.id)).own], [false, true]);
  assert.equal((await close("admin", [mine.data.id])).data.code, "own_cash");
});

test("an Excel row the books track already used for two smaller payments does not prove a third one", async () => {
  const p = await pay(50009, 100);
  await line(50009, 99);
  const h = await hand(director, [p]);
  const ready = async () => (await old()).data.handoffs.find((x) => x.id === h).ready;
  assert.equal(await ready(), true, "the row is free: it is this payment");
  for (const part of [30009, 20000]) {
    const q = await pay(part, 99);
    const { rows: [cp] } = await pool.query(
      `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, sales_manager_id, cash_state, holder_id, source, legacy_payment_id, created_by, books_state)
       VALUES ($1, 'Shop', $4, now(), current_date - 99, 'cash', $2, $2, 'collected', $2, 'bridge', $3, $2, 'matched') RETURNING id`,
      [customer.id, rep.id, q, part]
    );
    await pool.query(
      `INSERT INTO payment_book_links (payment_id, entry_key, entry_date, entry_amount_amd, excel_row, amount_amd, how)
       SELECT $1, $2 || '|' || d || '|50009|0|1', d, 50009, 7, $3, 'auto' FROM (SELECT (now() AT TIME ZONE 'Asia/Yerevan')::date - 99 AS d) x`,
      [cp.id, ERP, part]
    );
  }
  assert.equal(await ready(), false);
});
