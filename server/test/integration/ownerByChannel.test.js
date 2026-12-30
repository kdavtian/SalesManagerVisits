// Plan step D1c1 (docs/data-simplification-plan.md Phase D; owner decisions 2026-12-24): the rep of a customer is the person holding the
// customer's channel. The rule (dated), the preview and the switch (admin / CEO), and visibility with the switch off (as before: the
// assigned rep) and on (by channel). It switches app_settings.channel_owner_live, which every request reads: an isolated file
// (test/isolated-tests.txt). Made-up names and codes only.
import test from "node:test";
import assert from "node:assert/strict";
import {
  startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, giveChannel, trackCustomer, trackOrder,
  trackPayment,
} from "./helpers.js";
import { NOT_NO_VISIT_CHANNEL_SQL } from "../../src/customers/routes/customers.js";
import { pool, inTransaction } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { ownerOn, myChannelKeys, forgetOwnerLive, ownerLive, setOwnerLive, setOwnerLiveForTests } from "../../src/customers/owner.js";
import { buildPreview, changeReason, ownsRow, reachesRow, OWNER_LIVE_READY } from "../../src/customers/ownerRules.js";
import { setCustomerChannel, repOn } from "../../src/customers/channelHistory.js";
import { sameChannelKey } from "../../src/customers/channelHistoryRules.js";
import { statementCustomer } from "../../src/customers/statementCustomer.js";
import { buildVolumeReport } from "../../src/reports/volumeReport.js";
import { productMarket } from "../../src/reports/market/productMarket.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { forgetAppSaleLines } from "../../src/reports/appSaleLines.js";

const stamp = `${Date.now()}${process.pid}`.slice(-8);
const code = (k) => `ITOWN ${k}${stamp}`;
const CA = code("A"); // rep A
const CB = code("B"); // rep B
const CN = code("N"); // nobody holds it
const CX = code("X"); // held by rep A, but closed
const today = yerevanToday();
const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const erp = (k) => `ITOWN-${stamp}-${k}`;

const users = {};
const cookies = {};
const staff = {};
const ch = {};
const cust = {};
const call = (who, p, method = "GET", body) => apiRequest(p, { method, cookie: cookies[who], body });
// the API switch (POST /api/channels/owner-live): ON answers 409 owner_live_not_ready until D1c4 (ownerRules.js OWNER_LIVE_READY)
const apiSwitch = (on, who = "admin") => call(who, "/api/channels/owner-live", "POST", { on });
// the rule's own tests still run with it on: written directly (owner.js setOwnerLiveForTests, NODE_ENV=test only)
const setLive = async (on) => {
  await setOwnerLiveForTests(on);
  return { status: 200 };
};
const listIds = async (who, query = "") => new Set((await call(who, `/api/customers${query}`)).data.map((c) => c.id));

// a row the one-rep rule would refuse, written as if it were from before the rule (session_replication_role skips the triggers)
async function asBefore(sql, params) {
  const c = await pool.connect();
  try {
    await c.query("SET session_replication_role = replica");
    return await c.query(sql, params);
  } finally {
    await c.query("RESET session_replication_role").catch(() => {});
    c.release();
  }
}

test.before(async () => {
  await startTestServer();
  for (const role of ["admin", "ceo", "sales_director", "accountant", "operations_director"]) {
    users[role] = await createUser(role, { name: `ITOWN ${role} ${stamp}` });
    cookies[role] = await loginAs(users[role].email);
  }
  for (const k of ["repA", "repB"]) {
    users[k] = await createUser("sales_manager", { name: `ITOWN ${k} ${stamp}` });
    cookies[k] = await loginAs(users[k].email);
  }
  users.repOff = await createUser("sales_manager", { name: `ITOWN repOff ${stamp}` }); // a login that will be paused
  ({ channelId: ch.A, staffId: staff.repA } = await giveChannel(users.repA.id, CA));
  ({ channelId: ch.B, staffId: staff.repB } = await giveChannel(users.repB.id, CB));
  ({ channelId: ch.X } = await giveChannel(users.repA.id, CX));
  await pool.query("UPDATE sales_channels SET active = false WHERE id = $1", [ch.X]);
  const { rows: [n] } = await pool.query("INSERT INTO sales_channels (code, name, active, display_order) VALUES ($1, $1, true, 9501) RETURNING id", [CN]);
  ch.N = n.id;
  // each customer's assigned rep (the old field) deliberately differs from its rep by channel where it matters
  const make = async (k, channel, assigned, extra = {}) => {
    cust[k] = await createCustomer({ name: `ITOWN ${k} ${stamp}`, sales_channel: channel, created_by: users.admin.id, assigned_manager_id: assigned, ...extra });
  };
  await make("a", CA, users.repB.id, { erp_customer_id: erp("a") }); // by channel: rep A; assigned: rep B
  await make("b", CB, users.repA.id, { erp_customer_id: erp("b") }); // by channel: rep B; assigned: rep A
  await make("n", CN, users.repA.id); // channel without rep -> nobody
  await make("none", "", users.repA.id); // no channel -> nobody
  await make("x", CX, users.repA.id); // closed channel -> nobody
  await make("office", CB, users.repA.id); // an office: open to every rep either way, so never a change in the preview
  await make("dirN", CN, users.sales_director.id); // assigned to a director, channel without rep: nobody's list changes
  await make("dirA", CA, users.sales_director.id); // assigned to a director, channel of rep A: rep A gains it, nobody loses
  await pool.query("UPDATE customers SET checkin_for_all = true WHERE id = $1", [cust.office.id]);
  await pool.query(
    "INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, days_since_payment, synced_at) VALUES ($1, 'x', 50000, 0, now()), ($2, 'x', 70000, 0, now())",
    [erp("a"), erp("b")]
  );
});

test.after(async () => {
  await setLive(false).catch(() => {});
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = ANY($1)", [[erp("a"), erp("b")]]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = ANY($1)", [[erp("a"), erp("b")]]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [[erp("a"), erp("b")]]);
  await pool.query("DELETE FROM sales_channel_changes WHERE created_by = ANY($1)", [[users.admin.id, users.ceo.id]]);
  await pool.query("DELETE FROM sales_channels WHERE id = $1", [ch.N]);
  await cleanupAll();
  await stopTestServer();
});

// ---- the rule ----------------------------------------------------------------------------------------------------------------------
test("pure rules: own / reach per scope, change reasons, the preview grouped by rep", () => {
  const off = { all: false, live: false, userId: 7 };
  const on = { all: false, live: true, userId: 7, keys: new Set(["sm a"]) };
  assert.equal(ownsRow(off, { assigned_manager_id: 7, sales_channel: "SM B" }), true);
  assert.equal(ownsRow(on, { assigned_manager_id: 7, sales_channel: "SM B" }), false);
  assert.equal(ownsRow(on, { assigned_manager_id: 1, sales_channel: " sm  A " }), true, "channel text compared as channel_key");
  assert.equal(ownsRow(on, { assigned_manager_id: 1, sales_channel: "" }), false);
  assert.equal(reachesRow(on, { sales_channel: "", checkin_for_all: true }), true, "offices stay open");
  assert.equal(reachesRow({ all: true }, null), true);
  assert.equal(changeReason({ sales_channel: "A", now_id: 1, channel_rep_id: 1 }), null);
  assert.equal(changeReason({ sales_channel: " ", now_id: 1, channel_rep_id: null }), "no_channel");
  assert.equal(changeReason({ sales_channel: "A", now_id: 1, channel_rep_id: null }), "channel_without_rep");
  assert.equal(changeReason({ sales_channel: "A", now_id: null, channel_rep_id: 2 }), "other_rep");
  // only real changes of a sales rep's list (review 2026-12-24): an office, or a director on both sides, changes nothing
  assert.equal(changeReason({ sales_channel: "A", checkin_for_all: true, now_id: 1, channel_rep_id: 2 }), null, "office");
  assert.equal(changeReason({ sales_channel: "A", now_id: 9, now_role: "sales_director", channel_rep_id: null }), null, "director -> nobody");
  assert.equal(changeReason({ sales_channel: "", now_id: 9, now_role: "admin", channel_rep_id: null }), null, "admin -> nobody");
  assert.equal(changeReason({ sales_channel: "A", now_id: 1, channel_rep_id: 9, channel_rep_role: "sales_director" }), "management_channel");
  assert.equal(changeReason({ sales_channel: "A", now_id: 1, now_status: "paused", channel_rep_id: null }), null, "a paused login saw nothing");
  const p = buildPreview([
    { id: 1, name: "x", sales_channel: "A", now_id: 1, now_name: "One", channel_rep_id: 2, channel_rep_name: "Two" },
    { id: 2, name: "y", sales_channel: "", now_id: 1, now_name: "One", channel_rep_id: null },
    { id: 3, name: "z", sales_channel: "B", now_id: 2, now_name: "Two", channel_rep_id: 2, channel_rep_name: "Two" },
    { id: 4, name: "office", sales_channel: "B", checkin_for_all: true, now_id: 1, now_name: "One", channel_rep_id: 2, channel_rep_name: "Two" },
    { id: 5, name: "dir", sales_channel: "", now_id: 9, now_name: "Dir", now_role: "sales_director", channel_rep_id: null },
    { id: 6, name: "dir to rep", sales_channel: "A", now_id: 9, now_name: "Dir", now_role: "ceo", channel_rep_id: 2, channel_rep_name: "Two" },
  ]);
  assert.equal(p.total, 3);
  assert.deepEqual(p.reps.map((r) => [r.id, r.loses, r.gains]), [[1, 2, 0], [2, 0, 2], [null, 1, 1]], "the director is never listed as losing");
  // every group lists exactly what its loses / gains count (review of D1c1, 7): "dir to rep" leaves a CEO's book, so it is "nobody"'s loss
  const six = p.customers.find((c) => c.id === 6);
  assert.deepEqual([six.now_id, six.now_limited_id, six.next_limited_id], [9, null, 2]);
  for (const r of p.reps) {
    assert.equal(p.customers.filter((c) => c.now_limited_id === r.id).length, r.loses, `${r.name} loses`);
    assert.equal(p.customers.filter((c) => c.next_limited_id === r.id).length, r.gains, `${r.name} gains`);
  }
});

test("channel text: JavaScript sameChannelKey and SQL channel_key give the same key (no-break space, tab, CR/LF)", async () => {
  const samples = ["SM  YVN ", "sm\tyvn", " SM\r\nYVN\t", "SM\u00a0YVN", "\u00a0SM YVN", "SM YVN\u00a0", "SM \u00a0 YVN", "\tՍՄ  Երևան ", "", "   "];
  const { rows } = await pool.query("SELECT channel_key(v) AS k FROM unnest($1::text[]) WITH ORDINALITY AS t(v, i) ORDER BY i", [samples]);
  assert.deepEqual(rows.map((r) => r.k), samples.map(sameChannelKey));
  assert.equal(sameChannelKey("SM\u00a0YVN") === sameChannelKey("SM YVN"), false, "a no-break space is a character in both");
  assert.equal(sameChannelKey(" sm\t\tyvn\n"), "sm yvn");
});

test("ownerOn: the holder of the customer's channel that day; dated channel history and rep periods", async () => {
  assert.equal(await ownerOn(pool, cust.a.id), users.repA.id);
  assert.equal(await ownerOn(pool, cust.b.id), users.repB.id);
  assert.equal(await ownerOn(pool, cust.n.id), null, "channel without rep");
  assert.equal(await ownerOn(pool, cust.none.id), null, "no channel");
  assert.equal(await ownerOn(pool, cust.x.id), null, "closed channel");
  assert.deepEqual(await myChannelKeys(pool, users.repA.id), [CA.toLowerCase()], "the closed channel is nobody's");
  // a customer moved from CA to CB ten days ago: rep A before, rep B since
  const moved = await createCustomer({ name: `ITOWN moved ${stamp}`, sales_channel: CA, created_by: users.admin.id });
  await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '30 days', reason = 'opening' WHERE customer_id = $1", [moved.id]);
  await inTransaction((db) => setCustomerChannel(db, { customerId: moved.id, channelCode: CB, fromDate: day(-10), reason: "t", actor: users.admin }));
  assert.equal(await ownerOn(pool, moved.id, day(-11)), users.repA.id);
  assert.equal(await ownerOn(pool, moved.id, day(-10)), users.repB.id);
  // a channel given from one rep to the other: each owns it in their own period
  const CD = code("D");
  const { channelId } = await giveChannel(users.repA.id, CD, "2000-01-01", day(-6));
  await giveChannel(users.repB.id, CD, day(-5));
  const d = await createCustomer({ name: `ITOWN periods ${stamp}`, sales_channel: CD, created_by: users.admin.id });
  assert.equal(await ownerOn(pool, d.id, day(-6)), users.repA.id);
  assert.equal(await ownerOn(pool, d.id, day(-5)), users.repB.id);
  // the SQL and repOn give the same holder (one definition)
  assert.equal((await repOn(pool, CD, day(-6))).owner_user_id, users.repA.id);
  assert.equal((await repOn(pool, ` ${CD.toLowerCase()} `, today)).staff_id, staff.repB);
  assert.ok(channelId);
});

test("ownerOn: an inactive login or staff card owns nothing; an old overlap goes to the later-started rep", async () => {
  const CE = code("E");
  const { staffId } = await giveChannel(users.repOff.id, CE);
  const e = await createCustomer({ name: `ITOWN off ${stamp}`, sales_channel: CE, created_by: users.admin.id });
  assert.equal(await ownerOn(pool, e.id), users.repOff.id);
  await pool.query("UPDATE users SET status = 'paused' WHERE id = $1", [users.repOff.id]);
  assert.equal(await ownerOn(pool, e.id), null, "paused login: nobody");
  const held = await repOn(pool, CE, today);
  assert.equal(held.staff_id, staffId, "still the holder of the channel");
  assert.equal(held.owner_user_id, null, "but not an owner");
  await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [users.repOff.id]);
  await pool.query("UPDATE staff_members SET active = false WHERE id = $1", [staffId]);
  assert.equal(await ownerOn(pool, e.id), null, "inactive staff card: nobody");
  await pool.query("UPDATE staff_members SET active = true WHERE id = $1", [staffId]);
  // the staff card's own period (start_date / end_date), the same rule as team/channelOwners.js: outside it, nobody
  await pool.query("UPDATE staff_members SET end_date = $2::date WHERE id = $1", [staffId, day(-1)]);
  assert.equal(await ownerOn(pool, e.id), null, "left yesterday: nobody today");
  assert.equal(await ownerOn(pool, e.id, day(-1)), users.repOff.id, "still the owner on his last day");
  await pool.query("UPDATE staff_members SET end_date = NULL, start_date = $2::date WHERE id = $1", [staffId, day(1)]);
  assert.equal(await ownerOn(pool, e.id), null, "starts tomorrow: nobody today");
  await pool.query("UPDATE staff_members SET start_date = NULL WHERE id = $1", [staffId]);
  assert.equal(await ownerOn(pool, e.id), users.repOff.id);
  // a channel row with an empty channel text (from before the checks) holds no channel: no '' key, so no customer without a channel
  // could ever match it
  await asBefore("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, '  ', '2000-01-01')", [staffId]);
  const { rows: blank } = await pool.query("SELECT count(*)::int AS n FROM channel_holders_on($1::date) WHERE channel_key = ''", [today]);
  assert.equal(blank[0].n, 0);
  assert.equal(await ownerOn(pool, cust.none.id), null, "no channel: still nobody");
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = $1 AND channel_code = '  '", [staffId]);
  // two reps on one channel from before the one-rep rule: the later-started one
  const CO = code("O");
  await giveChannel(users.repA.id, CO, day(-30));
  await asBefore("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, $3::date)", [staff.repB, CO, day(-10)]);
  const o = await createCustomer({ name: `ITOWN overlap ${stamp}`, sales_channel: CO, created_by: users.admin.id });
  assert.equal(await ownerOn(pool, o.id, day(-20)), users.repA.id);
  assert.equal(await ownerOn(pool, o.id, today), users.repB.id);
  // these test channels stay out of the visibility tests below
  await pool.query("UPDATE customers SET closed_at = now() WHERE id = ANY($1)", [[e.id, o.id]]);
});

// ---- the preview and the switch ----------------------------------------------------------------------------------------------------
test("preview and switch: admin and CEO only; reasons and per-rep counts; ON refused until D1c4 (409), OFF always; on / off logged", async () => {
  for (const who of ["sales_director", "accountant", "repA", "operations_director"]) {
    assert.equal((await call(who, "/api/channels/owner-preview")).status, 403, who);
    assert.equal((await apiSwitch(true, who)).status, 403, who);
    assert.equal((await apiSwitch(false, who)).status, 403, who);
  }
  assert.equal((await apiSwitch("yes")).status, 400);
  const p = await call("ceo", "/api/channels/owner-preview");
  assert.equal(p.status, 200);
  assert.equal(p.data.live, false);
  assert.equal(p.data.ready, false, "the screen disables Switch on");
  const reason = (k) => p.data.customers.find((c) => c.id === cust[k].id)?.reason ?? null;
  assert.deepEqual(
    ["a", "b", "n", "none", "x", "office", "dirN", "dirA"].map(reason),
    ["other_rep", "other_rep", "channel_without_rep", "no_channel", "channel_without_rep", null, null, "other_rep"],
    "an office and a director's customer that nobody gains are not changes"
  );
  const a = p.data.customers.find((c) => c.id === cust.a.id);
  assert.deepEqual([a.now_id, a.channel_rep_id, a.channel_rep_name], [users.repB.id, users.repA.id, users.repA.name]);
  const repA = p.data.reps.find((r) => r.id === users.repA.id);
  assert.ok(repA.loses >= 4 && repA.gains >= 2, "rep A loses b, n, none, x and gains a, dirA");
  assert.ok(p.data.reps.some((r) => r.id === null && r.gains >= 3), "nobody gains the ownerless ones");
  assert.equal(p.data.reps.find((r) => r.id === users.sales_director.id), undefined, "the director loses nothing: he sees everyone");
  assert.ok(p.data.total >= 6);
  // the director's customer rep A gains is grouped under "nobody" -> rep A, as counted (review of D1c1, 7)
  const dirA = p.data.customers.find((c) => c.id === cust.dirA.id);
  assert.deepEqual([dirA.now_id, dirA.now_limited_id, dirA.next_limited_id], [users.sales_director.id, null, users.repA.id]);
  for (const r of p.data.reps) {
    assert.equal(p.data.customers.filter((c) => c.now_limited_id === r.id).length, r.loses, `${r.name} loses`);
    assert.equal(p.data.customers.filter((c) => c.next_limited_id === r.id).length, r.gains, `${r.name} gains`);
  }

  // ON through the API: not before D1c2-D1c4 ship
  assert.equal(OWNER_LIVE_READY, false);
  const refused = await apiSwitch(true, "ceo");
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "owner_live_not_ready");
  assert.equal(await ownerLive(), false, "nothing switched");
  const { rows: none } = await pool.query("SELECT count(*)::int AS n FROM sales_channel_changes WHERE kind = 'owner_live_on' AND created_by = ANY($1)", [[users.admin.id, users.ceo.id]]);
  assert.equal(none[0].n, 0, "nothing logged");
  // OFF always works (here: nothing to do)
  assert.deepEqual((await apiSwitch(false)).data, { live: false, changed: false });

  // the switch itself (what the API runs once D1c4 sets OWNER_LIVE_READY): logged with how many change
  assert.deepEqual(await inTransaction((db) => setOwnerLive(db, true, users.ceo)), { live: true, changed: true });
  assert.deepEqual(await inTransaction((db) => setOwnerLive(db, true, users.ceo)), { live: true, changed: false }, "again: nothing to do, nothing logged");
  assert.equal((await call("admin", "/api/channels/owner-preview")).data.live, true);
  const off = await apiSwitch(false);
  assert.equal(off.status, 200, "OFF through the API while it is on");
  assert.deepEqual(off.data, { live: false, changed: true });
  const { rows: log } = await pool.query(
    "SELECT kind, created_by, counts FROM sales_channel_changes WHERE kind IN ('owner_live_on', 'owner_live_off') AND created_by = ANY($1) ORDER BY id",
    [[users.admin.id, users.ceo.id]]
  );
  assert.deepEqual(log.map((r) => [r.kind, r.created_by]), [["owner_live_on", users.ceo.id], ["owner_live_off", users.admin.id]]);
  assert.ok(log[0].counts.changing >= 6, "how many changed is logged");
});

test("the kept switch value: a read that was on its way during a switch does not store the old value", async () => {
  await setLive(false);
  assert.equal(await ownerLive(), false);
  forgetOwnerLive();
  // a slow read: the query answers "off", but the switch goes on (and is forgotten) before the answer comes back
  let release;
  const gate = new Promise((r) => (release = r));
  const slowDb = { query: async (...args) => { const out = await pool.query(...args); await gate; return out; } };
  const pending = ownerLive(slowDb);
  await new Promise((r) => setTimeout(r, 20));
  await setLive(true);
  release();
  assert.equal(await pending, false, "that read itself answers what it read");
  assert.equal(await ownerLive(), true, "but it did not store it: the next read sees the switch");
  await setLive(false);
});

// ---- visibility: off = as before, on = by channel ------------------------------------------------------------------------------
test("switch off: nothing changes -- a rep sees his assigned customers and the offices", async () => {
  await setLive(false);
  const a = await listIds("repA");
  assert.deepEqual(["a", "b", "n", "none", "x", "office"].map((k) => a.has(cust[k].id)), [false, true, true, true, true, true]);
  assert.equal((await call("repA", `/api/customers/${cust.a.id}`)).status, 404);
  assert.equal((await call("repA", `/api/customers/${cust.b.id}`)).status, 200);
  const row = (await call("admin", `/api/customers?search=${encodeURIComponent(cust.a.name)}`)).data.find((c) => c.id === cust.a.id);
  assert.equal(row.assigned_manager_id, users.repB.id, "the list's rep is the assigned one");
});

test("switch on: a rep sees the customers of the channels he holds and the offices; ownerless ones only management", async () => {
  assert.equal((await setLive(true)).status, 200);
  const a = await listIds("repA");
  assert.deepEqual(["a", "b", "n", "none", "x", "office"].map((k) => a.has(cust[k].id)), [true, false, false, false, false, true]);
  const b = await listIds("repB");
  assert.deepEqual(["a", "b", "n", "none", "x", "office"].map((k) => b.has(cust[k].id)), [false, true, false, false, false, true]);
  // live twin of customersAssignments' "a sales_manager only ever sees their own book": asking for another rep's book changes nothing
  assert.ok(!(await listIds("repA", `?assigned_manager_id=${users.repB.id}`)).has(cust.b.id));
  for (const who of ["admin", "ceo", "sales_director", "accountant"]) {
    const all = await listIds(who);
    assert.ok(["a", "b", "n", "none", "x", "office"].every((k) => all.has(cust[k].id)), `${who} sees every customer`);
  }
  // the card: someone else's answers 404 (existence not revealed), an office 200
  assert.equal((await call("repA", `/api/customers/${cust.a.id}`)).status, 200);
  for (const k of ["b", "n", "none", "x"]) assert.equal((await call("repA", `/api/customers/${cust[k].id}`)).status, 404, k);
  const office = await call("repA", `/api/customers/${cust.office.id}`);
  assert.equal(office.status, 200);
  // the list's rep fields follow the channel, same names; a director's rep filter too
  const rows = (await call("admin", `/api/customers?search=${encodeURIComponent(`ITOWN`)}%20${stamp}`)).data;
  const rowA = rows.find((c) => c.id === cust.a.id);
  assert.equal(rowA?.assigned_manager_id, users.repA.id);
  assert.equal(rowA?.assigned_manager_name, users.repA.name);
  assert.equal(rows.find((c) => c.id === cust.n.id)?.assigned_manager_id, null, "ownerless: no rep");
  const filtered = await listIds("admin", `?assigned_manager_id=${users.repA.id}`);
  assert.ok(filtered.has(cust.a.id) && !filtered.has(cust.b.id) && filtered.has(cust.office.id));
});

test("switch on: map facts, debt flags, ERP data, debt balances follow the owner rule", async () => {
  const facts = (await call("repA", `/api/customers/map-facts?ids=${[cust.a.id, cust.b.id, cust.office.id].join(",")}`)).data;
  assert.ok(facts[cust.a.id] && !facts[cust.b.id] && facts[cust.office.id]);
  assert.equal(Number(facts[cust.a.id].erp_debt_amd), 50000);
  assert.equal(facts[cust.office.id].erp_debt_amd, null, "an office: reached, but its ERP data is not his");
  const flags = (await call("repA", "/api/customers/debt-flags")).data.map((f) => f.customer_id);
  assert.ok(flags.includes(cust.a.id) && !flags.includes(cust.b.id));
  const card = (await call("repA", `/api/customers/${cust.a.id}`)).data;
  assert.equal(Number(card.erp_debt_amd), 50000, "own customer by channel: ERP data shown");
  const debts = (await call("repA", "/api/debt-balances")).data;
  const debtIds = debts.rows.map((r) => r.internal_customer_id);
  assert.ok(debtIds.includes(cust.a.id) && !debtIds.includes(cust.b.id));
});

test("rep-scoped reports follow the owner rule: off = the assigned rep as before, on = by channel (review 2026-12-24)", async (t) => {
  // made-up money and litres for a (channel A, assigned B) and b (channel B, assigned A)
  const tag = `ITOWN-P-${stamp}`;
  const product = await createProduct({ name: `ITOWN oil ${stamp}`, unit: "1L" });
  await pool.query("UPDATE products SET erp_product_id = $2 WHERE id = $1", [product.id, tag]);
  await pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES
       ($1, $3, $5::date, $7, 3, 50000), ($2, $4, $5::date, $7, 5, 70000),
       ($1, $3 || '-m', (date_trunc('month', $6::date) - interval '1 month' + interval '2 days')::date, $7, 6, 0),
       ($2, $4 || '-m', (date_trunc('month', $6::date) - interval '1 month' + interval '2 days')::date, $7, 9, 0)`,
    [erp("a"), erp("b"), `${erp("a")}-o`, `${erp("b")}-o`, today, today, tag]
  );
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, $3::date, 1111), ($2, $3::date, 2222)", [erp("a"), erp("b"), today]);
  const has = (data, k) => JSON.stringify(data).includes(erp(k));
  // the ERP payments report is off for reps by default: an admin may give it to them (Settings > Reports), and then it must be scoped
  const { rows: [access] } = await pool.query("SELECT enabled FROM report_access WHERE report_key = 'erp_payments' AND role = 'sales_manager'");
  await pool.query("INSERT INTO report_access (report_key, role, enabled) VALUES ('erp_payments', 'sales_manager', true) ON CONFLICT (report_key, role) DO UPDATE SET enabled = true");
  t.after(async () => {
    if (access) await pool.query("UPDATE report_access SET enabled = $1 WHERE report_key = 'erp_payments' AND role = 'sales_manager'", [access.enabled]);
    else await pool.query("DELETE FROM report_access WHERE report_key = 'erp_payments' AND role = 'sales_manager'");
  });
  const reportsOf = async () => {
    const pay = await call("repA", `/api/reports/erp-payments?from=${today}&to=${today}`);
    const debt = await call("repA", "/api/reports/customer-debt");
    const unpaid = await call("repA", "/api/biz-reports/unpaid-invoices");
    for (const r of [pay, debt, unpaid]) assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 200));
    const volume = await buildVolumeReport({ query: { from: today, to: today, compare: "none", cq: `ITOWN-${stamp}` }, scopeUserId: users.repA.id });
    const market = await productMarket(product.id, { role: "sales_manager", scopeUserId: users.repA.id });
    const summary = await call("repA", "/api/dashboard/summary");
    return {
      payments: [has(pay.data, "a"), has(pay.data, "b")],
      debt: [has(debt.data, "a"), has(debt.data, "b")],
      unpaid: [has(unpaid.data, "a"), has(unpaid.data, "b")],
      litres: volume.totals.liters,
      monthly: market.sales.monthly_qty,
      total_customers: Number(summary.data.totals.total_customers),
    };
  };
  // the dashboard's "his customers" number, counted the same way by hand
  const handCount = async (cond, p) =>
    (await pool.query(`SELECT count(*)::int AS n FROM customers c WHERE ${NOT_NO_VISIT_CHANNEL_SQL} AND ${cond}`, p)).rows[0].n;

  await setLive(false);
  const off = await reportsOf();
  assert.deepEqual(off.payments, [false, true], "off: payments of his assigned customers (b), as before");
  assert.deepEqual(off.debt, [false, true]);
  assert.deepEqual(off.unpaid, [false, true]);
  assert.equal(off.litres, 5, "off: b's 5 L");
  assert.equal(off.monthly, 3, "off: b's 9 over 3 months");
  assert.equal(off.total_customers, await handCount("c.assigned_manager_id = $1", [users.repA.id]));

  await setLive(true);
  const on = await reportsOf();
  assert.deepEqual(on.payments, [true, false], "on: payments of his channel's customers (a), none of b's");
  assert.deepEqual(on.debt, [true, false]);
  assert.deepEqual(on.unpaid, [true, false]);
  assert.equal(on.litres, 3, "on: a's 3 L");
  assert.equal(on.monthly, 2, "on: a's 6 over 3 months");
  assert.equal(on.total_customers, await handCount("channel_key(c.sales_channel) = ANY(rep_channel_keys_on($1, $2::date))", [users.repA.id, today]));
  assert.notEqual(on.total_customers, off.total_customers, "the two rules really differ here");
  // management still sees both; the unpaid list names the rep by channel
  const all = await call("admin", "/api/biz-reports/unpaid-invoices");
  assert.ok(has(all.data, "a") && has(all.data, "b"));
  const rowA = all.data.rows.find((i) => i.erp_customer_id === erp("a"));
  assert.equal(rowA?.manager_name, users.repA.name);
  const director = await buildVolumeReport({ query: { from: today, to: today, compare: "none", cq: `ITOWN-${stamp}` } });
  assert.equal(director.totals.liters, 8);
});

test("switch on: the card and the debt statement name the rep by channel under the same fields; off as before", async () => {
  const cardOf = async (who, k) => (await call(who, `/api/customers/${cust[k].id}`)).data;
  await setLive(false);
  let card = await cardOf("admin", "a");
  assert.deepEqual([card.assigned_manager_id, card.assigned_manager_name], [users.repB.id, users.repB.name], "off: the assigned rep");
  let st = await statementCustomer(cust.a.id);
  assert.deepEqual([st.assigned_manager_id, st.rep_name], [users.repB.id, users.repB.name]);
  await setLive(true);
  card = await cardOf("admin", "a");
  assert.deepEqual([card.assigned_manager_id, card.assigned_manager_name], [users.repA.id, users.repA.name], "on: the rep by channel");
  assert.equal("owner_rep_id" in card, false, "no extra field");
  card = await cardOf("repA", "a");
  assert.equal(card.assigned_manager_id, users.repA.id, "the rep's own card: his (potential edit, task default follow it)");
  card = await cardOf("admin", "n");
  assert.deepEqual([card.assigned_manager_id, card.assigned_manager_name], [null, null], "channel without rep: nobody");
  st = await statementCustomer(cust.a.id);
  assert.deepEqual([st.assigned_manager_id, st.rep_name], [users.repA.id, users.repA.name], "the paper names the rep by channel");
  assert.equal((await statementCustomer(cust.n.id)).rep_name, null);
  assert.equal(await statementCustomer(99999999), null);
  // the route still guards it by the same rule: rep A's own customer by channel, not b
  assert.notEqual((await call("repA", `/api/customers/${cust.b.id}/debt-statement`)).status, 200);
});

test("switch on: customer social -- only the rep by channel edits, the card's maker no longer; a customer he does not reach is 404", async () => {
  // rep B made a card that is in rep A's channel
  const made = await createCustomer({ name: `ITOWN social ${stamp}`, sales_channel: CA, created_by: users.repB.id, assigned_manager_id: users.admin.id });
  await setLive(false);
  // off: the maker of a card that is another person's customer edited it before; since plan D1c4 (reach) he must reach the customer
  assert.equal((await call("repB", `/api/customer-social/${made.id}`, "PATCH", { instagram: "itown_off" })).status, 404, "off: he does not reach it");
  await setLive(true);
  const patch = await call("repB", `/api/customer-social/${made.id}`, "PATCH", { instagram: "itown_on" });
  assert.equal(patch.status, 404, "on: not his channel, so not reached");
  assert.equal((await call("repA", `/api/customer-social/${made.id}`, "PATCH", { instagram: "itown_a" })).status, 200, "the rep by channel");
  assert.equal((await call("repA", `/api/customer-social/${made.id}`)).data.can_edit, true);
  assert.equal((await call("admin", `/api/customer-social/${made.id}`, "PATCH", { instagram: "itown_admin" })).status, 200);
});

test("switch on: a worked day's planned customers count the owner ON THAT DAY", async () => {
  // a customer of channel A until yesterday, of channel B from today; rep A had it on his weekly rule for yesterday's weekday
  const moved = await createCustomer({ name: `ITOWN plan ${stamp}`, sales_channel: CA, created_by: users.admin.id, assigned_manager_id: users.repA.id });
  await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '30 days', reason = 'opening' WHERE customer_id = $1", [moved.id]);
  await inTransaction((db) => setCustomerChannel(db, { customerId: moved.id, channelCode: CB, fromDate: today, reason: "t", actor: users.admin }));
  const yesterday = day(-1);
  const dow = new Date(`${yesterday}T00:00:00Z`).getUTCDay();
  const { rows: [rule] } = await pool.query(
    "INSERT INTO visit_plan_rules (user_id, day_of_week, customer_ids, active, created_by) VALUES ($1, $2, $3, true, $4) RETURNING id",
    [users.repA.id, dow, [moved.id], users.admin.id]
  );
  try {
    await pool.query("DELETE FROM weekly_plan_days WHERE day = $1", [yesterday]);
    await setLive(true);
    const { plannedForUsers } = await import("../../src/field/plannedCustomers.js");
    const planned = await plannedForUsers([users.repA.id], yesterday, { today });
    assert.ok(planned.get(users.repA.id).ids.includes(moved.id), "yesterday it was still rep A's: it counts for his pay");
    assert.equal(await ownerOn(pool, moved.id), users.repB.id, "today it is rep B's");
  } finally {
    await pool.query("DELETE FROM visit_plan_rules WHERE id = $1", [rule.id]);
    await pool.query("DELETE FROM weekly_plan_days WHERE day = $1", [yesterday]);
  }
});

test("switch on: orders, documents, check-ins, files, shelf, social, returns", async () => {
  // an app order (KAD OS) of each customer, placed by nobody in the team
  const order = async (k) => {
    const { rows } = await pool.query(
      "INSERT INTO orders (customer_id, user_id, status, total_amd, placed_via_app) VALUES ($1, $2, 'delivered', 1000, true) RETURNING id",
      [cust[k].id, users.admin.id]
    );
    return trackOrder(rows[0].id);
  };
  const oa = await order("a");
  const ob = await order("b");
  const list = (await call("repA", "/api/orders")).data;
  const ids = (Array.isArray(list) ? list : list.orders ?? list.rows ?? []).map((o) => o.id);
  assert.ok(ids.includes(oa) && !ids.includes(ob), "a rep sees his customers' app orders");
  assert.equal((await call("repA", `/api/orders/${oa}`)).status, 200);
  assert.equal((await call("repA", `/api/orders/${ob}`)).status, 403);
  assert.equal((await call("repA", `/api/returns/order/${oa}/returnable`)).status, 200);
  assert.equal((await call("repA", `/api/returns/order/${ob}/returnable`)).status, 403);
  assert.equal((await call("repA", `/api/checkins/deliverable-orders?customer_id=${cust.a.id}`)).status, 200);
  assert.equal((await call("repA", `/api/checkins/deliverable-orders?customer_id=${cust.b.id}`)).status, 404);
  assert.equal((await call("repA", `/api/shelf/${cust.a.id}`)).status, 200);
  assert.equal((await call("repA", `/api/shelf/${cust.b.id}`)).status, 404);
  const social = await call("repA", `/api/customer-social/${cust.a.id}`);
  assert.equal(social.status, 200);
  assert.equal(social.data.can_edit, true, "his customer by channel");
  assert.equal((await call("repA", `/api/customer-social/${cust.b.id}`)).status, 404);
  // a document the office added on each customer: a rep sees his own customers' documents
  const { rows: files } = await pool.query(
    `INSERT INTO customer_files (customer_id, kind, file_path, mime, size_bytes, created_by)
     VALUES ($1, 'other', 'itown-a.jpg', 'image/jpeg', 10, $3), ($2, 'other', 'itown-b.jpg', 'image/jpeg', 10, $3) RETURNING id`,
    [cust.a.id, cust.b.id, users.admin.id]
  );
  try {
    assert.equal((await call("repA", `/api/files/customer/${cust.a.id}`)).data.length, 1);
    assert.equal((await call("repA", `/api/files/customer/${cust.b.id}`)).data.length, 0);
    await setLive(false);
    assert.equal((await call("repA", `/api/files/customer/${cust.a.id}`)).data.length, 0, "off: the assigned rule again");
    assert.equal((await call("repA", `/api/files/customer/${cust.b.id}`)).data.length, 1);
    assert.equal((await call("repA", `/api/orders/${oa}`)).status, 403);
  } finally {
    await pool.query("DELETE FROM customer_files WHERE id = ANY($1)", [files.map((f) => f.id)]);
    await setLive(true);
  }
});

test("switch on: a channel given to another rep from today (asked explicitly) moves what each one sees at once", async () => {
  // no "from" = tomorrow since D1c3 (ownerSnapshots.test.js); today only when the arranger picks it
  const give = await call("admin", `/api/channels/${ch.B}/give`, "POST", { staff_id: staff.repA, from: today });
  assert.equal(give.status, 201, JSON.stringify(give.data));
  assert.ok((await listIds("repA")).has(cust.b.id), "rep A now holds B");
  assert.ok(!(await listIds("repB")).has(cust.b.id), "rep B no longer does");
  assert.equal((await call("repB", `/api/customers/${cust.b.id}`)).status, 404);
  assert.equal(await ownerOn(pool, cust.b.id, day(-1)), users.repB.id, "yesterday it was still rep B's");
  // give it back for the tests below
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = $1 AND channel_code = $2", [staff.repA, CB]);
  await pool.query("UPDATE staff_assignments SET to_date = NULL WHERE staff_id = $1 AND channel_code = $2", [staff.repB, CB]);
  assert.ok((await listIds("repB")).has(cust.b.id));
});

test("new customer: when on, the channel he holds, never an old guess or a silent swap; channel_required / no_channel_held; off unchanged", async () => {
  const body = (channel) => ({ name: `ITOWN new ${channel} ${Date.now()}`, lat: 40.19, lng: 44.52, sales_channel: channel });
  const mine = await call("repA", "/api/customers/my-channels");
  assert.deepEqual(mine.data, { live: true, channels: [CA] });
  // the old guesses point elsewhere: a channel whose old owner field (sales_channels.manager_user_id) is rep A (review 2026-12-24: the
  // autofill rewrote the held channel from it, and the create was refused as "not your channel")
  const CG = code("G");
  const { rows: [g] } = await pool.query("INSERT INTO sales_channels (code, name, active, display_order, manager_user_id) VALUES ($1, $1, true, 9502, $2) RETURNING id", [CG, users.repA.id]);
  try {
    const ok = await call("repA", "/api/customers", "POST", body(CA));
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    trackCustomer(ok.data.id);
    assert.equal(ok.data.sales_channel, CA, "the held channel he chose stays");
    assert.ok((await listIds("repA")).has(ok.data.id), "his new customer stays on his list");
    // no channel sent: he holds exactly one, so that one
    const blank = await call("repA", "/api/customers", "POST", body(""));
    assert.equal(blank.status, 201, JSON.stringify(blank.data));
    trackCustomer(blank.data.id);
    assert.equal(blank.data.sales_channel, CA, "(none) -> his only channel");
    // ANOTHER channel sent: never silently replaced by his (review of D1c1, 6): he is asked, offered his one channel
    for (const sent of [CB, CG]) {
      const r = await call("repA", "/api/customers", "POST", body(sent));
      assert.equal(r.status, 400, `${sent}: ${JSON.stringify(r.data)}`);
      assert.equal(r.data.code, "channel_required");
      assert.deepEqual(r.data.channels, [CA]);
    }
    // holds no channel: nothing is guessed; a plain message of its own, not "choose" from an empty list (review of D1c1, 5)
    const lone = await createUser("sales_manager", { name: `ITOWN lone ${stamp}` });
    await pool.query("UPDATE sales_channels SET manager_user_id = $2 WHERE id = $1", [g.id, lone.id]);
    const loneCookie = await loginAs(lone.email);
    for (const sent of [CG, ""]) {
      const none = await apiRequest("/api/customers", { method: "POST", cookie: loneCookie, body: body(sent) });
      assert.equal(none.status, 400);
      assert.equal(none.data.code, "no_channel_held");
      assert.equal(none.data.error, "You hold no sales channel. Ask your director to give you one.");
      assert.deepEqual(none.data.channels, []);
    }
    // holds two: the chosen one if his, else he is asked with both
    const CY = code("Y");
    const CZ = code("Z");
    await giveChannel(lone.id, CY);
    await giveChannel(lone.id, CZ);
    const two = await apiRequest("/api/customers", { method: "POST", cookie: loneCookie, body: body(CB) });
    assert.equal(two.status, 400);
    assert.equal(two.data.code, "channel_required");
    assert.deepEqual([...two.data.channels].sort(), [CY, CZ].sort());
    const chosen = await apiRequest("/api/customers", { method: "POST", cookie: loneCookie, body: body(CZ.toLowerCase()) });
    assert.equal(chosen.status, 201, JSON.stringify(chosen.data));
    trackCustomer(chosen.data.id);
  } finally {
    await pool.query("DELETE FROM sales_channels WHERE id = $1", [g.id]);
  }
  const director = await call("sales_director", "/api/customers", "POST", body(CN));
  assert.equal(director.status, 201, "management: any channel");
  trackCustomer(director.data.id);
  await setLive(false);
  const offOk = await call("repA", "/api/customers", "POST", body(CB));
  assert.equal(offOk.status, 201, "off: as before");
  trackCustomer(offOk.data.id);
  assert.equal((await call("repA", "/api/customers/my-channels")).data.live, false);
  forgetOwnerLive();
});

// The readers main added while this step was parked (plan X1-X5c: the app's own data once the Excel stopped) follow the same switch: off =
// the assigned rep exactly as before, on = by channel. sa: channel A, assigned rep B; sb: channel B, assigned rep A; the office (channel
// B, assigned rep A): reached by every rep, its money only by its owner. None has an Excel row: a delivered app order after the stop makes
// the debt, a rep payment the payment history.
test("Excel stopped: the app-data readers (card, list, app orders paid, Payments report, customer debt) follow the owner rule", async (t) => {
  const STOP_AT = "2026-12-11T06:00:00Z";
  const setStopped = async (on) => {
    if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = '2026-12-09', excel_stopped_set_at = $1 WHERE id = 1", [STOP_AT]);
    else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
    forgetExcelStopped();
    forgetAppSaleLines();
  };
  const { rows: [access] } = await pool.query("SELECT enabled FROM report_access WHERE report_key = 'erp_payments' AND role = 'sales_manager'");
  await pool.query("INSERT INTO report_access (report_key, role, enabled) VALUES ('erp_payments', 'sales_manager', true) ON CONFLICT (report_key, role) DO UPDATE SET enabled = true");
  t.after(async () => {
    await setStopped(false);
    await setLive(false);
    if (access) await pool.query("UPDATE report_access SET enabled = $1 WHERE report_key = 'erp_payments' AND role = 'sales_manager'", [access.enabled]);
    else await pool.query("DELETE FROM report_access WHERE report_key = 'erp_payments' AND role = 'sales_manager'");
  });
  const sa = await createCustomer({ name: `ITOWN sa ${stamp}`, sales_channel: CA, created_by: users.admin.id, assigned_manager_id: users.repB.id });
  const sb = await createCustomer({ name: `ITOWN sb ${stamp}`, sales_channel: CB, created_by: users.admin.id, assigned_manager_id: users.repA.id });
  const deliveredDay = "2026-12-20";
  let n = 0;
  for (const [cu, total] of [[sa, 31000], [sb, 37000], [cust.office, 41000]]) {
    const { rows: [o] } = await pool.query(
      `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, created_at, updated_at)
       VALUES ($1, $2, 'delivered', $3, $4, $5::timestamptz - interval '1 day', $5::timestamptz) RETURNING id`,
      [cu.id, users.admin.id, total, `ITOWN-S-${stamp}-${(n += 1)}`, `${deliveredDay}T12:00:00+04:00`]
    );
    trackOrder(o.id);
    await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'on_the_way', 'delivered', $2)", [o.id, `${deliveredDay}T12:00:00+04:00`]);
    const { rows: [p] } = await pool.query(
      `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
       VALUES ($1, $2, 1000, $3, $4, 'ITOWN admin', 'pending', $4, $4) RETURNING id`,
      [cu.id, cu.name, `${deliveredDay}T13:00:00+04:00`, users.admin.id]
    );
    trackPayment(p.id);
  }
  await setStopped(true);

  const readersOf = async () => {
    const list = (await call("repA", "/api/customers?include_debt=1&include_payment=1")).data;
    const row = (cu) => list.find((r) => r.id === cu.id);
    const card = async (cu) => {
      const r = await call("repA", `/api/customers/${cu.id}`);
      return r.status === 200 ? Boolean(r.data.live_debt) : r.status;
    };
    const appPaid = async (cu) => (await call("repA", `/api/customers/${cu.id}/app-orders-paid`)).data.live != null;
    const pay = await call("repA", `/api/reports/erp-payments?from=${deliveredDay}&to=${deliveredDay}`);
    const debt = await call("repA", "/api/reports/customer-debt");
    assert.equal(pay.status, 200, JSON.stringify(pay.data).slice(0, 200));
    assert.equal(pay.data.from_app, true, "the Payments report from the app (Excel stopped)");
    assert.equal(debt.status, 200, JSON.stringify(debt.data).slice(0, 200));
    const payIds = new Set(pay.data.rows.map((r) => r.customer_id));
    const debtIds = new Set(debt.data.customers.map((r) => r.customer_id));
    return {
      listed: [Boolean(row(sa)), Boolean(row(sb)), Boolean(row(cust.office))],
      officeDebt: row(cust.office)?.debt_amd ?? null,
      officeAppPaid: await appPaid(cust.office),
      card: [await card(sa), await card(sb), await card(cust.office)],
      payments: [payIds.has(sa.id), payIds.has(sb.id), payIds.has(cust.office.id)],
      debt: [debtIds.has(sa.id), debtIds.has(sb.id), debtIds.has(cust.office.id)],
    };
  };

  await setLive(false);
  const off = await readersOf();
  assert.deepEqual(off.listed, [false, true, true], "off: his assigned customers and the office");
  assert.equal(off.officeDebt, 40000, "off: the office is his assigned customer: its live debt (41,000 delivered - 1,000 paid) is shown");
  assert.equal(off.officeAppPaid, true);
  assert.deepEqual(off.card, [404, true, true], "off: the card's live debt on his assigned customers");
  assert.deepEqual(off.payments, [false, true, true], "off: Payments report = his assigned customers, as before");
  assert.deepEqual(off.debt, [false, true, true], "off: customer debt (no Excel row) = his assigned customers");

  await setLive(true);
  const on = await readersOf();
  assert.deepEqual(on.listed, [true, false, true], "on: his channel's customers and the office");
  assert.equal(on.officeDebt, null, "on: the office is reached but not his: no debt");
  assert.equal(on.officeAppPaid, false);
  assert.deepEqual(on.card, [true, 404, false], "on: live debt on his channel's customer only");
  assert.deepEqual(on.payments, [true, false, false], "on: Payments report = his channel's customers");
  assert.deepEqual(on.debt, [true, false, false], "on: customer debt = his channel's customers");
});
