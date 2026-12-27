// Correcting a cash hand-over after a mistake (owner, 2026-12-27; money/handoffCorrections.js): admin only, always with a note.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { correctPayment, returnPayments } from "../../src/money/handoffCorrections.js";
import { autoApprovePaymentsFromErp } from "../../src/erp/erpAutoMatch.js";
import { cashSheetText, loadCashSheet, closeSheetsFoundInExcel } from "../../src/money/cashSheets.js";

let rep, director, accountant, admin, ceo, customer;
const cookies = {};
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
  const { rows: hs } = await pool.query("SELECT id FROM cash_handoffs WHERE from_user_id = ANY($1::int[])", [[rep.id, director.id]]);
  await pool.query("DELETE FROM customer_payments WHERE legacy_payment_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM payment_status_history WHERE payment_id = ANY($1::int[])", [ids]);
  await pool.query("UPDATE payments SET pending_handoff_id = NULL WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM group_posts WHERE kind = 'cash_sheet_void'");
  await pool.query("DELETE FROM cash_handoffs WHERE id = ANY($1::int[])", [hs.map((h) => h.id)]);
  await pool.query("DELETE FROM payments WHERE id = ANY($1::int[])", [ids]);
  await cleanupAll();
  await stopTestServer();
});

const pay = async (amount) =>
  (await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, 'Shop', $2, now(), $3, 'Rep', 'pending', $3, $3) RETURNING id`,
    [customer.id, amount, rep.id]
  )).rows[0].id;
const post = (who, url, body = {}) => apiRequest(`/api/cash-handoffs${url}`, { method: "POST", cookie: cookies[who], body });
const hand = async (who, to, ids) => {
  const r = await post(who, "", { to_user_id: to.id, payment_ids: ids });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.id;
};
const confirm = async (who, id, body) => assert.equal((await post(who, `/${id}/confirm`, body)).status, 200);
const fix = (who, h, p, body) => post(who, `/${h}/payments/${p}/correct`, body);
const payment = async (id) => (await pool.query("SELECT status, amount_amd::float8 AS amd, current_holder_id AS holder, pending_handoff_id AS inside, approved_by FROM payments WHERE id = $1", [id])).rows[0];
const handoff = async (id) => (await pool.query("SELECT status, amount_amd::float8 AS amd, counted_amd::float8 AS counted FROM cash_handoffs WHERE id = $1", [id])).rows[0];
const shortfall = async (id) => (await pool.query("SELECT status, amount_amd::float8 AS amd FROM cash_shortfalls WHERE handoff_id = $1", [id])).rows[0];

test("only an admin, only with a note, only a payment of that hand-over", async () => {
  const p = await pay(1000);
  const h = await hand("rep", director, [p]);
  for (const who of ["rep", "director", "accountant", "ceo"]) assert.equal((await fix(who, h, p, { action: "not_collected", reason: "mistake" })).status, 403, who);
  assert.equal((await fix("admin", h, p, { action: "not_collected" })).data.code, "reason_required");
  assert.equal((await fix("admin", h, p, { action: "delete", reason: "mistake" })).status, 400);
  assert.equal((await fix("admin", h, await pay(5), { action: "not_collected", reason: "mistake" })).status, 404);
  for (const amount of [0, -5, 10.5, 1000, undefined]) assert.equal((await fix("admin", h, p, { action: "amount", amount, reason: "mistake" })).status, 400, String(amount));
  assert.equal((await post("ceo", `/${h}/undo-confirm`, { reason: "mistake" })).status, 403);
  assert.equal((await post("admin", `/${h}/undo-confirm`, { reason: "mistake" })).status, 409, "not confirmed yet");
  assert.deepEqual(await payment(p), { status: "pending", amd: 1000, holder: rep.id, inside: h, approved_by: null });
});

test("a part collected: the amount is corrected in every hand-over of the chain, the money stays where it is", async () => {
  const [p, q] = [await pay(100000), await pay(20000)];
  const h1 = await hand("rep", director, [p, q]);
  await confirm("director", h1);
  const h2 = await hand("director", accountant, [p, q]);
  await confirm("accountant", h2);
  const { rows: [sheet] } = await pool.query("UPDATE cash_sheets SET posted_at = now() WHERE handoff_id = $1 RETURNING id", [h1]);
  const r = await fix("admin", h1, p, { action: "amount", amount: 60000, reason: "only a part was paid" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.corrections.map((k) => [k.action, k.old_amd, k.new_amd, k.reason]), [["amount", 100000, 60000, "only a part was paid"]]);
  for (const h of [h1, h2]) assert.deepEqual(await handoff(h), { status: "confirmed", amd: 80000, counted: 80000 });
  assert.deepEqual(await payment(p), { status: "approved", amd: 60000, holder: accountant.id, inside: null, approved_by: accountant.id });
  assert.equal(await shortfall(h1), undefined);
  // the group gets the sheet again, marked as corrected
  const { rows: [again] } = await pool.query("SELECT posted_at, total_amd::float8 AS amd FROM cash_sheets WHERE id = $1", [sheet.id]);
  assert.deepEqual([again.posted_at, again.amd], [null, 80000]);
  assert.match(cashSheetText(await loadCashSheet(sheet.id)), /Ուղղված է.*only a part was paid/);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM payment_status_history WHERE payment_id = $1 AND reason LIKE 'Amount corrected: 100000 -> 60000.%'", [p])).rows[0].n, 1);
});

test("not collected: the payment is refused and leaves the hand-over; a shortfall it caused goes with it", async () => {
  const [p, q] = [await pay(40000), await pay(10000)];
  const h = await hand("rep", director, [p, q]);
  await confirm("director", h, { counted_amd: 10000, note: "40,000 missing" });
  assert.deepEqual(await shortfall(h), { status: "open", amd: 40000 });
  assert.equal((await fix("admin", h, p, { action: "not_collected", reason: "the shop did not pay" })).status, 200);
  assert.equal((await payment(p)).status, "rejected");
  assert.deepEqual(await handoff(h), { status: "confirmed", amd: 10000, counted: 10000 });
  assert.equal((await shortfall(h)).status, "written_off");
  assert.equal((await fix("admin", h, p, { action: "not_collected", reason: "again" })).status, 404, "it is not in it any more");
  // the last one out: nothing is left, the hand-over is refused
  assert.equal((await fix("admin", h, q, { action: "not_collected", reason: "neither" })).status, 200);
  assert.equal((await handoff(h)).status, "rejected");
});

test("a counted difference stays: the shortfall is what is still missing of the corrected total", async () => {
  const p = await pay(50000);
  const h = await hand("rep", director, [p]);
  await confirm("director", h, { counted_amd: 30000, note: "short" });
  assert.equal((await fix("admin", h, p, { action: "amount", amount: 45000, reason: "typing mistake" })).status, 200);
  assert.deepEqual(await handoff(h), { status: "confirmed", amd: 45000, counted: 30000 });
  assert.deepEqual(await shortfall(h), { status: "open", amd: 15000 });
});

test("not handed over: back with the sender of THAT hand-over, the ones before it stand; from the first one: back with the rep", async () => {
  const [p, q] = [await pay(7000), await pay(8000)];
  const h1 = await hand("rep", director, [p, q]);
  await confirm("director", h1);
  const h2 = await hand("director", accountant, [p, q]);
  await confirm("accountant", h2);
  assert.equal((await fix("admin", h2, p, { action: "not_handed", reason: "the director forgot these notes" })).status, 200);
  assert.deepEqual(await payment(p), { status: "pending", amd: 7000, holder: director.id, inside: null, approved_by: null });
  assert.deepEqual([(await handoff(h1)).amd, (await handoff(h2)).amd], [15000, 8000]);
  assert.equal((await fix("admin", h1, p, { action: "not_handed", reason: "still with the rep" })).status, 200);
  assert.deepEqual(await payment(p), { status: "pending", amd: 7000, holder: rep.id, inside: null, approved_by: null });
  for (const h of [h1, h2]) assert.deepEqual(await handoff(h), { status: "confirmed", amd: 8000, counted: 8000 });
  await hand("rep", director, [p]);
});

test("a confirmation undone: the later hand-over first; then it waits again and can be confirmed again", async () => {
  const p = await pay(9000);
  const h1 = await hand("rep", director, [p]);
  await confirm("director", h1, { counted_amd: 8000, note: "short" });
  const h2 = await hand("director", accountant, [p]);
  await confirm("accountant", h2);
  const early = await post("admin", `/${h1}/undo-confirm`, { reason: "mistake" });
  assert.deepEqual([early.status, early.data.code, early.data.handoff_id], [409, "handed_on", h2]);
  assert.equal((await post("admin", `/${h2}/undo-confirm`, { reason: "not received" })).status, 200);
  assert.deepEqual(await payment(p), { status: "pending", amd: 9000, holder: director.id, inside: h2, approved_by: null });
  assert.equal((await post("accountant", `/${h2}/reject`, { reason: "never came" })).status, 200);
  assert.equal((await post("admin", `/${h1}/undo-confirm`, { reason: "never counted" })).status, 200);
  assert.deepEqual(await payment(p), { status: "pending", amd: 9000, holder: rep.id, inside: h1, approved_by: null });
  assert.equal(await shortfall(h1), undefined);
  await confirm("director", h1);
  assert.equal((await payment(p)).holder, director.id);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM cash_sheets WHERE handoff_id = $1", [h1])).rows[0].n, 1);
});

test("a payment the Excel holds: it stays marked so with the new amount (never taken off the debt twice), its old row stays taken", async () => {
  const p = await pay(33000);
  await pool.query("UPDATE payments SET status = 'approved', approved_at = now(), approved_from_erp = true, erp_match_key = 'k' WHERE id = $1", [p]);
  const h = await hand("rep", director, [p]);
  assert.equal((await apiRequest(`/api/cash-handoffs/${h}`, { cookie: cookies.admin })).data.payments[0].in_excel, true);
  assert.equal((await fix("admin", h, p, { action: "amount", amount: 30000, reason: "typing mistake" })).status, 200);
  const { rows: [now] } = await pool.query("SELECT status, approved_from_erp, erp_match_key, pending_handoff_id FROM payments WHERE id = $1", [p]);
  assert.deepEqual(now, { status: "approved", approved_from_erp: true, erp_match_key: "k", pending_handoff_id: h });
});

test("missing cash is never lost: two corrections in a row keep the real count; a shortfall somebody paid in is not reopened silently", async () => {
  const p = await pay(50000);
  const h = await hand("rep", director, [p]);
  await confirm("director", h, { counted_amd: 30000, note: "short" });
  assert.equal((await fix("admin", h, p, { action: "amount", amount: 30000, reason: "by mistake" })).status, 200);
  assert.equal((await shortfall(h)).status, "written_off");
  assert.equal((await fix("admin", h, p, { action: "amount", amount: 45000, reason: "the real one" })).status, 200);
  assert.deepEqual(await handoff(h), { status: "confirmed", amd: 45000, counted: 30000 });
  assert.deepEqual(await shortfall(h), { status: "open", amd: 15000 });
  await pool.query("UPDATE cash_shortfalls SET status = 'paid', close_note = 'brought it' WHERE handoff_id = $1", [h]);
  const more = await fix("admin", h, p, { action: "amount", amount: 60000, reason: "even more" });
  assert.deepEqual([more.status, more.data.code], [409, "shortfall_closed"]);
  assert.equal((await handoff(h)).amd, 45000, "nothing half done");
});

test("the group is told: a posted sheet that no longer stands is called back; a corrected one is to be recorded again", async () => {
  const p = await pay(12000);
  const h = await hand("rep", director, [p]);
  await confirm("director", h);
  const { rows: [sheet] } = await pool.query("UPDATE cash_sheets SET posted_at = now(), recorded_at = now() WHERE handoff_id = $1 RETURNING id", [h]);
  assert.equal((await fix("admin", h, p, { action: "amount", amount: 11000, reason: "typing mistake" })).status, 200);
  assert.equal((await pool.query("SELECT recorded_at FROM cash_sheets WHERE id = $1", [sheet.id])).rows[0].recorded_at, null);
  // corrected and undone before the bot sent it again: the group still has the first one
  assert.equal((await post("admin", `/${h}/undo-confirm`, { reason: "never counted" })).status, 200);
  const { rows } = await pool.query("SELECT text FROM group_posts WHERE kind = 'cash_sheet_void' AND ref_id IS NULL AND text LIKE $1", [`%№${sheet.id} %`]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, /ՉԵՂԱՐԿՎԵԼ Է.*11,000/);
});

test("the Excel stopped and already holds the payment: it is not changed in the app alone; a payment with its own Cashflow row is, and the row follows", async () => {
  const p = await pay(100000);
  await pool.query("UPDATE customers SET erp_customer_id = COALESCE(erp_customer_id, 'HC-1') WHERE id = $1", [customer.id]);
  await pool.query("UPDATE payments SET erp_customer_id_snapshot = 'HC-1' WHERE id = $1", [p]);
  const { rows: [before] } = await pool.query("SELECT excel_stopped_at AS at, excel_last_order_day AS day FROM app_settings WHERE id = 1");
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ('HC-1', (now() AT TIME ZONE 'Asia/Yerevan')::date, 100000)");
  await pool.query("UPDATE app_settings SET excel_stopped_at = now(), excel_last_order_day = current_date WHERE id = 1");
  try {
    const h = await hand("rep", accountant, [p]);
    await confirm("accountant", h);
    for (const body of [{ action: "amount", amount: 60000 }, { action: "not_collected" }]) {
      assert.equal((await fix("admin", h, p, { ...body, reason: "only a part" })).data.code, "in_stopped_excel");
    }
    // money made after the stop lives in the app's own Cashflow
    await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '1 day' WHERE id = 1");
    const q = await pay(70001);
    await pool.query("UPDATE payments SET erp_customer_id_snapshot = 'HC-1' WHERE id = $1", [q]);
    const h2 = await hand("rep", accountant, [q]);
    await confirm("accountant", h2);
    const row = async () => (await pool.query("SELECT e.id, e.amount_amd::float8 AS amd FROM payment_cash_links l JOIN cash_entries e ON e.id = l.cash_entry_id WHERE l.payment_id = $1", [q])).rows.map((r) => r.amd);
    assert.deepEqual(await row(), [70001]);
    // as the books track leaves it: found in that own row, which is not the Excel
    assert.equal((await apiRequest(`/api/cash-handoffs/${h2}`, { cookie: cookies.admin })).data.payments[0].in_excel, false);
    for (const amount of [60000, 65000]) {
      assert.equal((await fix("admin", h2, q, { action: "amount", amount, reason: "only a part" })).status, 200);
      assert.deepEqual(await row(), [amount]);
    }
    assert.equal((await post("admin", `/${h2}/undo-confirm`, { reason: "not received" })).status, 200);
    assert.deepEqual(await row(), []);
    await confirm("accountant", h2);
    assert.deepEqual(await row(), [65000]);
    await pool.query("DELETE FROM cash_entries WHERE id IN (SELECT cash_entry_id FROM payment_cash_links WHERE payment_id = $1)", [q]);
  } finally {
    await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2 WHERE id = 1", [before.at, before.day]);
    await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = 'HC-1'");
  }
});

test("a hand-over the Excel Balance closed: after a correction its new pair may find it again", async () => {
  const p = await pay(123000);
  const h = await hand("rep", accountant, [p]);
  await confirm("accountant", h);
  await pool.query("INSERT INTO excel_balance_links (pair_key, mode, entry_date, amount_amd, from_account, to_account, rep_id, outcome, handoff_id) VALUES ('hc-test', 'live', current_date, 123000, 'a', 'b', $1, 'confirmed_existing', $2)", [rep.id, h]);
  assert.equal((await fix("admin", h, p, { action: "amount", amount: 67000, reason: "typing mistake" })).status, 200);
  const { rows: [l] } = await pool.query("DELETE FROM excel_balance_links WHERE pair_key = 'hc-test' RETURNING outcome, handoff_id");
  assert.deepEqual(l, { outcome: "confirmed_existing", handoff_id: null });
});

test("the Excel still has the old amount: the sheet stays open and the row approves nobody else; corrected there, the payment takes the new row and the sheet closes", async () => {
  const line = (amount) => pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ('HC-2', (now() AT TIME ZONE 'Asia/Yerevan')::date, $1)", [amount]);
  const inExcel = async (amount) => {
    const id = await pay(amount);
    await pool.query("UPDATE payments SET erp_customer_id_snapshot = 'HC-2' WHERE id = $1", [id]);
    return id;
  };
  const sync = async () => {
    const c = await pool.connect();
    try {
      await autoApprovePaymentsFromErp(c);
    } finally {
      c.release();
    }
    await closeSheetsFoundInExcel();
  };
  const recorded = async (h) => Boolean((await pool.query("SELECT recorded_at FROM cash_sheets WHERE handoff_id = $1", [h])).rows[0].recorded_at);
  try {
    await line(30000);
    const p = await inExcel(30000);
    await sync();
    const other = await inExcel(30000);
    const h = await hand("rep", director, [p]);
    await confirm("director", h);
    await sync();
    assert.equal(await recorded(h), true);
    assert.equal((await fix("admin", h, p, { action: "amount", amount: 20000, reason: "typing mistake" })).status, 200);
    await sync();
    assert.equal(await recorded(h), false, "the Excel has the old amount");
    assert.equal((await payment(other)).status, "pending", "not approved from the corrected payment's row");
    await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = 'HC-2'");
    await line(20000);
    await sync();
    assert.match((await pool.query("SELECT erp_match_key AS k FROM payments WHERE id = $1", [p])).rows[0].k, /\|20000$/);
    assert.equal(await recorded(h), true);
  } finally {
    await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = 'HC-2'");
  }
});

test("a row the books track gave to another payment does not put this one in the Excel; 'already in Excel' survives an undone confirmation", async () => {
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ('HC-3', (now() AT TIME ZONE 'Asia/Yerevan')::date, 50000)");
  try {
    const p = await pay(50000);
    await pool.query("UPDATE payments SET erp_customer_id_snapshot = 'HC-3' WHERE id = $1", [p]);
    const h = await hand("rep", accountant, [p]);
    const has = async () => (await apiRequest(`/api/cash-handoffs/${h}`, { cookie: cookies.admin, headers: { "cache-control": "no-cache" } })).data.payments[0].in_excel;
    assert.equal(await has(), true, "no books answer yet: the one-line rule");
    // the books track looked (its Excel rows reach this day) and left it open: the row is another payment's
    const { rows: [cat] } = await pool.query("SELECT id FROM cash_categories LIMIT 1");
    const { rows: [acc] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ('HC-3 box', 'cash') RETURNING id");
    const { rows: [e] } = await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, origin) VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, 1, 'AMD', 1, $1, $2, 'excel') RETURNING id", [cat.id, acc.id]);
    await pool.query(
      `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, sales_manager_id, cash_state, holder_id, source, legacy_payment_id, created_by)
       VALUES ($1, 'Shop', 50000, now(), (now() AT TIME ZONE 'Asia/Yerevan')::date, 'cash', $2, $2, 'collected', $2, 'bridge', $3, $2)`,
      [customer.id, rep.id, p]
    );
    assert.equal(await has(), false);
    await pool.query("DELETE FROM cash_entries WHERE id = $1", [e.id]);
    await pool.query("DELETE FROM cash_accounts WHERE id = $1", [acc.id]);

    // still waiting for approval, but its money is in the Excel: corrected, it stays out of what the live debt takes off
    const q = await pay(50000);
    await pool.query("UPDATE payments SET erp_customer_id_snapshot = 'HC-3' WHERE id = $1", [q]);
    const hq = await hand("rep", director, [q]);
    assert.equal((await fix("admin", hq, q, { action: "amount", amount: 44000, reason: "typing mistake" })).status, 200);
    assert.deepEqual((await pool.query("SELECT status, approved_from_erp FROM payments WHERE id = $1", [q])).rows[0], { status: "pending", approved_from_erp: true });

    await confirm("accountant", h);
    await pool.query("INSERT INTO payment_cash_checks (payment_id, reason, decision, decided_at) VALUES ($1, 'before_stop', 'in_excel', now())", [p]);
    assert.equal((await post("admin", `/${h}/undo-confirm`, { reason: "not received" })).status, 200);
    assert.equal((await pool.query("SELECT decision FROM payment_cash_checks WHERE payment_id = $1", [p])).rows[0]?.decision, "in_excel");
  } finally {
    await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = 'HC-3'");
  }
});

test("admin confirms a hand-over he declared for somebody else only with a note, never one of his own cash; the CEO still not", async () => {
  const declared = async (who) => {
    const p = await pay(5000);
    const r = await post(who, "", { on_behalf_of_user_id: rep.id, to_user_id: accountant.id, payment_ids: [p] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return { h: r.data.id, p };
  };
  const mine = await declared("admin");
  const turn = async (who) => (await apiRequest("/api/cash/overview", { cookie: cookies[who] })).data.to_confirm.map((x) => x.id);
  assert.ok((await turn("admin")).includes(mine.h), "it stands in his \"Your turn\"");
  assert.equal((await post("admin", `/${mine.h}/confirm`)).data.code, "confirm_note_required");
  assert.equal((await payment(mine.p)).status, "pending");
  const done = await post("admin", `/${mine.h}/confirm`, { confirm_note: "Lilit counted it, checked with her" });
  assert.deepEqual([done.status, done.data.confirm_note, done.data.confirmed_by], [200, "Lilit counted it, checked with her", admin.id]);
  assert.deepEqual(await payment(mine.p), { status: "approved", amd: 5000, holder: accountant.id, inside: null, approved_by: admin.id });
  // undone: the note of the undone confirmation goes with it
  assert.equal((await post("admin", `/${mine.h}/undo-confirm`, { reason: "too early" })).data.confirm_note, null);

  const ceos = await declared("ceo");
  assert.ok(!(await turn("ceo")).includes(ceos.h));
  assert.equal((await post("ceo", `/${ceos.h}/confirm`, { confirm_note: "me too" })).status, 403);
  assert.equal((await post("ceo", `/${ceos.h}/reject`, { reason: "wrong one" })).status, 200, "refusing it stays possible");
  // somebody else's declaration: admin confirms it as before, no note
  const theirs = await declared("accountant");
  assert.equal((await post("admin", `/${theirs.h}/confirm`)).status, 200);
});

test("several payments returned at once: all or none, one note; the rep hands them over again in the right group", async () => {
  const [a, b, c] = [await pay(1000), await pay(2000), await pay(3000)];
  const h = await hand("rep", accountant, [a, b, c]);
  await confirm("accountant", h);
  const back = (who, body) => post(who, `/${h}/return-payments`, body);
  assert.equal((await back("ceo", { payment_ids: [a], reason: "wrong group" })).status, 403);
  assert.equal((await back("admin", { payment_ids: [a] })).data.code, "reason_required");
  assert.equal((await back("admin", { payment_ids: [], reason: "wrong group" })).status, 400);
  assert.equal((await back("admin", { payment_ids: [a, await pay(9)], reason: "wrong group" })).status, 404);
  assert.equal((await payment(a)).status, "approved", "one that is not in it: none goes back");
  const r = await back("admin", { payment_ids: [b, a, a], reason: "wrong group" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  for (const id of [a, b]) assert.deepEqual([(await payment(id)).status, (await payment(id)).holder, (await payment(id)).inside], ["pending", rep.id, null]);
  assert.deepEqual(await handoff(h), { status: "confirmed", amd: 3000, counted: 3000 });
  assert.equal(r.data.corrections.length, 2);
  const again = await hand("rep", accountant, [a, b]);
  assert.deepEqual(await handoff(again), { status: "pending", amd: 3000, counted: null });
});

test("a returned payment the Excel holds: nobody is told to correct the Excel (the customer paid what it says); a changed amount: they are", async () => {
  const held = async () => {
    const id = await pay(21000);
    await pool.query("UPDATE payments SET status = 'approved', approved_at = now(), approved_from_erp = true WHERE id = $1", [id]);
    return id;
  };
  const [a, b, c] = [await held(), await held(), await held()];
  const h = await hand("rep", director, [a, b, c]);
  const c1 = await pool.connect();
  try {
    await c1.query("BEGIN");
    const base = { handoffId: h, reason: "wrong group", userId: admin.id };
    assert.equal((await correctPayment(c1, { ...base, paymentId: a, action: "not_handed" })).inExcel, false);
    assert.equal((await returnPayments(c1, { ...base, paymentIds: [b] })).inExcel, false);
    assert.equal((await correctPayment(c1, { ...base, paymentId: c, action: "amount", amount: 20000 })).inExcel, true);
  } finally {
    await c1.query("ROLLBACK");
    c1.release();
  }
});

test("the receiver records the cash he takes and its count in one step: confirmed at once; a difference needs a note; somebody else's or an old app's still waits", async () => {
  const take = (who, to, body) => post(who, "", { on_behalf_of_user_id: rep.id, to_user_id: to.id, ...body });
  const [a, b, c, d] = [await pay(4000), await pay(5000), await pay(6000), await pay(7000)];
  const one = await take("director", director, { payment_ids: [a], counted_amd: 4000 });
  assert.deepEqual([one.status, one.data.status, one.data.confirmed_by, one.data.counted_amd], [201, "confirmed", director.id, 4000]);
  assert.deepEqual(await payment(a), { status: "pending", amd: 4000, holder: director.id, inside: null, approved_by: null });
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM cash_sheets WHERE handoff_id = $1", [one.data.id])).rows[0].n, 1);

  const short = await take("accountant", accountant, { payment_ids: [b], counted_amd: 4500 });
  assert.deepEqual([short.status, short.data.code], [400, "discrepancy_note_required"]);
  assert.deepEqual([(await payment(b)).inside, (await payment(b)).holder], [null, rep.id], "nothing saved");
  const noted = await take("accountant", accountant, { payment_ids: [b], counted_amd: 4500, discrepancy_note: "500 missing" });
  assert.equal(noted.data.status, "confirmed");
  assert.equal((await payment(b)).status, "approved");
  assert.deepEqual(await shortfall(noted.data.id), { status: "open", amd: 500 });

  assert.equal((await take("director", director, { payment_ids: [c] })).data.status, "pending", "no count sent (an older app): it waits");
  assert.equal((await take("admin", accountant, { payment_ids: [d], counted_amd: 7000 })).data.status, "pending", "not his own receipt: the count is not his to give");
  assert.equal((await take("director", director, { payment_ids: [await pay(1)], counted_amd: "x" })).status, 400);
});
