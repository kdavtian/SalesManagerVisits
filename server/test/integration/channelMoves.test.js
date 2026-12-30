// Plan step D1c4 "moves" (docs/data-simplification-plan.md Phase D, items (a) follow-up and (f); owner 2026-12-28 "Starts tomorrow"):
//   1. a move of customers (or a merge) out of a channel somebody holds today starts TOMORROW: planned, applied by the job "customer-moves"
//      just after midnight with the chosen day in the history; "today" and a reasoned earlier day stay possible; nobody holds it = at once.
//   2. open automatic tasks follow the customer's rep while owner by channel is on, and when the switch is turned.
// It switches app_settings.channel_owner_live and runs whole-database jobs: an isolated file (test/isolated-tests.txt). Made-up names only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, giveChannel } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { setOwnerLiveForTests, ownerLive } from "../../src/customers/owner.js";
import { channelPeriods } from "../../src/customers/channelHistory.js";
import fs from "node:fs";
import { planCustomerChange } from "../../src/team/channelMovePlans.js";
import { SHOWS_CHANNEL_MOVES_SINCE } from "../../src/customers/channelChangeRequest.js";
import { applyDueMoves, runCustomerMoves } from "../../src/team/channelMovesDue.js";
import { switchOwnerLive } from "../../src/team/autoTaskHandover.js";
import { cardChangeDay, customerMoveProblem } from "../../src/team/channelArrangeRules.js";
import { createGapTasks } from "../../src/reports/market/gaps.js";
import { createScheduler } from "../../src/jobs/scheduler.js";
import { JOBS } from "../../src/jobs/index.js";
import { plannedForUsers } from "../../src/field/plannedCustomers.js";

const stamp = `${Date.now()}${process.pid}`.slice(-8);
const P = "ITMV";
const today = yerevanToday();
const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const users = {};
const cookies = {};
const ch = {}; // key -> { id, code }
const call = (who, p, method = "GET", body) => apiRequest(p, { method, cookie: cookies[who], body });
const periods = async (id) => (await channelPeriods(pool, id)).map((r) => [r.channel_code, r.from_date, r.to_date]);
const row = async (id) => (await pool.query("SELECT * FROM customers WHERE id = $1", [id])).rows[0];
const plan = async (id) => (await pool.query("SELECT *, from_date::text AS day FROM channel_moves WHERE id = $1", [id])).rows[0];
const lineOf = async (planId, customerId) => (await pool.query("SELECT state FROM channel_move_customers WHERE move_id = $1 AND customer_id = $2", [planId, customerId])).rows[0]?.state;
// "the day has come": what was planned for tomorrow is planned for today (or, for a late job, for an earlier day)
const dayComes = (n = 0) => pool.query("UPDATE channel_moves SET from_date = $1::date WHERE state = 'pending'", [day(n)]);

async function channel(k, repKey) {
  const code = `${P} ${k}${stamp}`;
  if (repKey) {
    const { channelId } = await giveChannel(users[repKey].id, code);
    return (ch[k] = { id: channelId, code });
  }
  const { rows } = await pool.query("INSERT INTO sales_channels (code, name, active, display_order) VALUES ($1, $1, true, 9300) RETURNING id", [code]);
  return (ch[k] = { id: rows[0].id, code });
}
let n = 0;
async function customer(code, extra = {}, { old = true } = {}) {
  const c = await createCustomer({ name: `${P} c${++n} ${stamp}`, sales_channel: code, created_by: users.admin.id, assigned_manager_id: users.repA.id, ...extra });
  if (old) {
    await pool.query("UPDATE customers SET created_at = now() - interval '30 days' WHERE id = $1", [c.id]);
    await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '30 days' WHERE customer_id = $1", [c.id]);
  }
  return c;
}
const move = (from, to, body, who = "accountant") => call(who, `/api/channels/${from.id}/move-customers`, "POST", { to_id: to.id, ...body });
async function task(customerId, assignee, kind = "debt_collection", extra = {}) {
  const { rows } = await pool.query(
    "INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, auto_kind, status) VALUES ($1, $2, $3, $4, $5::date, $6, $7) RETURNING id",
    [extra.title ?? `${P} task`, users.director.id, users[assignee].id, customerId, today, kind, extra.status ?? "open"]
  );
  return rows[0].id;
}
const holder = async (id) => {
  const { rows } = await pool.query("SELECT assignee_id FROM tasks WHERE id = $1", [id]);
  return Object.keys(users).find((k) => users[k].id === rows[0].assignee_id);
};
const notices = async (k) => (await pool.query("SELECT title, body FROM notifications WHERE user_id = $1 AND type = 'task_assigned' ORDER BY id", [users[k].id])).rows;
const clearNotices = () => pool.query("DELETE FROM notifications WHERE user_id = ANY($1)", [Object.values(users).map((u) => u.id)]);

test.before(async () => {
  await startTestServer();
  users.admin = await createUser("admin", { name: `${P} admin ${stamp}` });
  users.accountant = await createUser("accountant", { name: `${P} acc ${stamp}` });
  users.director = await createUser("sales_director", { name: `${P} martin ${stamp}` });
  users.warehouse = await createUser("warehouse_manager", { name: `${P} wh ${stamp}` });
  for (const k of ["repA", "repB", "repC"]) users[k] = await createUser("sales_manager", { name: `${P} ${k} ${stamp}` });
  for (const k of Object.keys(users)) cookies[k] = await loginAs(users[k].email);
  await setOwnerLiveForTests(false);
});
test.after(async () => {
  await setOwnerLiveForTests(false);
  await pool.query("DELETE FROM tasks WHERE creator_id = ANY($1)", [Object.values(users).map((u) => u.id)]);
  await pool.query("DELETE FROM channel_moves WHERE from_code LIKE $1 OR to_code LIKE $1", [`${P}%${stamp}%`]);
  await pool.query("DELETE FROM customer_edit_requests WHERE requested_by = ANY($1)", [Object.values(users).map((u) => u.id)]);
  await pool.query("DELETE FROM sales_channel_changes WHERE old_code LIKE $1 OR new_code LIKE $1 OR created_by = ANY($2)", [`${P}%${stamp}%`, Object.values(users).map((u) => u.id)]);
  await cleanupAll();
  await pool.query("DELETE FROM sales_channels WHERE code LIKE $1", [`${P}%${stamp}%`]);
  await stopTestServer();
});

test("rules: which day a change starts", () => {
  const t = "2026-12-31";
  assert.equal(cardChangeDay(undefined, { today: t, day: "2027-01-01" }), "2027-01-01");
  assert.equal(cardChangeDay("today", { today: t, day: "2027-01-01" }), t);
  assert.equal(cardChangeDay("tomorrow", { today: t, day: t }), "2027-01-01");
  assert.equal(customerMoveProblem({ from: "2027-01-01", today: t, latest: "2027-01-01", role: "accountant" }), null);
  assert.equal(customerMoveProblem({ from: "2027-01-02", today: t, latest: "2027-01-01", role: "admin" }), "future_date");
});

test("move: a held channel's customers wait for tomorrow, then move with that day in the history; a second run changes nothing", async () => {
  const a = await channel("A1", "repA");
  const b = await channel("B1", "repB");
  const [x, y] = [await customer(a.code), await customer(a.code)];
  const out = await move(a, b, { customer_ids: [x.id, y.id], reason: "new area" });
  assert.equal(out.status, 200, JSON.stringify(out.data));
  assert.deepEqual([out.data.moved, out.data.planned.from_date, out.data.planned.customers], [0, day(1), 2]);
  assert.equal((await row(x.id)).sales_channel, a.code, "today the customer is still the old rep's");
  assert.deepEqual(await applyDueMoves(), { due: 0 }, "nothing is due before the day");
  assert.equal((await row(x.id)).sales_channel, a.code);
  // people see it: the screen, the move list, the customer's card
  const cards = (await call("admin", "/api/channels")).data;
  const seen = cards.moves.find((m) => m.id === out.data.planned.id);
  assert.deepEqual([seen.kind, seen.state, seen.customers, seen.from_code, seen.to_code, seen.from_date, seen.by_name], ["move", "pending", 2, a.code, b.code, day(1), users.accountant.name]);
  const list = (await call("admin", `/api/channels/${a.id}/customers`)).data.customers.find((c) => c.id === x.id);
  assert.deepEqual([list.moves_to, list.moves_from], [b.code, day(1)]);
  const card = (await call("admin", `/api/customers/${x.id}`)).data;
  assert.deepEqual([card.channel_move.to_code, card.channel_move.from_date, card.channel_change_starts], [b.code, day(1), "tomorrow"]);

  await dayComes();
  await Promise.all([applyDueMoves(), applyDueMoves()]); // two server copies at the same moment
  await applyDueMoves();
  for (const c of [x, y]) {
    assert.equal((await row(c.id)).sales_channel, b.code);
    assert.deepEqual(await periods(c.id), [[a.code, "2000-01-01", day(-1)], [b.code, today, null]]);
    const { rows: log } = await pool.query("SELECT reason, created_by FROM customer_channel_log WHERE customer_id = $1 AND new_channel = $2", [c.id, b.code]);
    assert.deepEqual(log, [{ reason: "new area", created_by: users.accountant.id }], "logged once, by the person who planned it");
  }
  const p = await plan(out.data.planned.id);
  assert.deepEqual([p.state, p.counts.customers], ["done", 2]);
  assert.equal((await call("admin", `/api/customers/${x.id}`)).data.channel_move, null);
  const { rows: chg } = await pool.query("SELECT kind, from_date::text AS d, counts FROM sales_channel_changes WHERE channel_id = $1 AND kind = 'move_customers'", [a.id]);
  assert.deepEqual([chg.length, chg[0].d, chg[0].counts.customers], [1, today, 2]);
});

test("the job did not run for two days: the history still says the chosen day", async () => {
  const [a, b] = [await channel("A2", "repA"), await channel("B2", "repB")];
  const x = await customer(a.code);
  await move(a, b, { all: true });
  await dayComes(-2);
  await applyDueMoves();
  assert.deepEqual(await periods(x.id), [[a.code, "2000-01-01", day(-3)], [b.code, day(-2), null]]);
});

test("today, an earlier day, a channel nobody holds: at once; later than tomorrow refused; the accountant still cannot go back", async () => {
  const [a, b, free] = [await channel("A3", "repA"), await channel("B3", "repB"), await channel("F3")];
  const [x, y, z] = [await customer(a.code), await customer(a.code), await customer(free.code)];
  assert.equal((await move(a, b, { customer_ids: [x.id], from: today })).data.moved, 1);
  assert.equal((await row(x.id)).sales_channel, b.code);
  assert.equal((await move(free, b, { customer_ids: [z.id] })).data.moved, 1, "nobody would have today: it moves now");
  assert.equal((await move(a, b, { customer_ids: [y.id], from: day(2) })).data.code, "future_date");
  assert.equal((await move(a, b, { customer_ids: [y.id], from: day(-2), reason: "x" })).data.code, "backdate_not_allowed");
  assert.equal((await move(a, b, { customer_ids: [y.id], from: day(-2) }, "director")).data.code, "reason_required");
  assert.equal((await move(a, b, { customer_ids: [y.id], from: day(-2), reason: "was theirs" }, "director")).data.moved, 1);
  // tomorrow can be asked for a channel nobody holds too
  const w = await customer(free.code);
  assert.equal((await move(free, b, { customer_ids: [w.id], from: day(1) })).data.planned.from_date, day(1));
});

test("cancel: a whole plan, one customer of it, only by who may; a cancelled or applied plan says so", async () => {
  const [a, b] = [await channel("A4", "repA"), await channel("B4", "repB")];
  const [x, y] = [await customer(a.code), await customer(a.code)];
  const id = (await move(a, b, { all: true })).data.planned.id;
  assert.equal((await call("repA", `/api/channels/moves/${id}`, "DELETE")).status, 403);
  assert.equal((await call("repA", `/api/customers/${x.id}/channel-move`, "DELETE")).status, 403);
  assert.equal((await call("accountant", `/api/customers/${x.id}/channel-move`, "DELETE")).status, 200);
  assert.equal((await call("accountant", `/api/customers/${x.id}/channel-move`, "DELETE")).data.code, "move_not_pending");
  await dayComes();
  await applyDueMoves();
  assert.deepEqual([(await row(x.id)).sales_channel, (await row(y.id)).sales_channel], [a.code, b.code]);
  assert.equal((await call("admin", `/api/channels/moves/${id}`, "DELETE")).status, 409);
  const id2 = (await move(a, b, { all: true })).data.planned.id;
  assert.equal((await call("admin", `/api/channels/moves/${id2}`, "DELETE")).status, 200);
  await dayComes();
  await applyDueMoves();
  assert.equal((await row(x.id)).sales_channel, a.code);
  const p = await plan(id2);
  assert.deepEqual([p.state, p.closed_by], ["cancelled", users.admin.id]);
});

test("the customer is changed, deleted or planned again while it waits: the newest decision stands", async () => {
  const [a, b, c] = [await channel("A5", "repA"), await channel("B5", "repB"), await channel("C5", "repC")];
  const [changed, deleted, again, stays] = [await customer(a.code), await customer(a.code), await customer(a.code), await customer(a.code)];
  const id = (await move(a, b, { all: true })).data.planned.id;
  assert.equal((await call("admin", `/api/customers/${changed.id}`, "PATCH", { sales_channel: c.code, sales_channel_when: "today" })).status, 200);
  assert.equal(await lineOf(id, changed.id), "superseded");
  await pool.query("DELETE FROM customers WHERE id = $1", [deleted.id]);
  const id2 = (await move(a, c, { customer_ids: [again.id] })).data.planned.id;
  assert.equal(await lineOf(id, again.id), "superseded");
  await dayComes();
  await applyDueMoves();
  assert.deepEqual([(await row(changed.id)).sales_channel, (await row(again.id)).sales_channel, (await row(stays.id)).sales_channel], [c.code, c.code, b.code]);
  assert.deepEqual([(await plan(id)).counts.customers, (await plan(id2)).counts.customers], [1, 1]);
});

test("the target is renamed, merged or closed before midnight; a planned move keeps a channel from being removed", async () => {
  const [a, b, c, d] = [await channel("A6", "repA"), await channel("B6", "repB"), await channel("C6", "repC"), await channel("D6")];
  const [x, y, z] = [await customer(a.code), await customer(a.code), await customer(a.code)];
  await move(a, b, { customer_ids: [x.id] });
  await move(a, c, { customer_ids: [y.id] });
  const closed = (await move(a, d, { customer_ids: [z.id] })).data.planned.id;
  assert.equal((await call("admin", `/api/channels/${d.id}`, "DELETE")).data.code, "in_use");
  const renamed = `${P} B6N${stamp}`;
  assert.equal((await call("admin", `/api/channels/${b.id}/rename`, "POST", { code: renamed })).status, 200);
  // the source too: a rename is no move, the plans stay
  assert.equal((await call("admin", `/api/channels/${a.id}/rename`, "POST", { code: `${P} A6N${stamp}` })).status, 200);
  assert.equal((await call("admin", `/api/channels/${c.id}/merge`, "POST", { into_id: b.id, from: today })).status, 200);
  assert.equal((await call("admin", `/api/channels/${d.id}`, "PATCH", { active: false })).status, 200);
  await dayComes();
  await applyDueMoves();
  assert.deepEqual([(await row(x.id)).sales_channel, (await row(y.id)).sales_channel, (await row(z.id)).sales_channel], [renamed, renamed, `${P} A6N${stamp}`]);
  const p = await plan(closed);
  assert.deepEqual([p.state, p.problem], ["failed", "target_inactive"]);
  assert.ok((await call("admin", "/api/channels")).data.moves.some((m) => m.id === closed && m.state === "failed" && m.customers === 1), "the screen says it did not happen");
});

test("merge: waits for tomorrow when the channel is held; on the day everybody then in it moves, its rep ends the day before, it closes", async () => {
  const [a, b, c] = [await channel("A7", "repA"), await channel("B7", "repB"), await channel("C7", "repC")];
  const [x, own, later] = [await customer(a.code), await customer(a.code), await customer(c.code)];
  const out = await call("accountant", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id });
  assert.equal(out.status, 200, JSON.stringify(out.data));
  assert.equal(out.data.planned.from_date, day(1));
  assert.equal((await pool.query("SELECT active FROM sales_channels WHERE id = $1", [a.id])).rows[0].active, true);
  assert.equal((await call("admin", `/api/customers/${x.id}`)).data.channel_move.kind, "merge");
  // planned again: one planned merge per channel
  const second = await call("accountant", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id });
  assert.equal((await plan(out.data.planned.id)).state, "superseded");
  await move(a, c, { customer_ids: [own.id] }); // somebody who goes elsewhere the same day
  await move(c, a, { customer_ids: [later.id], from: today }); // somebody who comes in before
  await dayComes();
  await applyDueMoves();
  assert.deepEqual([(await row(x.id)).sales_channel, (await row(own.id)).sales_channel, (await row(later.id)).sales_channel], [b.code, c.code, b.code]);
  assert.deepEqual(await periods(x.id), [[a.code, "2000-01-01", day(-1)], [b.code, today, null]]);
  const { rows } = await pool.query("SELECT to_date::text AS t FROM staff_assignments WHERE channel_code = $1", [a.code]);
  assert.deepEqual(rows, [{ t: day(-1) }]);
  assert.equal((await pool.query("SELECT active FROM sales_channels WHERE id = $1", [a.id])).rows[0].active, false);
  assert.equal((await plan(second.data.planned.id)).state, "done");
});

test("merge made today while single plans wait: a customer going elsewhere tomorrow still goes; two merges into each other end in one channel", async () => {
  const [a, b, c] = [await channel("A8", "repA"), await channel("B8", "repB"), await channel("C8", "repC")];
  const x = await customer(a.code);
  await move(a, c, { customer_ids: [x.id] });
  await call("admin", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id, from: today });
  assert.equal((await row(x.id)).sales_channel, b.code);
  const back = await call("admin", `/api/channels/${b.id}/merge`, "POST", { into_id: c.id });
  const round = await call("admin", `/api/channels/${c.id}/merge`, "POST", { into_id: b.id });
  assert.deepEqual([back.status, round.status], [200, 200]);
  await dayComes();
  await applyDueMoves();
  assert.equal((await row(x.id)).sales_channel, c.code);
  assert.deepEqual([(await plan(back.data.planned.id)).state, (await plan(round.data.planned.id)).state], ["done", "superseded"]);
  assert.equal((await pool.query("SELECT active FROM sales_channels WHERE id = $1", [c.id])).rows[0].active, true);
});

test("a plan that breaks waits whole for the next run, the others go on, and the job reports it", async () => {
  const [a, b] = [await channel("A9", "repA"), await channel("B9", "repB")];
  const [x, y] = [await customer(a.code), await customer(a.code)];
  const bad = (await move(a, b, { customer_ids: [x.id] })).data.planned.id;
  await move(a, b, { customer_ids: [y.id] });
  await dayComes();
  await pool.query(`CREATE OR REPLACE FUNCTION itmv_break() RETURNS trigger AS $$ BEGIN IF NEW.customer_id = ${x.id} THEN RAISE EXCEPTION 'itmv'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await pool.query("CREATE OR REPLACE TRIGGER itmv_break BEFORE INSERT ON customer_channel_log FOR EACH ROW EXECUTE FUNCTION itmv_break()");
  await assert.rejects(applyDueMoves(), /itmv/);
  assert.deepEqual([(await row(x.id)).sales_channel, (await row(y.id)).sales_channel, (await plan(bad)).state, await lineOf(bad, x.id)], [a.code, b.code, "pending", "pending"]);
  await pool.query("DROP TRIGGER itmv_break ON customer_channel_log");
  await applyDueMoves();
  assert.equal((await row(x.id)).sales_channel, b.code);
});

test("the server restarts at midnight: the scheduler's first turn after it runs the job", async () => {
  const [a, b] = [await channel("A10", "repA"), await channel("B10", "repB")];
  const x = await customer(a.code);
  await move(a, b, { all: true });
  await dayComes();
  const job = JOBS.find((j) => j.name === "customer-moves");
  assert.equal(job.everyMs, 60000);
  await pool.query("INSERT INTO background_jobs (name, every_seconds, next_run_at) VALUES ('customer-moves', 60, now() - interval '3 hours') ON CONFLICT (name) DO UPDATE SET next_run_at = now() - interval '3 hours'");
  assert.equal(await createScheduler([job]).tick(), 1);
  assert.equal((await row(x.id)).sales_channel, b.code);
});

test("the server was down at 23:30: the finished days' plans are frozen with the old rep before a move is applied (pay)", async () => {
  const [a, b] = [await channel("A16", "repA"), await channel("B16", "repB")];
  const x = await customer(a.code);
  for (const dow of [0, 1, 2, 3, 4, 5, 6]) {
    await pool.query("INSERT INTO visit_plan_rules (user_id, day_of_week, customer_ids, created_by) VALUES ($1, $2, $3::int[], $4)", [users.repA.id, dow, [x.id], users.admin.id]);
  }
  try {
    for (const late of [0, -2]) { // back just after midnight; back two days later
      await call("director", `/api/customers/${x.id}`, "PATCH", { sales_channel: a.code, assigned_manager_id: users.repA.id, sales_channel_when: "today" });
      await call("director", `/api/customers/${x.id}`, "PATCH", { sales_channel: b.code, assigned_manager_id: users.repB.id });
      await dayComes(late);
      await pool.query("DELETE FROM weekly_plan_days"); // no day was frozen
      await applyDueMoves();
      assert.equal((await row(x.id)).assigned_manager_id, users.repB.id);
      const worked = await plannedForUsers([users.repA.id], day(late - 1));
      assert.deepEqual(worked.get(users.repA.id).ids, [x.id], `moved from day ${late}: the day before stays with the rep who worked it`);
    }
  } finally {
    await pool.query("DELETE FROM visit_plan_rules WHERE user_id = $1", [users.repA.id]);
    await pool.query("DELETE FROM weekly_plan_days");
  }
});

test("customer card: the channel waits with the assigned rep named next to it, the rest is saved now; today at once; no holder / a new card at once", async () => {
  const [a, b, free] = [await channel("A11", "repA"), await channel("B11", "repB"), await channel("F11")];
  const x = await customer(a.code);
  const res = await call("director", `/api/customers/${x.id}`, "PATCH", { region: "Kotayk", sales_channel: b.code, assigned_manager_id: users.repB.id });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual([res.data.channel_move.to_code, res.data.channel_move.from_date, res.data.channel_move.with_manager], [b.code, day(1), true]);
  assert.deepEqual([res.data.region, res.data.sales_channel, res.data.assigned_manager_id], ["Kotayk", a.code, users.repA.id], "the old rep keeps today");
  assert.equal((await call("admin", `/api/customers/${x.id}`)).data.channel_move.to_manager_name, users.repB.name);
  // the same card saved again with today's values: no change, the plan stays
  await call("director", `/api/customers/${x.id}`, "PATCH", { region: "Kotayk", sales_channel: a.code, assigned_manager_id: users.repA.id });
  await dayComes();
  await applyDueMoves();
  const now = await row(x.id);
  assert.deepEqual([now.sales_channel, now.assigned_manager_id], [b.code, users.repB.id]);
  // only the channel, nothing else to save
  const y = await customer(a.code);
  assert.equal((await call("admin", `/api/customers/${y.id}`, "PATCH", { sales_channel: null })).data.channel_move.to_code, null);
  await dayComes();
  await applyDueMoves();
  assert.equal((await row(y.id)).sales_channel, null, "to no channel");
  const z = await customer(a.code);
  assert.equal((await call("admin", `/api/customers/${z.id}`, "PATCH", { sales_channel: b.code, sales_channel_when: "today" })).data.sales_channel, b.code);
  const f = await customer(free.code);
  assert.equal((await call("admin", `/api/customers/${f.id}`, "PATCH", { sales_channel: b.code })).data.sales_channel, b.code, "nobody holds it: at once");
  const fresh = await customer(a.code, {}, { old: false });
  assert.equal((await call("admin", `/api/customers/${fresh.id}`)).data.channel_change_starts, "today");
  assert.equal((await call("admin", `/api/customers/${fresh.id}`, "PATCH", { sales_channel: b.code })).data.sales_channel, b.code, "a card made today is corrected, not moved");
  assert.deepEqual(await periods(fresh.id), [[b.code, "2000-01-01", null]]);
  assert.equal((await call("admin", `/api/customers/${f.id}`, "PATCH", { sales_channel: a.code, sales_channel_when: "later" })).status, 400);
  // the assigned rep alone (also the Customers list's bulk "Assign rep") is no channel move: at once, as before
  assert.equal((await call("admin", `/api/customers/${f.id}`, "PATCH", { assigned_manager_id: users.repC.id })).data.assigned_manager_id, users.repC.id);
});

test("edit requests: an approved channel change waits too; the request stays approved; an older request for another channel is dropped", async () => {
  const [a, b, c] = [await channel("A12", "repA"), await channel("B12", "repB"), await channel("C12", "repC")];
  const x = await customer(a.code);
  const ask = (to) => call("repA", "/api/edit-requests", "POST", { customer_id: x.id, changes: { sales_channel: to, notes: `n ${to}` } });
  const old = (await ask(c.code)).data;
  const req = (await ask(b.code)).data;
  const ok = await call("director", `/api/edit-requests/${req.id}`, "PATCH", { action: "approve" });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual([ok.data.status, ok.data.channel_move.from_date], ["approved", day(1)]);
  assert.deepEqual([(await row(x.id)).sales_channel, (await row(x.id)).notes], [a.code, `n ${b.code}`]);
  const { rows } = await pool.query("SELECT status, changes FROM customer_edit_requests WHERE id = $1", [old.id]);
  assert.notDeepEqual(rows[0].changes.sales_channel && rows[0].status === "pending", true);
  const self = await call("director", "/api/edit-requests", "POST", { customer_id: x.id, changes: { sales_channel: c.code }, sales_channel_when: "today" });
  assert.equal(self.status, 201, JSON.stringify(self.data));
  assert.equal((await row(x.id)).sales_channel, c.code, "today at once, and the plan is dropped");
  assert.equal((await call("admin", `/api/customers/${x.id}`)).data.channel_move, null);
});

// ---- the review of 2026-12-30 -----------------------------------------------------------------------------------------------------------

const planCard = (who, id, to, rep) => call(who, `/api/customers/${id}`, "PATCH", { sales_channel: to, assigned_manager_id: rep, sales_channel_when: "tomorrow" });
const problems = async (k) => (await pool.query("SELECT title, body, url FROM notifications WHERE user_id = $1 AND type = 'channel_move_problem' ORDER BY id", [users[k].id])).rows;
// waits until some connection of this database waits for a lock (the other side has come as far as it can)
async function someoneWaits() {
  for (let i = 0; i < 200; i += 1) {
    const { rows } = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (rows.length) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail("nobody waits for a lock");
}

test("the rep chosen on the card with the channel survives: a bulk plan to the same channel, a bulk move today, a merge today, a card change today", async () => {
  const [a, b, c] = [await channel("R1", "repA"), await channel("R2", "repB"), await channel("R3", "repC")];
  const make = async (code = a.code) => {
    const x = await customer(code);
    assert.equal((await planCard("director", x.id, b.code, users.repC.id)).data.channel_move.with_manager, true);
    return x.id;
  };
  // a new plan to the same channel takes it over; one to another channel does not (it was chosen for B)
  const [again, other] = [await make(), await make()];
  await move(a, b, { customer_ids: [again] });
  await move(a, c, { customer_ids: [other] });
  assert.equal((await call("admin", `/api/customers/${again}`)).data.channel_move.to_manager_name, users.repC.name);
  await dayComes();
  await applyDueMoves();
  assert.deepEqual([(await row(again)).assigned_manager_id, (await row(other)).assigned_manager_id], [users.repC.id, users.repA.id]);
  // moved today by hand
  const bulk = await make();
  assert.equal((await move(a, b, { customer_ids: [bulk], from: today })).data.moved, 1);
  assert.equal((await row(bulk)).assigned_manager_id, users.repC.id);
  // the card, today, only the channel said / with another rep said: that one is the choice
  const [card, said] = [await make(), await make()];
  await call("admin", `/api/customers/${card}`, "PATCH", { sales_channel: b.code, sales_channel_when: "today" });
  await call("admin", `/api/customers/${said}`, "PATCH", { sales_channel: b.code, assigned_manager_id: users.repA.id, sales_channel_when: "today" });
  assert.deepEqual([(await row(card)).assigned_manager_id, (await row(said)).assigned_manager_id], [users.repC.id, users.repA.id]);
  // the whole channel merged today
  const merged = await make();
  await call("admin", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id, from: today });
  assert.deepEqual([(await row(merged)).sales_channel, (await row(merged)).assigned_manager_id], [b.code, users.repC.id]);
});

test("cancel on the card: a rep who made the customer cannot call off the director's plan, only his own", async () => {
  const [a, b] = [await channel("Q1", "repA"), await channel("Q2", "repB")];
  const x = await customer(a.code, { created_by: users.repA.id });
  await planCard("director", x.id, b.code, users.repB.id);
  const no = await call("repA", `/api/customers/${x.id}/channel-move`, "DELETE");
  assert.deepEqual([no.status, no.data.code], [403, "not_yours"]);
  assert.equal((await call("admin", `/api/customers/${x.id}`)).data.channel_move.created_by, users.director.id);
  assert.equal((await call("director", `/api/customers/${x.id}/channel-move`, "DELETE")).status, 200);
  const own = await call("repA", `/api/customers/${x.id}`, "PATCH", { sales_channel: b.code });
  assert.equal(own.data.channel_move.from_date, day(1), JSON.stringify(own.data));
  assert.equal((await call("repA", `/api/customers/${x.id}/channel-move`, "DELETE")).status, 200);
});

test("a phone older than the version that shows waiting changes keeps today's behaviour; a newer one and a caller without a version get tomorrow", async () => {
  const [a, b] = [await channel("V1", "repA"), await channel("V2", "repB")];
  const since = SHOWS_CHANNEL_MOVES_SINCE.join(".");
  const patch = async (version, body = {}) => {
    const x = await customer(a.code);
    const r = await apiRequest(`/api/customers/${x.id}`, { method: "PATCH", cookie: cookies.director, headers: version ? { "X-App-Version": version } : {}, body: { sales_channel: b.code, ...body } });
    return [r.data.sales_channel, Boolean(r.data.channel_move)];
  };
  assert.deepEqual(await patch("1.700.0"), [b.code, false]);
  assert.deepEqual(await patch("junk"), [b.code, false]);
  assert.deepEqual(await patch("1.700.0", { sales_channel_when: "tomorrow" }), [a.code, true], "said is said");
  assert.deepEqual(await patch(since), [a.code, true]);
  assert.deepEqual(await patch(null), [a.code, true]);
  // the approval of an edit request, the same
  const x = await customer(a.code);
  const req = (await call("repA", "/api/edit-requests", "POST", { customer_id: x.id, changes: { sales_channel: b.code } })).data;
  await apiRequest(`/api/edit-requests/${req.id}`, { method: "PATCH", cookie: cookies.director, headers: { "X-App-Version": "1.700.0" }, body: { action: "approve" } });
  assert.equal((await row(x.id)).sales_channel, b.code);
});

test("the assigned rep of a change is an active user or nobody: anything else is 400 and nothing is saved", async () => {
  const [a, b] = [await channel("W1", "repA"), await channel("W2", "repB")];
  const x = await customer(a.code);
  const gone = await createUser("sales_manager", { name: `${P} gone ${stamp}` });
  await pool.query("UPDATE users SET status = 'paused' WHERE id = $1", [gone.id]);
  for (const bad of ["abc", "", 0, -1, 1.5, 2147480000, gone.id, true, [users.repB.id, 2]]) {
    const r = await planCard("director", x.id, b.code, bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal((await call("director", "/api/edit-requests", "POST", { customer_id: x.id, changes: { sales_channel: b.code, assigned_manager_id: bad } })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual([(await row(x.id)).assigned_manager_id, (await call("admin", `/api/customers/${x.id}`)).data.channel_move], [users.repA.id, null]);
  assert.equal((await planCard("director", x.id, b.code, null)).status, 200);
  await dayComes();
  await applyDueMoves();
  assert.equal((await row(x.id)).assigned_manager_id, null, "null = nobody");
  // the card of a customer whose rep is paused is still saved: the value it already has is no choice
  const y = await customer(a.code, { assigned_manager_id: gone.id });
  assert.equal((await call("director", `/api/customers/${y.id}`, "PATCH", { region: "Kotayk", assigned_manager_id: gone.id })).status, 200);
  // proposed while he worked here, approved after he left: refused, the request waits
  await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [gone.id]);
  const z = await customer(a.code); // rep A's own: a rep proposes changes only for a customer he reaches (plan D1c4 reach; x is nobody's by now)
  const req = (await call("repA", "/api/edit-requests", "POST", { customer_id: z.id, changes: { assigned_manager_id: gone.id } })).data;
  await pool.query("UPDATE users SET status = 'paused' WHERE id = $1", [gone.id]);
  assert.equal((await call("director", `/api/edit-requests/${req.id}`, "PATCH", { action: "approve" })).status, 400);
  assert.equal((await pool.query("SELECT status FROM customer_edit_requests WHERE id = $1", [req.id])).rows[0].status, "pending");
});

test("a plan that fails, or whose rep could not be applied, tells the person who decided it, once, with the reason kept", async () => {
  const [a, b, closed] = [await channel("N1", "repA"), await channel("N2", "repB"), await channel("N3")];
  await clearNotices();
  const [f, left, changed] = [await customer(a.code), await customer(a.code), await customer(a.code)];
  const failed = (await move(a, closed, { customer_ids: [f.id] })).data.planned.id;
  const away = await createUser("sales_manager", { name: `${P} away ${stamp}` });
  await planCard("director", left.id, b.code, away.id);
  await planCard("director", changed.id, b.code, users.repB.id);
  await move(a, b, { customer_ids: [left.id] }); // the accountant's plan now, the director's rep: he is the one to tell
  await pool.query("UPDATE users SET status = 'paused' WHERE id = $1", [away.id]);
  await call("admin", `/api/customers/${changed.id}`, "PATCH", { assigned_manager_id: users.repC.id });
  await call("admin", `/api/channels/${closed.id}`, "PATCH", { active: false, confirm: true });
  const [ma, mb] = [await channel("N4", "repA"), await channel("N5")];
  const merge = (await call("director", `/api/channels/${ma.id}/merge`, "POST", { into_id: mb.id })).data.planned.id;
  await call("admin", `/api/channels/${mb.id}`, "PATCH", { active: false, confirm: true });
  await dayComes();
  await runCustomerMoves();
  await runCustomerMoves();
  assert.deepEqual([(await plan(failed)).problem, (await plan(merge)).problem], ["target_inactive", "target_inactive"]);
  assert.deepEqual([(await row(left.id)).sales_channel, (await row(left.id)).assigned_manager_id, (await row(changed.id)).assigned_manager_id], [b.code, users.repA.id, users.repC.id]);
  const { rows: why } = await pool.query("SELECT customer_id, rep_problem FROM channel_move_customers WHERE rep_problem IS NOT NULL AND customer_id = ANY($1) ORDER BY customer_id", [[left.id, changed.id]]);
  assert.deepEqual(why, [{ customer_id: left.id, rep_problem: "rep_left" }, { customer_id: changed.id, rep_problem: "rep_changed" }]);
  const acc = await problems("accountant");
  assert.equal(acc.length, 1, JSON.stringify(acc));
  assert.ok(acc[0].body.includes(f.name) && acc[0].body.includes("փակված"));
  assert.equal(acc[0].url, `/#/customers/${f.id}`);
  const dir = await problems("director");
  assert.equal(dir.length, 3, JSON.stringify(dir)); // the merge, the rep who left, the rep changed meanwhile
  assert.ok(dir.some((d) => d.body.includes(left.name)) && dir.some((d) => d.body.includes(changed.name)));
});

test("locks: the job waits for a channel without holding the plan (a merge by hand can take it: no deadlock)", async () => {
  const [a, b] = [await channel("L1", "repA"), await channel("L2", "repB")];
  const x = await customer(a.code);
  const id = (await move(a, b, { all: true })).data.planned.id;
  await dayComes();
  const byHand = await pool.connect();
  try {
    await byHand.query("BEGIN");
    await byHand.query("SELECT 1 FROM sales_channels WHERE id = $1 FOR UPDATE", [b.id]); // what a merge of B locks first
    const job = applyDueMoves();
    await someoneWaits();
    await byHand.query("SELECT 1 FROM channel_moves WHERE id = $1 FOR UPDATE NOWAIT", [id]); // and then the plans that go into it
    await byHand.query("COMMIT");
    await job;
  } finally {
    await byHand.query("ROLLBACK").catch(() => {});
    byHand.release();
  }
  assert.equal((await row(x.id)).sales_channel, b.code);
});

test("a big move holds its customers without stopping new records about them (move, merge, the job, the card's plan)", async () => {
  const [a, b] = [await channel("L3", "repA"), await channel("L4", "repB")];
  const [x, y] = [await customer(a.code), await customer(a.code)]; // x is locked first, then the move waits for y
  const insert = async (what) => {
    const c = await pool.connect();
    try {
      await c.query("SET lock_timeout = '2s'");
      await c.query("INSERT INTO customer_edit_requests (customer_id, requested_by, changes) VALUES ($1, $2, '{}')", [x.id, users.admin.id]).catch((err) => assert.fail(`${what}: ${err.message}`));
    } finally {
      await c.query("RESET lock_timeout");
      c.release();
    }
  };
  const whileItWaits = async (what, start) => {
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM customers WHERE id = $1 FOR NO KEY UPDATE", [y.id]);
      const run = start();
      await someoneWaits();
      await insert(what);
      await other.query("COMMIT");
      await run;
    } finally {
      await other.query("ROLLBACK").catch(() => {});
      other.release();
    }
  };
  await whileItWaits("move", () => move(a, b, { customer_ids: [x.id, y.id], from: today }));
  await move(b, a, { customer_ids: [x.id, y.id] });
  await dayComes();
  await whileItWaits("job", () => applyDueMoves());
  assert.equal((await row(x.id)).sales_channel, a.code);
  await whileItWaits("merge", () => call("admin", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id, from: today }));
  assert.equal((await row(y.id)).sales_channel, b.code);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await planCustomerChange(c, { customerId: x.id, code: null, when: "tomorrow", source: "customer_card", actor: users.admin });
    await insert("card");
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});

// ---- 2. open automatic tasks ---------------------------------------------------------------------------------------------------------

test("switch off: a channel give, a move and an assigned rep changed by hand leave the open tasks where they are, as before", async () => {
  await clearNotices();
  const [a, b] = [await channel("T1", "repA"), await channel("T2", "repB")];
  const [x, y] = [await customer(a.code), await customer(a.code)];
  const [tx, ty] = [await task(x.id, "repA"), await task(y.id, "repA")];
  await move(a, b, { customer_ids: [x.id], from: today });
  await call("admin", `/api/customers/${y.id}`, "PATCH", { assigned_manager_id: users.repB.id });
  const staffB = (await pool.query("SELECT id FROM staff_members WHERE user_id = $1", [users.repB.id])).rows[0].id;
  assert.equal((await call("admin", `/api/channels/${a.id}/give`, "POST", { staff_id: staffB, from: today })).status, 201);
  await runCustomerMoves();
  assert.deepEqual([await holder(tx), await holder(ty)], ["repA", "repA"]);
  assert.deepEqual(await notices("repB"), []);
});

test("switch on: a give, a move and a merge bring the open automatic tasks to the new rep, once, with one message per person", async () => {
  const [a, b, c] = [await channel("T3", "repA"), await channel("T4", "repB"), await channel("T5", "repA")];
  await setOwnerLiveForTests(true);
  await runCustomerMoves(); // what earlier tests left
  await clearNotices();
  const xs = [await customer(a.code), await customer(a.code), await customer(a.code)];
  const m = await customer(c.code);
  const kinds = ["debt_collection", "reorder_followup", "document_unsigned"];
  const auto = [];
  for (const [i, x] of xs.entries()) auto.push(await task(x.id, "repA", kinds[i]));
  auto.push(await task(m.id, "repA"));
  const manual = await task(xs[0].id, "repA", null);
  const warehouse = await task(xs[0].id, "warehouse", "cancel_putback");
  const done = await task(xs[0].id, "repA", "debt_collection", { status: "done" });
  await createGapTasks({ customerIds: [xs[1].id], user: { id: users.admin.id, role: "admin" } });
  const gap = (await pool.query("SELECT id FROM tasks WHERE customer_id = $1 AND follows_rep", [xs[1].id])).rows[0].id;
  assert.equal(await holder(gap), "repA");
  await clearNotices();
  // planned: nothing moves before the day
  await move(a, b, { all: true });
  await call("admin", `/api/channels/${c.id}/merge`, "POST", { into_id: b.id });
  await runCustomerMoves();
  assert.equal(await holder(auto[0]), "repA");
  await dayComes();
  await runCustomerMoves();
  for (const id of [...auto, gap]) assert.equal(await holder(id), "repB");
  assert.deepEqual([await holder(manual), await holder(warehouse), await holder(done)], ["repA", "warehouse", "repA"]);
  const got = await notices("repB");
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.match(got[0].title, /5/);
  assert.equal((await notices("repA")).length, 1);
  await runCustomerMoves();
  assert.equal((await notices("repB")).length, 1, "a second run says nothing");
  const sheet = (await call("repB", `/api/tasks/${auto[0]}`)).data;
  assert.deepEqual([sheet.handed_over.from_name, sheet.handed_over.to_name, sheet.handed_over.why], [users.repA.name, users.repB.name, "rep_changed"]);
  // a give that starts at midnight has nobody to press anything: the job follows it
  const staffC = (await giveChannel(users.repC.id, `${P} T6${stamp}`)).staffId;
  await pool.query("UPDATE staff_assignments SET to_date = $2 WHERE channel_code = $1", [b.code, day(-1)]);
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, $3)", [staffC, b.code, today]);
  await runCustomerMoves();
  assert.equal(await holder(auto[0]), "repC");
});

test("no rep: the task goes to the sales director and on to the next rep; one given by hand stays with that person", async () => {
  await setOwnerLiveForTests(true);
  const [a, free, b] = [await channel("T7", "repA"), await channel("T8"), await channel("T9", "repB")];
  const [x, y] = [await customer(a.code), await customer(a.code)];
  const [tx, ty] = [await task(x.id, "repA"), await task(y.id, "repA")];
  assert.equal((await call("admin", `/api/tasks/${ty}`, "PATCH", { assignee_id: users.repC.id })).status, 200);
  await clearNotices();
  await move(a, free, { all: true, from: today });
  await runCustomerMoves();
  assert.deepEqual([await holder(tx), await holder(ty)], ["director", "repC"]);
  assert.equal((await pool.query("SELECT why FROM task_handovers WHERE task_id = $1", [tx])).rows[0].why, "no_rep");
  await runCustomerMoves();
  assert.equal((await notices("director")).length, 1);
  await move(free, b, { all: true });
  await runCustomerMoves();
  assert.deepEqual([await holder(tx), await holder(ty)], ["repB", "repC"]);
  // given by hand to the customer's own rep: it follows the customer again
  await call("admin", `/api/tasks/${ty}`, "PATCH", { assignee_id: users.repB.id });
  await move(b, a, { all: true, from: today });
  await runCustomerMoves();
  assert.equal(await holder(ty), "repA");
});

test("switch on: tasks handed to a named person when a rep is paused stay with that person; the reminder of the day starts again for him", async () => {
  await setOwnerLiveForTests(true);
  const rep = await createUser("sales_manager", { name: `${P} leaver ${stamp}` });
  users.leaver = rep;
  const [a, b] = [`${P} O1${stamp}`, await channel("O2", "repB")];
  await giveChannel(rep.id, a);
  // rep B is the old field's rep: not whom the admin names, and not the rep by channel
  const x = await customer(a, { assigned_manager_id: users.repB.id });
  const y = await customer(b.code, { assigned_manager_id: users.repB.id });
  const [tx, ty] = [await task(x.id, "leaver"), await task(y.id, "leaver")];
  await pool.query("UPDATE tasks SET deadline_reminder_sent_on = $2 WHERE id = ANY($1)", [[tx, ty], today]);
  const res = await call("admin", `/api/users/${rep.id}/status`, "POST", { status: "paused", tasks_to_user_id: users.repC.id });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.moved_tasks, 2);
  await runCustomerMoves();
  assert.deepEqual([await holder(tx), await holder(ty)], ["repC", "repC"]);
  const { rows } = await pool.query("SELECT follows_rep, deadline_reminder_sent_on AS d FROM tasks WHERE id = ANY($1)", [[tx, ty]]);
  assert.deepEqual(rows, [{ follows_rep: false, d: null }, { follows_rep: false, d: null }]);
  // handed to the customer's own rep: that is following, so it goes on following
  const rep2 = await createUser("sales_manager", { name: `${P} leaver2 ${stamp}` });
  users.leaver2 = rep2;
  const tz = await task(y.id, "leaver2", "reorder_followup");
  await call("admin", `/api/users/${rep2.id}/status`, "POST", { status: "paused", tasks_to_user_id: users.repB.id });
  await move(b, await channel("O3", "repA"), { customer_ids: [y.id], from: today });
  await runCustomerMoves();
  assert.deepEqual([await holder(tz), await holder(ty)], ["repA", "repC"]);
});

test("a task handed on by the job is reminded of anew; the gap tasks' message is there when the action answers", async () => {
  await setOwnerLiveForTests(true);
  const [a, b] = [await channel("O4", "repA"), await channel("O5", "repB")];
  const x = await customer(a.code);
  const t = await task(x.id, "repA");
  await pool.query("UPDATE tasks SET deadline_reminder_sent_on = $2 WHERE id = $1", [t, today]);
  await clearNotices();
  // the inbox is held back: the action may not answer before the message is in it (else it lands after the task was handed on)
  const hold = await pool.connect();
  let answered = false;
  try {
    await hold.query("BEGIN");
    await hold.query("LOCK TABLE notifications IN EXCLUSIVE MODE");
    const made = createGapTasks({ customerIds: [x.id], user: { id: users.admin.id, role: "admin" } }).then(() => (answered = true));
    await someoneWaits();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(answered, false);
    await hold.query("COMMIT");
    await made;
  } finally {
    await hold.query("ROLLBACK").catch(() => {});
    hold.release();
  }
  assert.equal((await notices("repA")).length, 1);
  await move(a, b, { all: true, from: today });
  await runCustomerMoves();
  const { rows } = await pool.query("SELECT assignee_id, deadline_reminder_sent_on AS d FROM tasks WHERE id = $1", [t]);
  assert.deepEqual(rows[0], { assignee_id: users.repB.id, d: null });
});

test("migration 283: a task given by hand before it is told apart by the message the giver sent; the others follow as by kind", async () => {
  const a = await channel("O6", "repA");
  const [x, y, z] = [await customer(a.code), await customer(a.code), await customer(a.code)];
  const [byHand, auto, own] = [await task(x.id, "repC"), await task(y.id, "repC"), await task(z.id, "repA")];
  const told = (id, k, body) => pool.query("INSERT INTO notifications (user_id, type, title, body, url) VALUES ($1, 'task_assigned', 'x', $2, $3)", [users[k].id, body, `/#/tasks?open=${id}`]);
  await told(byHand, "repC", `${users.director.name} · ժամկետ՝ ${today}`);
  await told(auto, "repC", "• Shop");
  await told(own, "repA", `${users.director.name} · ժամկետ՝ ${today}`); // given to the customer's own rep: he has it as the rep
  const sql = fs.readFileSync(new URL("../../migrations/283_channel_moves_tomorrow.sql", import.meta.url), "utf8");
  const backfill = sql.match(/UPDATE tasks t SET follows_rep = false[\s\S]*?;/)[0];
  await pool.query(backfill);
  const { rows } = await pool.query("SELECT id, follows_rep FROM tasks WHERE id = ANY($1) ORDER BY id", [[byHand, auto, own]]);
  assert.deepEqual(rows.map((r) => r.follows_rep), [false, null, null]);
});

test("turning the switch on and off hands the tasks to the rep of the new rule at once, one message each; the job then agrees", async () => {
  await setOwnerLiveForTests(false);
  const b = await channel("T10", "repB");
  const xs = [await customer(b.code), await customer(b.code)]; // assigned to rep A, in rep B's channel
  const ts = [await task(xs[0].id, "repA"), await task(xs[1].id, "repA", "sales_step")];
  await clearNotices();
  const on = await switchOwnerLive(true, users.admin);
  assert.equal(on.live, true);
  assert.ok(on.tasks_moved >= 2);
  assert.equal(await ownerLive(), true);
  for (const t of ts) assert.equal(await holder(t), "repB");
  assert.equal((await notices("repB")).length, 1);
  await runCustomerMoves();
  assert.equal((await notices("repB")).length, 1);
  await clearNotices();
  const off = await call("admin", "/api/channels/owner-live", "POST", { on: false });
  assert.deepEqual([off.status, off.data.live], [200, false]);
  await runCustomerMoves();
  for (const t of ts) assert.equal(await holder(t), "repA");
  assert.equal((await notices("repA")).length, 1);
  assert.equal((await switchOwnerLive(false, users.admin)).tasks_moved, 0, "already off: nothing moves");
});
