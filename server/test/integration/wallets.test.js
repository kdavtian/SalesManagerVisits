// The cards of the Payments screen: who holds the cash now (owner, 2026-12-27; money/wallets.js). A card's number, its list and its group agree.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const users = {};
const cookies = {};
let customer;
test.before(async () => {
  await startTestServer();
  for (const role of ["sales_manager", "delivery_manager", "sales_director", "ceo", "accountant", "admin"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
  customer = await createCustomer({ created_by: users.admin.id, assigned_manager_id: users.sales_manager.id });
});
test.after(async () => {
  const { rows } = await pool.query("SELECT id FROM payments WHERE customer_id = $1", [customer.id]);
  const ids = rows.map((r) => r.id);
  await pool.query("DELETE FROM customer_payments WHERE legacy_payment_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM payment_status_history WHERE payment_id = ANY($1::int[])", [ids]);
  await pool.query("UPDATE payments SET pending_handoff_id = NULL WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM cash_handoffs WHERE id IN (SELECT handoff_id FROM cash_handoff_items WHERE payment_id = ANY($1::int[])) OR from_user_id = ANY($2::int[])", [ids, Object.values(users).map((u) => u.id)]);
  await pool.query("DELETE FROM payments WHERE id = ANY($1::int[])", [ids]);
  await cleanupAll();
  await stopTestServer();
});
const pay = async (amount, holder = users.sales_manager) =>
  (await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, sales_channel, status, created_by, current_holder_id)
     VALUES ($1, 'Shop', $2, now(), $3, 'Rep', 'SM Test', 'pending', $3, $4) RETURNING id`,
    [customer.id, amount, users.sales_manager.id, holder.id]
  )).rows[0].id;
const get = async (who, url) => (await apiRequest(url, { cookie: cookies[who] })).data;
const send = async (from, to, ids) => (await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies[from], body: { to_user_id: users[to].id, payment_ids: ids } })).data.id;
const confirm = async (who, id) => assert.equal((await apiRequest(`/api/cash-handoffs/${id}/confirm`, { method: "POST", cookie: cookies[who], body: {} })).status, 200);
const listOf = async (who, holder, more = "") => get(who, `/api/payments?sort=holder&rejected=0&customer_id=${customer.id}&holder=${holder}${more}`);

test("held, on its way and at the office: the cards, their lists and their groups say the same", async () => {
  const before = (await get("admin", "/api/payments/wallets")).office.amd;
  const [mine, moving, counted, toCeo, office, driver, refused] = [await pay(1000), await pay(2000), await pay(4000), await pay(8000), await pay(16000), await pay(32000, users.delivery_manager), await pay(64000)];
  await confirm("sales_director", await send("sales_manager", "sales_director", [counted]));
  await confirm("accountant", await send("sales_manager", "accountant", [office]));
  await send("sales_manager", "sales_director", [moving]);
  await send("sales_manager", "ceo", [toCeo]);
  await pool.query("UPDATE payments SET status = 'rejected' WHERE id = $1", [refused]);

  const w = await get("admin", "/api/payments/wallets");
  const card = (role) => w.people.find((p) => p.id === users[role].id);
  assert.deepEqual([card("sales_manager").amd, card("sales_manager").incoming], [1000, []], "what he handed over is in nobody's amount");
  assert.equal(card("delivery_manager").amd, 32000, "a driver holds cash like everybody");
  assert.deepEqual([card("sales_director").amd, card("sales_director").incoming], [4000, [{ name: users.sales_manager.name, amd: 2000, n: 1 }]]);
  assert.equal(card("ceo"), undefined, "the CEO is the office");
  assert.equal(w.office.amd - before, 16000);
  assert.ok(w.office.incoming.some((x) => x.name === users.sales_manager.name && x.amd === 8000));

  const ids = (r) => r.rows.map((x) => x.id).sort((a, b) => a - b);
  assert.deepEqual(ids(await listOf("admin", users.sales_manager.id)), [mine]);
  assert.deepEqual(ids(await listOf("admin", users.sales_director.id)), [moving, counted]);
  assert.deepEqual(ids(await listOf("admin", users.delivery_manager.id)), [driver]);
  assert.deepEqual(ids(await listOf("admin", "office")), [toCeo, office]);
  const groups = (await listOf("admin", users.sales_director.id)).totals.map((g) => [g.place, g.to, g.amd]).sort();
  assert.deepEqual(groups, [["on_the_way", users.sales_director.name, 2000], ["with_rep", null, 4000]]);
  const all = await get("admin", `/api/payments?sort=holder&rejected=0&customer_id=${customer.id}`);
  assert.equal(all.rows.length, 6, "the refused one is not among them");
  assert.deepEqual(all.rows.slice(-1).map((r) => r.id), [office], "the office last");
  assert.equal((await apiRequest("/api/payments?holder=x", { cookie: cookies.admin })).status, 400);
});

test("last month's money at the office is not this month's; a period of its own shows it", async () => {
  const p = await pay(500000);
  await confirm("accountant", await send("sales_manager", "accountant", [p]));
  await pool.query("UPDATE payments SET payment_date = now() - interval '40 days', approved_at = now() - interval '40 days' WHERE id = $1", [p]);
  await pool.query("UPDATE cash_handoffs SET confirmed_at = now() - interval '40 days' WHERE id IN (SELECT handoff_id FROM cash_handoff_items WHERE payment_id = $1)", [p]);
  assert.ok(!(await listOf("admin", "office")).rows.some((r) => r.id === p));
  const from = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
  assert.ok((await listOf("admin", "office", `&from=${from}`)).rows.some((r) => r.id === p));
});

test("a rep sees his own card only, with what waits; nobody else's money", async () => {
  const w = await get("sales_manager", "/api/payments/wallets");
  assert.equal(w.office, null);
  assert.deepEqual(w.people.map((p) => p.id), [users.sales_manager.id]);
  assert.deepEqual([w.people[0].amd, w.people[0].name], [1000, users.sales_manager.name]);
  assert.deepEqual(w.people[0].outgoing.map((x) => x.amd).sort((a, b) => a - b), [2000, 8000]);
  assert.deepEqual((await listOf("sales_manager", users.delivery_manager.id)).rows.filter((r) => r.sales_manager_id !== users.sales_manager.id), []);
});

test("an older app's list is unchanged: by direction, its totals too", async () => {
  const r = await get("admin", `/api/payments?customer_id=${customer.id}`);
  assert.deepEqual(r.totals.map((x) => x.sales_channel), ["SM Test"]);
});

test("a card is the person's own: not what his director sent on; a driver sees what he holds; two people of one name are two groups; a wrong id is refused", async () => {
  const p = await pay(70001);
  await confirm("sales_director", await send("sales_manager", "sales_director", [p]));
  await send("sales_director", "accountant", [p]);
  const rep = (await get("sales_manager", "/api/payments/wallets")).people[0];
  assert.ok(!rep.outgoing.some((x) => x.amd >= 70001), "his director's hand-over is not his");

  const driver = (await get("delivery_manager", "/api/payments/wallets")).people[0];
  assert.equal(driver.amd, 32000);
  const his = await get("delivery_manager", "/api/payments?sort=date");
  assert.deepEqual(his.rows.map((r) => Number(r.amount_amd)), [32000]);
  assert.equal((await apiRequest(`/api/payments/${his.rows[0].id}`, { cookie: cookies.delivery_manager })).status, 200);

  const twin = await createUser("sales_manager");
  await pool.query("UPDATE users SET name = $2 WHERE id = $1", [twin.id, users.sales_manager.name]);
  await pay(123, twin);
  const all = await get("admin", `/api/payments?sort=holder&rejected=0&customer_id=${customer.id}`);
  assert.equal(all.totals.filter((g) => g.name === users.sales_manager.name && g.place === "with_rep").length, 2);
  assert.equal((await apiRequest("/api/payments?holder=99999999999", { cookie: cookies.admin })).status, 400);
});

test("the office's month is the month it received the money; a search or \"not in the Excel\" is not cut to it", async () => {
  const p = await pay(81234);
  await confirm("accountant", await send("sales_manager", "accountant", [p]));
  await pool.query("UPDATE payments SET payment_date = now() - interval '40 days' WHERE id = $1", [p]);
  assert.ok((await listOf("admin", "office")).rows.some((r) => r.id === p), "paid last month, received now");
  await pool.query("UPDATE payments SET approved_at = now() - interval '40 days' WHERE id = $1", [p]);
  assert.ok((await listOf("admin", "office")).rows.some((r) => r.id === p), "the Excel approved it last month, the office got the cash now");
  await pool.query("UPDATE cash_handoffs SET confirmed_at = now() - interval '40 days' WHERE id IN (SELECT handoff_id FROM cash_handoff_items WHERE payment_id = $1)", [p]);
  assert.ok(!(await listOf("admin", "office")).rows.some((r) => r.id === p));
  assert.ok((await listOf("admin", "office", "&q=Shop")).rows.some((r) => r.id === p));
});

test("a card's desk: what waits, what came back, the history page by page; a rep opens only his own", async () => {
  const rep = await createUser("sales_manager");
  const repCookie = await loginAs(rep.email);
  const mine = async (amount) => {
    const id = await pay(amount, rep);
    await pool.query("UPDATE payments SET sales_manager_id = $2, created_by = $2 WHERE id = $1", [id, rep.id]);
    return id;
  };
  const hand = async (to, ids) => (await apiRequest("/api/cash-handoffs", { method: "POST", cookie: repCookie, body: { to_user_id: users[to].id, payment_ids: ids } })).data.id;
  const desk = (who, holder, more = "") => apiRequest(`/api/payments/wallets/${holder}${more}`, { cookie: who === "rep" ? repCookie : cookies[who] });
  const done = [];
  for (let i = 0; i < 12; i++) {
    const h = await hand("sales_director", [await mine(100 + i)]);
    await confirm("sales_director", h);
    done.push(h);
  }
  const waits = await hand("sales_director", [await mine(5000)]);
  const toOffice = await hand("ceo", [await mine(6000)]);
  const back = await hand("sales_director", [await mine(7000)]);
  await apiRequest(`/api/cash-handoffs/${back}/reject`, { method: "POST", cookie: cookies.sales_director, body: { reason: "count again" } });

  const d = (await desk("rep", rep.id)).data;
  assert.deepEqual(d.waiting.map((h) => h.id), [waits, toOffice]);
  assert.deepEqual(d.returned.map((r) => [r.id, r.amd, r.note, r.by_me]), [[back, 7000, "count again", false]]);
  assert.deepEqual([d.history.length, d.more], [10, true]);
  const older = (await desk("rep", rep.id, "?take=20")).data;
  assert.deepEqual([older.history.map((h) => h.id), older.more], [[...done].reverse(), false]);

  // the same places as the cards: his director's desk, the office's (also what was handed to the CEO)
  const at = async (holder) => (await desk("admin", holder)).data.waiting.map((h) => h.id);
  assert.ok((await at(users.sales_director.id)).includes(waits));
  assert.ok((await at("office")).includes(toOffice));
  assert.ok(!(await at(users.ceo.id)).includes(toOffice));

  // an old one the cards do not count (before the cut-over, in the Excel) is said apart; closed in the clean-up it stands at its own day
  await pool.query("UPDATE payments SET status = 'approved', approved_from_erp = true, payment_date = '2020-01-05' WHERE pending_handoff_id = $1", [waits]);
  await pool.query("UPDATE cash_handoffs SET submitted_at = '2020-01-06' WHERE id = $1", [waits]);
  assert.equal((await desk("rep", rep.id)).data.waiting.find((h) => h.id === waits).old, true);
  await pool.query("UPDATE cash_handoffs SET status = 'confirmed', confirmed_at = now(), closed_old = true WHERE id = $1", [waits]);
  await pool.query("UPDATE cash_handoffs SET closed_old = true, submitted_at = confirmed_at WHERE id = $1", [done[0]]); // the leg the clean-up made itself
  const cleaned = (await desk("rep", rep.id, "?take=20")).data.history;
  assert.deepEqual([cleaned.at(-1).id, cleaned.at(-1).old, String(cleaned.at(-1).at).slice(0, 4)], [waits, true, "2020"]);
  assert.ok(!cleaned.some((h) => h.id === done[0]));

  assert.equal((await desk("rep", users.sales_director.id)).status, 403);
  assert.equal((await desk("rep", "office")).status, 403);
  assert.equal((await desk("admin", "x")).status, 400);
});

test("the request knows who is signed in by name: a task's notification says who gave it", async () => {
  const r = await apiRequest("/api/tasks", { method: "POST", cookie: cookies.admin, body: { title: "Call the shop", assignee_id: users.sales_manager.id, due_date: new Date(Date.now() + 86400000).toISOString().slice(0, 10) } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  let told = [];
  for (let i = 0; i < 30 && !told.length; i++) {
    ({ rows: told } = await pool.query("SELECT body FROM notifications WHERE user_id = $1 AND type = 'task_assigned'", [users.sales_manager.id]));
    if (!told.length) await new Promise((x) => setTimeout(x, 50));
  }
  await pool.query("DELETE FROM tasks WHERE id = $1", [r.data.id]);
  assert.ok(told[0].body.startsWith(users.admin.name), told[0].body);
});
