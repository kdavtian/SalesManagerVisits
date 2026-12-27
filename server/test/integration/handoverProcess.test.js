// The simple hand-over process (owner, 2026-12-27): send -> approve or RETURN -> change, send again or delete; the office = accountant or CEO.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const users = {};
const cookies = {};
let customer;
test.before(async () => {
  await startTestServer();
  for (const role of ["sales_manager", "sales_director", "ceo", "accountant", "admin"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
  users.other = await createUser("sales_manager");
  cookies.other = await loginAs(users.other.email);
  customer = await createCustomer({ created_by: users.admin.id, assigned_manager_id: users.sales_manager.id });
});
test.after(async () => {
  const mine = [users.sales_manager.id, users.sales_director.id];
  const { rows } = await pool.query("SELECT id FROM payments WHERE sales_manager_id = $1", [users.sales_manager.id]);
  const ids = rows.map((r) => r.id);
  await pool.query("DELETE FROM customer_payments WHERE legacy_payment_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM cash_handoff_corrections WHERE payment_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM payment_status_history WHERE payment_id = ANY($1::int[])", [ids]);
  await pool.query("UPDATE payments SET pending_handoff_id = NULL WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM cash_handoffs WHERE from_user_id = ANY($1::int[])", [mine]);
  await pool.query("DELETE FROM payments WHERE id = ANY($1::int[])", [ids]);
  await cleanupAll();
  await stopTestServer();
});

const pay = async (amount) =>
  (await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, 'Shop', $2, now(), $3, 'Rep', 'pending', $3, $3) RETURNING id`,
    [customer.id, amount, users.sales_manager.id]
  )).rows[0].id;
const call = (who, method, url, body) => apiRequest(`/api/cash-handoffs${url}`, { method, cookie: cookies[who], ...(body ? { body } : {}) });
const send = async (who, to, payment_ids, extra = {}) => {
  const r = await call(who, "POST", "", { to_user_id: users[to].id, payment_ids, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.id;
};
const at = async (id) => (await pool.query("SELECT status, current_holder_id AS holder, pending_handoff_id AS inside FROM payments WHERE id = $1", [id])).rows[0];
const kinds = (h) => h.events.map((e) => e.kind);

test("returned with a note; the rep changes payments, receiver and note and sends it again; approved", async () => {
  const [a, b, c] = [await pay(1000), await pay(2000), await pay(4000)];
  const h = await send("sales_manager", "sales_director", [a, b]);
  assert.equal((await call("sales_director", "POST", `/${h}/reject`, {})).data.code, "reason_required");
  assert.equal((await call("sales_director", "POST", `/${h}/reject`, { reason: "2,000 is not here" })).status, 200);
  assert.deepEqual(await at(b), { status: "pending", holder: users.sales_manager.id, inside: null });
  const mine = (await apiRequest("/api/cash/overview", { cookie: cookies.sales_manager })).data.me.returned.find((r) => r.id === h);
  assert.deepEqual([mine.note, mine.by_me], ["2,000 is not here", false]);
  assert.equal((await call("sales_manager", "GET", `/${h}`)).data.can_change, true);
  assert.equal((await call("sales_director", "GET", `/${h}`)).data.can_change, false);

  assert.equal((await call("other", "PUT", `/${h}`, { to_user_id: users.ceo.id, payment_ids: [a] })).status, 403);
  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.other.id, payment_ids: [a] })).status, 400, "not a receiver");
  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.ceo.id, payment_ids: [] })).status, 400);
  const again = await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.ceo.id, payment_ids: [a, c], note: "corrected" });
  assert.deepEqual([again.status, again.data.status, again.data.amount_amd, again.data.to_user_id, again.data.rejection_reason], [200, "pending", 5000, users.ceo.id, null]);
  assert.deepEqual([(await at(a)).inside, (await at(b)).inside, (await at(c)).inside], [h, null, h]);
  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.ceo.id, payment_ids: [a] })).data.code, "not_returned", "it waits again");

  // the CEO is the office: approved = received, nothing left to hand on
  const ok = await call("ceo", "POST", `/${h}/confirm`, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(kinds(ok.data), ["sent", "returned", "sent_again", "approved"]);
  assert.deepEqual(await at(a), { status: "approved", holder: users.ceo.id, inside: null });
  assert.equal((await call("ceo", "GET", "/available")).data.payments.filter((p) => p.id === a).length, 0);
  const place = (await apiRequest(`/api/payments/${a}`, { cookie: cookies.admin })).data.cash_place;
  assert.equal(place.place, "office");
});

test("taken back while it waits; deleted only when returned; an approved one is neither", async () => {
  const p = await pay(3000);
  const h = await send("sales_manager", "sales_director", [p]);
  assert.equal((await call("sales_manager", "DELETE", `/${h}`, {})).data.code, "not_returned");
  assert.equal((await call("other", "POST", `/${h}/take-back`, {})).status, 403);
  assert.equal((await call("sales_manager", "POST", `/${h}/take-back`, {})).status, 200);
  assert.equal((await call("sales_director", "POST", `/${h}/confirm`, {})).status, 409, "the receiver was too late");
  assert.equal((await call("sales_manager", "DELETE", `/${h}`, {})).status, 200);
  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.ceo.id, payment_ids: [p] })).status, 404);
  assert.ok(!(await call("sales_manager", "GET", "")).data.rows.some((r) => r.id === h), "gone from the lists");
  assert.deepEqual(kinds((await call("admin", "GET", `/${h}`)).data), ["sent", "taken_back", "deleted"], "kept in the history");
  assert.deepEqual(await at(p), { status: "pending", holder: users.sales_manager.id, inside: null });

  const h2 = await send("sales_manager", "sales_director", [p]);
  assert.equal((await call("sales_director", "POST", `/${h2}/confirm`, {})).status, 200);
  assert.equal((await call("sales_manager", "POST", `/${h2}/take-back`, {})).data.code, "resolved");
  assert.equal((await call("sales_manager", "DELETE", `/${h2}`, {})).status, 409);
});

test("no approving with a difference: the count must be the sum, for the button and for the receiver who records it himself", async () => {
  const p = await pay(6000);
  const h = await send("sales_manager", "sales_director", [p]);
  assert.equal((await call("sales_director", "POST", `/${h}/confirm`, { counted_amd: 5000, note: "short" })).data.code, "count_differs");
  assert.equal((await at(p)).inside, h);
  assert.equal((await call("sales_director", "POST", `/${h}/confirm`, { counted_amd: 6000 })).status, 200, "an older app sends the full count");
  const q = await pay(7000);
  const body = { to_user_id: users.accountant.id, on_behalf_of_user_id: users.sales_manager.id, payment_ids: [q] };
  assert.equal((await call("accountant", "POST", "", { ...body, counted_amd: 6900 })).data.code, "count_differs");
  assert.deepEqual(await at(q), { status: "pending", holder: users.sales_manager.id, inside: null });
  const done = await call("accountant", "POST", "", { ...body, counted_amd: 7000 });
  assert.deepEqual([done.data.status, kinds(done.data)], ["confirmed", ["sent", "approved"]]);
});

test("a payment of a returned hand-over may go into another one; sending the first again takes only what is still his", async () => {
  const [a, b] = [await pay(1100), await pay(2200)];
  const h = await send("sales_manager", "sales_director", [a, b]);
  await call("sales_director", "POST", `/${h}/reject`, { reason: "split it" });
  await send("sales_manager", "accountant", [b]);
  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.sales_director.id, payment_ids: [a, b] })).status, 409);
  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.sales_director.id, payment_ids: [a] })).status, 200);
});

test("a returned hand-over sent again keeps its number but is the later one: the earlier confirmation is not undone under it", async () => {
  const [a, b] = [await pay(1300), await pay(2600)];
  const first = await send("sales_manager", "sales_director", [a]);
  await call("sales_director", "POST", `/${first}/confirm`, {});
  const onward = await send("sales_director", "accountant", [a]); // number 2
  await call("accountant", "POST", `/${onward}/reject`, { reason: "together with the next one" });
  const second = await send("sales_manager", "sales_director", [b]); // number 3
  await call("sales_director", "POST", `/${second}/confirm`, {});
  assert.equal((await call("sales_director", "PUT", `/${onward}`, { to_user_id: users.accountant.id, payment_ids: [a, b] })).status, 200);
  const undo = await call("admin", "POST", `/${second}/undo-confirm`, { reason: "mistake" });
  assert.deepEqual([undo.status, undo.data.code, undo.data.handoff_id], [409, "handed_on", onward]);
});

test("\"not handed over\" gives the cash back to the sender of THAT hand-over, also when an older number was sent again later", async () => {
  const [a, b] = [await pay(1400), await pay(2800)];
  await call("sales_director", "POST", `/${await send("sales_manager", "sales_director", [a])}/confirm`, {});
  const onward = await send("sales_director", "accountant", [a]);
  await call("accountant", "POST", `/${onward}/reject`, { reason: "wait for the rest" });
  const second = await send("sales_manager", "sales_director", [b]);
  await call("sales_director", "POST", `/${second}/confirm`, {});
  assert.equal((await call("sales_director", "PUT", `/${onward}`, { to_user_id: users.accountant.id, payment_ids: [a, b] })).status, 200);
  assert.equal((await call("admin", "POST", `/${second}/payments/${b}/correct`, { action: "not_handed", reason: "he still has it" })).status, 200);
  assert.deepEqual(await at(b), { status: "pending", holder: users.sales_manager.id, inside: null });
});

test("changed while it was open on the receiver's screen: he does not approve what he did not see", async () => {
  const [a, b] = [await pay(5100), await pay(5100)];
  const h = await send("sales_manager", "sales_director", [a]);
  const seen = (await call("sales_director", "GET", `/${h}`)).data;
  await call("sales_manager", "POST", `/${h}/take-back`, {});
  await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.sales_director.id, payment_ids: [b] });
  assert.equal((await call("sales_director", "POST", `/${h}/confirm`, { counted_amd: 5100, seen_at: seen.submitted_at })).data.code, "changed");
  const now = (await call("sales_director", "GET", `/${h}`)).data;
  assert.equal((await call("sales_director", "POST", `/${h}/confirm`, { counted_amd: 5100, seen_at: now.submitted_at })).status, 200);
});

test("a receiver who left is refused; admin changes a director's one; the receiver who recorded it approves in the same step; who did it is named", async () => {
  const [a, b] = [await pay(3300), await pay(4400)];
  const left = await createUser("sales_director");
  const h = await send("sales_manager", "sales_director", [a]);
  await call("sales_manager", "POST", `/${h}/take-back`, {});
  let told = [];
  for (let i = 0; i < 30 && !told.length; i++) {
    ({ rows: told } = await pool.query("SELECT body FROM notifications WHERE user_id = $1 AND title = 'Կանխիկի հանձնումը հետ է վերցվել' ORDER BY id DESC LIMIT 1", [users.sales_director.id]));
    if (!told.length) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(told[0].body.startsWith(users.sales_manager.name), told[0].body);
  await pool.query("UPDATE users SET status = 'offboarded' WHERE id = $1", [left.id]);
  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: left.id, payment_ids: [a] })).status, 400);
  // the 20:00 task of the receiver is done when the hand-over leaves him
  const own = await send("sales_manager", "sales_director", [a]);
  await call("sales_director", "POST", `/${own}/confirm`, {});
  const dir = await send("sales_director", "accountant", [a]);
  await pool.query("INSERT INTO tasks (title, assignee_id, creator_id, due_date, status, auto_kind) VALUES ('Confirm', $1, $2, current_date, 'open', 'cash_handoff_unconfirmed')", [users.accountant.id, users.admin.id]);
  await pool.query("UPDATE cash_handoffs SET status = 'confirmed', confirmed_at = now() WHERE to_user_id = $1 AND status = 'pending' AND id <> $2", [users.accountant.id, dir]);
  await call("accountant", "POST", `/${dir}/reject`, { reason: "again" });
  assert.equal((await pool.query("SELECT status FROM tasks WHERE assignee_id = $1 AND auto_kind = 'cash_handoff_unconfirmed'", [users.accountant.id])).rows[0].status, "done");
  assert.equal((await call("admin", "PUT", `/${dir}`, { to_user_id: users.ceo.id, payment_ids: [a] })).status, 200);

  const rec = await send("sales_director", "sales_director", [b], { on_behalf_of_user_id: users.sales_manager.id });
  await call("sales_director", "POST", `/${rec}/reject`, { reason: "count again" });
  const body = { to_user_id: users.sales_director.id, payment_ids: [b] };
  assert.equal((await call("sales_director", "PUT", `/${rec}`, { ...body, counted_amd: 4000 })).data.code, "count_differs");
  assert.equal((await at(b)).inside, null, "nothing saved");
  assert.equal((await call("sales_director", "PUT", `/${rec}`, { ...body, counted_amd: 4400 })).data.status, "confirmed");
});

test("a director who reports to the CEO: the accountant is still the first receiver", async () => {
  const { rows: [boss] } = await pool.query("INSERT INTO staff_members (name, position, user_id) VALUES ('Boss', 'CEO', $1) RETURNING id", [users.ceo.id]);
  const { rows: [me] } = await pool.query("INSERT INTO staff_members (name, position, user_id, reports_to) VALUES ('Dir', 'Director', $1, $2) RETURNING id", [users.sales_director.id, boss.id]);
  try {
    assert.equal((await call("sales_director", "GET", "/available")).data.recipients[0].role, "accountant");
    const next = (await apiRequest("/api/cash/overview", { cookie: cookies.sales_director })).data.me.next;
    assert.equal((await pool.query("SELECT role FROM users WHERE id = $1", [next.id])).rows[0].role, "accountant");
  } finally {
    await pool.query("DELETE FROM staff_members WHERE id = ANY($1)", [[me.id, boss.id]]);
  }
});

test("the rep corrects the amount while he still has the cash: with a note, everywhere, and management hears it", async () => {
  const p = await pay(100000);
  const { rows: [copy] } = await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, sales_manager_id, cash_state, holder_id, source, legacy_payment_id, created_by)
     VALUES ($1, 'Shop', 100000, now(), current_date, 'cash', $2, $2, 'collected', $2, 'bridge', $3, $2) RETURNING id`,
    [customer.id, users.sales_manager.id, p]
  );
  const fix = (who, amount, reason = "he gave 90,000") => apiRequest(`/api/payments/${p}/amount`, { method: "POST", cookie: cookies[who], body: { amount, reason } });
  const may = async (who) => (await apiRequest(`/api/payments/${p}`, { cookie: cookies[who] })).data.can_correct_amount;
  assert.deepEqual([await may("sales_manager"), await may("admin"), await may("sales_director"), await may("accountant")], [true, true, false, false]);
  assert.equal((await fix("sales_manager", 90000, "")).data.code, "reason_required");
  assert.equal((await fix("sales_manager", 0)).status, 400);
  assert.equal((await fix("sales_manager", 90000.5)).status, 400);
  assert.equal((await fix("other", 90000)).status, 403);
  assert.equal((await fix("sales_director", 90000)).status, 403);

  // returned because of it: corrected there and then, the hand-over shows the new sum
  const h = await send("sales_manager", "sales_director", [p]);
  assert.equal((await fix("sales_manager", 90000)).data.code, "in_handover");
  await call("sales_director", "POST", `/${h}/reject`, { reason: "90,000 here" });
  const ok = await fix("sales_manager", 90000);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(Number((await pool.query("SELECT amount_amd FROM customer_payments WHERE id = $1", [copy.id])).rows[0].amount_amd), 90000);
  const back = (await call("sales_manager", "GET", `/${h}`)).data;
  assert.deepEqual([Number(back.amount_amd), back.total_amd, back.status], [90000, 90000, "rejected"]);
  let told = [];
  for (let i = 0; i < 30 && !told.length; i++) {
    ({ rows: told } = await pool.query("SELECT title, body FROM notifications WHERE user_id = $1 AND title LIKE 'Վճարման գումարը ուղղվեց%'", [users.admin.id]));
    if (!told.length) await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(told[0].title, /100,000.*90,000/);
  assert.match(told[0].body, /he gave 90,000/);

  assert.equal((await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.sales_director.id, payment_ids: [p] })).data.amount_amd, 90000);
  assert.equal((await call("sales_director", "POST", `/${h}/confirm`, { counted_amd: 90000 })).status, 200);
  // counted by the director: not the rep's any more, and admin corrects it in the hand-over, where the totals follow
  assert.equal((await fix("sales_manager", 80000)).status, 403);
  assert.equal((await fix("admin", 80000)).data.code, "in_confirmed");
});

test("in the Excel already: admin only; without any hand-over the correction is written down too", async () => {
  const p = await pay(70000);
  await pool.query("UPDATE payments SET status = 'approved', approved_from_erp = true WHERE id = $1", [p]);
  const fix = (who) => apiRequest(`/api/payments/${p}/amount`, { method: "POST", cookie: cookies[who], body: { amount: 60000, reason: "typing mistake" } });
  assert.equal((await fix("sales_manager")).data.code, "in_excel");
  const { rows: [st] } = await pool.query("SELECT excel_stopped_at FROM app_settings WHERE id = 1");
  const r = await fix("admin");
  if (st?.excel_stopped_at) return assert.equal(r.data.code, "in_stopped_excel");
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const { rows } = await pool.query("SELECT handoff_id, old_amd::float8 AS old, new_amd::float8 AS new FROM cash_handoff_corrections WHERE payment_id = $1", [p]);
  assert.deepEqual(rows, [{ handoff_id: null, old: 70000, new: 60000 }]);
});

test("corrected at the very moment its hand-over is returned: the returned hand-over has the new sum too", async () => {
  const p = await pay(50000);
  const h = await send("sales_manager", "sales_director", [p]);
  const other = await pool.connect();
  let answer;
  try {
    await other.query("BEGIN"); // the return, not saved yet
    await other.query("SELECT 1 FROM cash_handoffs WHERE id = $1 FOR UPDATE", [h]);
    await other.query("UPDATE cash_handoffs SET status = 'rejected', rejected_at = now() WHERE id = $1", [h]);
    await other.query("UPDATE payments SET pending_handoff_id = NULL WHERE id = $1", [p]);
    answer = apiRequest(`/api/payments/${p}/amount`, { method: "POST", cookie: cookies.sales_manager, body: { amount: 40000, reason: "he gave 40,000" } });
    await new Promise((r) => setTimeout(r, 400));
    await other.query("COMMIT");
  } finally {
    other.release();
  }
  assert.equal((await answer).status, 200);
  assert.equal(Number((await pool.query("SELECT amount_amd FROM cash_handoffs WHERE id = $1", [h])).rows[0].amount_amd), 40000);
});

test("a sum somebody else recorded for the rep is not his to correct; nobody approves an amount he did not see; no \"previous\" sheet that never was", async () => {
  const p = await pay(500000);
  const fix = (who, id, amount) => apiRequest(`/api/payments/${id}/amount`, { method: "POST", cookie: cookies[who], body: { amount, reason: "counted again" } });
  await pool.query("UPDATE payments SET created_by = $2 WHERE id = $1", [p, users.sales_director.id]);
  assert.equal((await fix("sales_manager", p, 300000)).data.code, "recorded_by_other");
  await pool.query("UPDATE payments SET created_by = sales_manager_id WHERE id = $1", [p]);
  assert.equal((await fix("sales_manager", p, 300000)).status, 200);
  const seen = await apiRequest(`/api/payments/${p}/approve`, { method: "POST", cookie: cookies.ceo, body: { amount: 500000 } });
  assert.deepEqual([seen.status, seen.data.code], [409, "changed"]);
  const many = await apiRequest("/api/payments/approve-many", { method: "POST", cookie: cookies.ceo, body: { ids: [p], amounts: { [p]: 500000 } } });
  assert.deepEqual([many.data.approved, many.data.failed.length], [[], 1]);

  const h = await send("sales_manager", "sales_director", [p]);
  await call("sales_director", "POST", `/${h}/reject`, { reason: "250,000 here" });
  assert.equal((await fix("sales_manager", p, 250000)).status, 200);
  await call("sales_manager", "PUT", `/${h}`, { to_user_id: users.sales_director.id, payment_ids: [p] });
  assert.equal((await call("sales_director", "POST", `/${h}/confirm`, {})).status, 200);
  const { cashSheetText, loadCashSheet } = await import("../../src/money/cashSheets.js");
  const { rows: [sheet] } = await pool.query("SELECT id FROM cash_sheets WHERE handoff_id = $1", [h]);
  assert.ok(sheet && !(await loadCashSheet(sheet.id)).sheet.corrected && cashSheetText);

  const q = await pay(9000);
  assert.equal((await apiRequest(`/api/payments/${q}/approve`, { method: "POST", cookie: cookies.ceo, body: { amount: 9000 } })).status, 200);
  const old = await pay(9100);
  assert.equal((await apiRequest(`/api/payments/${old}/approve`, { method: "POST", cookie: cookies.ceo })).status, 200, "an older app sends no amount");
});

test("the visit the money was collected at and a check call not made yet follow the corrected amount", async () => {
  const { rows: [visit] } = await pool.query("INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, amount_collected_amd) VALUES ($1, $2, 40, 44, 0, true, 500000) RETURNING id", [customer.id, users.sales_manager.id]);
  const p = await pay(500000);
  await pool.query("UPDATE payments SET client_ref = $2 WHERE id = $1", [p, `checkin-${visit.id}`]);
  const check = async (status, week) => (await pool.query("INSERT INTO fraud_spot_checks (week_start, payment_id, amount_amd, payment_date, status) VALUES ($3, $1, 500000, current_date, $2) RETURNING id", [p, status, week])).rows[0].id;
  const [todo, made] = [await check("todo", "2020-01-06"), await check("confirmed", "2020-01-13")];
  try {
    assert.equal((await apiRequest(`/api/payments/${p}/amount`, { method: "POST", cookie: cookies.sales_manager, body: { amount: 50000, reason: "a zero too many" } })).status, 200);
    const amount = async (table, column, id) => Number((await pool.query(`SELECT ${column} AS a FROM ${table} WHERE id = $1`, [id])).rows[0].a);
    assert.equal(await amount("checkins", "amount_collected_amd", visit.id), 50000);
    assert.equal(await amount("fraud_spot_checks", "amount_amd", todo), 50000);
    assert.equal(await amount("fraud_spot_checks", "amount_amd", made), 500000, "a call already made keeps what was asked");
  } finally {
    await pool.query("DELETE FROM fraud_spot_checks WHERE id = ANY($1)", [[todo, made]]);
    await pool.query("DELETE FROM checkins WHERE id = $1", [visit.id]);
  }
});
