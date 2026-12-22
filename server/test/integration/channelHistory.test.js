// Plan D1a (docs/data-simplification-plan.md Phase D; owner decisions 2026-12-22): a customer's sales channel by date, one rep per channel
// per period, and the "To sort out" list. Made-up names and codes only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackCustomer } from "./helpers.js";
import { pool, inTransaction } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { setCustomerChannel, channelOn, channelPeriods, repOn } from "../../src/customers/channelHistory.js";
import { channelBlockers, rowBlockers } from "../../src/team/staffAssignments.js";
import { fromDateProblem, sameChannelKey } from "../../src/customers/channelHistoryRules.js";

const stamp = `${Date.now()}${process.pid}`.slice(-9);
const A = `ITD1A A${stamp}`;
const B = `ITD1A B${stamp}`;
const C = `ITD1A C${stamp}`;
const X = `ITD1A X${stamp}`; // switched off
const CODES = [A, B, C, X];
const today = yerevanToday();
const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const erp = (k) => `ITD1A-${stamp}-${k}`;
const ERP_IDS = ["xa", "xb", "xu", "xn", "xs", "rq"].map(erp);

let cookies = {};
const users = {};
const people = {};
const call = (who, p, method = "GET", body) => apiRequest(p, { method, cookie: cookies[who], body });
const periods = async (id) => (await channelPeriods(pool, id)).map((r) => [r.channel_code, r.from_date, r.to_date]);
const salesChannelOf = async (id) => (await pool.query("SELECT sales_channel FROM customers WHERE id = $1", [id])).rows[0].sales_channel;
// the card (and its history) as if made days ago: a change today is then a real move, not a same-day correction of a new card
const age = async (id) => {
  await pool.query("UPDATE customers SET created_at = now() - interval '3 days' WHERE id = $1", [id]);
  await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '3 days' WHERE customer_id = $1", [id]);
};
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
  for (const role of ["admin", "ceo", "sales_director", "sales_manager", "accountant"]) {
    users[role] = await createUser(role, { name: `ITD1A ${role} ${stamp}` });
    cookies[role] = await loginAs(users[role].email);
  }
  await pool.query(
    "INSERT INTO sales_channels (code, name, display_order, active) VALUES ($1, $1, 9101, true), ($2, $2, 9102, true), ($3, $3, 9103, true), ($4, $4, 9104, false)",
    CODES
  );
  for (const k of ["one", "two"]) {
    const made = await call("admin", "/api/staff/people", "POST", { name: `ITD1A Rep ${k} ${stamp}`, position: `ITD1A ${k}`, kind: "rep", start_date: "2025-01-01" });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    people[k] = made.data.id;
  }
});

test.after(async () => {
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = ANY($1)", [Object.values(people)]);
  await pool.query("DELETE FROM staff_members WHERE id = ANY($1)", [Object.values(people)]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [ERP_IDS]);
  await pool.query("DELETE FROM customer_edit_requests WHERE customer_id IN (SELECT id FROM customers WHERE name LIKE $1)", [`ITD1A%${stamp}%`]);
  await cleanupAll();
  await pool.query("DELETE FROM sales_channels WHERE code = ANY($1)", [CODES]);
  await stopTestServer();
});

test("rules: a change starts on a real day, never in the future; channels compare as a person reads them", () => {
  assert.equal(fromDateProblem(today, today), null);
  assert.equal(fromDateProblem("2026-02-31", today), "bad_date");
  assert.equal(fromDateProblem(day(1), today), "future_date");
  assert.equal(fromDateProblem("2025-01-01", today), null, "the past is the caller's right to check (D1b)");
  assert.equal(sameChannelKey("  sm   YVN "), "sm yvn");
  assert.equal(sameChannelKey("SM YVN "), sameChannelKey("sm  yvn"));
  assert.equal(sameChannelKey("SM\tYVN"), "sm yvn");
});

test("one comparison rule: the database's channel_key = sameChannelKey", async () => {
  for (const v of ["SM YVN ", "sm  yvn", " Sm\tYvn", "SM YVN", "", null]) {
    assert.equal((await pool.query("SELECT channel_key($1) AS k", [v])).rows[0].k, sameChannelKey(v), JSON.stringify(v));
  }
});

test("backfill: one open row from the opening day per customer with a channel, the value exactly as stored", async () => {
  const sql = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../migrations/263_customer_channel_history.sql"), "utf8");
  const backfill = sql.match(/INSERT INTO customer_channel_history \(customer_id, channel_code, from_date, reason\)\nSELECT[\s\S]*?;/)[0];
  // customers as they were before migration 263: no history at all
  const raw = ` itd1a raw  ${stamp}`;
  const { rows } = await asBefore(
    `INSERT INTO customers (name, sales_channel, lat, lng, created_by) VALUES ($1, $2, 40.18, 44.51, $4), ($3, '  ', 40.18, 44.51, $4) RETURNING id`,
    [`ITD1A bf1 ${stamp}`, raw, `ITD1A bf2 ${stamp}`, users.admin.id]
  );
  rows.forEach((r) => trackCustomer(r.id));
  assert.deepEqual(await periods(rows[0].id), []);
  await pool.query(backfill);
  assert.deepEqual(await periods(rows[0].id), [[raw, "2000-01-01", null]], "free text kept as it is (the To sort out list shows it)");
  assert.deepEqual(await periods(rows[1].id), [], "no channel, no row");
  assert.equal((await pool.query("SELECT reason FROM customer_channel_history WHERE customer_id = $1", [rows[0].id])).rows[0].reason, "opening");
  // a backfilled row is made on the deploy day: a change that day is still a move from today, never a rewrite of the whole past
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [rows[0].id, A]);
  assert.deepEqual(await periods(rows[0].id), [[raw, "2000-01-01", day(-1)], [A, today, null]]);
  // in the whole database: today's history = customers.sales_channel, at most one open row each (the unique index)
  const { rows: drift } = await pool.query(
    `SELECT id FROM customers WHERE customer_channel_on(id, $1::date) IS DISTINCT FROM (CASE WHEN btrim(COALESCE(sales_channel, '')) = '' THEN NULL ELSE sales_channel END)`,
    [today]
  );
  assert.deepEqual(drift, []);
});

test("setCustomerChannel: today, backdated (later periods replaced), merged, refused in the future; sales_channel follows today", async () => {
  const cu = await createCustomer({ name: `ITD1A set ${stamp}`, sales_channel: A, created_by: users.admin.id });
  assert.deepEqual(await periods(cu.id), [[A, "2000-01-01", null]], "a new customer's first channel covers the past");
  await age(cu.id);
  const set = (code, from, reason = "test") => inTransaction((db) => setCustomerChannel(db, { customerId: cu.id, channelCode: code, fromDate: from, reason, actor: users.admin }));

  assert.deepEqual(await set(B, today), { changed: true, channel: B });
  assert.deepEqual(await periods(cu.id), [[A, "2000-01-01", day(-1)], [B, today, null]]);
  assert.equal(await salesChannelOf(cu.id), B);
  // "this customer moved on the ..." : everything from that day on is C
  assert.deepEqual(await set(C, day(-10)), { changed: true, channel: C });
  assert.deepEqual(await periods(cu.id), [[A, "2000-01-01", day(-11)], [C, day(-10), null]]);
  assert.equal(await salesChannelOf(cu.id), C);
  // back to A from 5 days ago: C keeps only its first days
  await set(A, day(-5));
  assert.deepEqual(await periods(cu.id), [[A, "2000-01-01", day(-11)], [C, day(-10), day(-6)], [A, day(-5), null]]);
  assert.equal(await channelOn(pool, cu.id, day(-11)), A, "the day before a change");
  assert.equal(await channelOn(pool, cu.id, day(-10)), C, "the day of the change");
  assert.equal(await channelOn(pool, cu.id, day(-6)), C);
  assert.equal(await channelOn(pool, cu.id, day(-5)), A, "after it");
  assert.equal((await pool.query("SELECT customer_channel_on($1, $2::date) AS c", [cu.id, day(-7)])).rows[0].c, C, "the SQL function for the reports");
  assert.equal(await channelOn(pool, cu.id, "1999-12-31"), null, "before the opening day");
  // A from further back: one period again, nothing left of C
  await set(A, day(-20));
  assert.deepEqual(await periods(cu.id), [[A, "2000-01-01", null]]);
  assert.deepEqual(await set(A, day(-3)), { changed: false, channel: A }, "already so: nothing written");
  assert.deepEqual(await set(B, day(1)), { error: "future_date" });
  assert.deepEqual(await set(B, "2026-13-01"), { error: "bad_date" });
  assert.deepEqual(await inTransaction((db) => setCustomerChannel(db, { customerId: 0, channelCode: B, actor: users.admin })), { error: "not_found" });
  // no channel from today
  await set(null, today);
  assert.deepEqual(await periods(cu.id), [[A, "2000-01-01", day(-1)]]);
  assert.equal(await salesChannelOf(cu.id), null);
  // never two open rows, never an overlap (the database refuses both)
  await assert.rejects(pool.query("INSERT INTO customer_channel_history (customer_id, channel_code, from_date) VALUES ($1, $2, $3)", [cu.id, B, day(-30)]), { code: "KD002" });
  // the log keeps every change with its reason and who did it
  const { rows: log } = await pool.query("SELECT old_channel, new_channel, from_date::text AS from_date, reason, created_by FROM customer_channel_log WHERE customer_id = $1 ORDER BY id", [cu.id]);
  assert.deepEqual(log.map((l) => [l.old_channel, l.new_channel, l.from_date]), [
    [null, A, "2000-01-01"], [A, B, today], [A, C, day(-10)], [C, A, day(-5)], [A, A, day(-20)], [A, null, today],
  ]);
  assert.equal(log[0].reason, "created");
  assert.equal(log[0].created_by, users.admin.id, "the creator, from the customer row");
  assert.ok(log.slice(1).every((l) => l.reason === "test" && l.created_by === users.admin.id));
});

test("today's writers keep the history in step: create, edit, edit-request approval, raw SQL", async () => {
  const made = await call("admin", "/api/customers", "POST", { name: `ITD1A post ${stamp}`, lat: 40.302, lng: 44.602, region: "Kotayk", subregion: "Abovyan", sales_channel: A });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  trackCustomer(made.data.id);
  const id = made.data.id;
  assert.deepEqual(await periods(id), [[A, "2000-01-01", null]]);
  const patched = await call("admin", `/api/customers/${id}`, "PATCH", { sales_channel: B });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  // review item 1: corrected the day the card was made -> the corrected channel for the whole past, as if made with it
  assert.deepEqual(await periods(id), [[B, "2000-01-01", null]]);
  const { rows: fixLog } = await pool.query("SELECT old_channel, new_channel, from_date::text AS d FROM customer_channel_log WHERE customer_id = $1 ORDER BY id", [id]);
  assert.deepEqual(fixLog.map((l) => [l.old_channel, l.new_channel, l.d]), [[null, A, "2000-01-01"], [A, B, "2000-01-01"]], "the correction is still logged");
  await age(id);
  // a rep proposes C, the sales director approves
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [id, users.sales_manager.id]);
  const asked = await call("sales_manager", "/api/edit-requests", "POST", { customer_id: id, changes: { sales_channel: C } });
  assert.equal(asked.status, 201, JSON.stringify(asked.data));
  const ok = await call("sales_director", `/api/edit-requests/${asked.data.id}`, "PATCH", { action: "approve" });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(await salesChannelOf(id), C);
  assert.deepEqual(await periods(id), [[B, "2000-01-01", day(-1)], [C, today, null]], "an older card: a move from today");
  // any other writer (raw SQL) is caught by the trigger too
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [id, B]);
  assert.deepEqual(await periods(id), [[B, "2000-01-01", null]], "back to the channel of yesterday: one period again");
  // who did it (migration 264, Codex review of #820): the edit logs its user, the approval logs the approver, raw SQL logs nobody
  const { rows: who } = await pool.query("SELECT new_channel, created_by FROM customer_channel_log WHERE customer_id = $1 ORDER BY id", [id]);
  assert.deepEqual(who.map((l) => [l.new_channel, l.created_by]), [[A, users.admin.id], [B, users.admin.id], [C, users.sales_director.id], [B, null]]);
  // a later plain write logs no actor (set_config(..., true) ends with its transaction; checked by hand in psql: an autocommit
  // set_config then current_setting on the same connection gives '', which migration 264 reads as no actor)
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [id, C]);
  const { rows: last } = await pool.query("SELECT created_by FROM customer_channel_log WHERE customer_id = $1 ORDER BY id DESC LIMIT 1", [id]);
  assert.equal(last[0].created_by, null);
});

test("a new card's first channel corrected the same day: the same past whether it was made with a channel or without", async () => {
  const withA = await createCustomer({ name: `ITD1A fixA ${stamp}`, sales_channel: A, created_by: users.admin.id });
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [withA.id, B]);
  const without = await createCustomer({ name: `ITD1A fixN ${stamp}`, sales_channel: "", created_by: users.admin.id });
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [without.id, B]);
  assert.deepEqual(await periods(withA.id), [[B, "2000-01-01", null]]);
  assert.deepEqual(await periods(without.id), [[B, "2000-01-01", null]], "both read B for every older document");
  // cleared the same day: no channel at all, as a card made without one
  await pool.query("UPDATE customers SET sales_channel = NULL WHERE id = $1", [withA.id]);
  assert.deepEqual(await periods(withA.id), []);
  // an old card whose history row was made today (its first channel, given today) is corrected the same way
  const old = await createCustomer({ name: `ITD1A fixOld ${stamp}`, sales_channel: "", created_by: users.admin.id });
  await pool.query("UPDATE customers SET created_at = now() - interval '30 days' WHERE id = $1", [old.id]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [old.id, A]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [old.id, C]);
  assert.deepEqual(await periods(old.id), [[C, "2000-01-01", null]]);
  // the next day it is a move: made (and given its channel) yesterday
  const made = await createCustomer({ name: `ITD1A fixY ${stamp}`, sales_channel: A, created_by: users.admin.id });
  await pool.query("UPDATE customers SET created_at = now() - interval '1 day' WHERE id = $1", [made.id]);
  await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '1 day' WHERE customer_id = $1", [made.id]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [made.id, B]);
  assert.deepEqual(await periods(made.id), [[A, "2000-01-01", day(-1)], [B, today, null]]);
  // a backdated change (D1b) is never a same-day correction
  const back = await createCustomer({ name: `ITD1A fixBack ${stamp}`, sales_channel: A, created_by: users.admin.id });
  await inTransaction((db) => setCustomerChannel(db, { customerId: back.id, channelCode: B, fromDate: day(-2), reason: "t", actor: users.admin }));
  assert.deepEqual(await periods(back.id), [[A, "2000-01-01", day(-3)], [B, day(-2), null]]);
});

test("one rep per channel: a second rep on the same days is refused (share too); move works; an old overlap can only shrink", async () => {
  const give = (k, body) => call("admin", `/api/staff/people/${people[k]}/assignments`, "POST", body);
  const rows = async (k) => (await call("admin", `/api/staff/people/${people[k]}/assignments`)).data.rows;
  assert.equal((await give("one", { channel_code: A, from_date: "2026-01-01" })).status, 201);
  const asked = await give("two", { channel_code: A, from_date: "2026-06-01" });
  assert.equal(asked.status, 409);
  assert.equal(asked.data.code, "taken", "asked first, as before");
  const shared = await give("two", { channel_code: A, from_date: "2026-06-01", mode: "share" });
  assert.equal(shared.status, 409);
  assert.equal(shared.data.code, "one_rep_per_channel");
  assert.match(shared.data.error, /One rep per channel/);
  assert.ok(shared.data.taken.some((t) => t.staff_id === people.one && Number.isInteger(t.id) && t.inactive === false && t.from_date === "2026-01-01"),
    "the row in the way, with its id: the screen offers to end it");
  assert.deepEqual(await rows("two"), [], "nothing written");
  // the database refuses it whoever writes
  await assert.rejects(pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2026-07-01')", [people.two, ` ${A.toLowerCase()} `]), { code: "KD001" });
  // one comparison rule: 'X ' and 'x  ' with double inner spaces are the same channel for the trigger, the JS check and repOn
  const spaced = `${A.toLowerCase().replace(" ", "  ")} `;
  await assert.rejects(pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2026-07-01')", [people.two, spaced]), { code: "KD001" });
  assert.equal((await repOn(pool, spaced, "2026-03-01")).staff_id, people.one);
  // the rows the database refusal is explained with (the route reads them again after a KD001)
  assert.deepEqual((await channelBlockers(pool, { channel: spaced, from: "2026-07-01", exceptStaff: people.two })).map((r) => [r.staff_id, r.from_date]), [[people.one, "2026-01-01"]]);
  assert.equal((await give("two", { channel_code: A, from_date: "2026-06-01", mode: "move" })).status, 201);
  assert.deepEqual((await rows("one")).map((r) => [r.from_date, r.to_date]), [["2026-01-01", "2026-05-31"]], "the previous rep's period ends the day before");
  assert.equal((await repOn(pool, A, "2026-05-31")).staff_id, people.one);
  assert.equal((await repOn(pool, A, "2026-06-01")).staff_id, people.two);
  assert.equal(await repOn(pool, A, "2025-12-31"), null);
  // lengthening rep one's ended row into rep two's days: asked, and "share" refused
  const oneRow = (await rows("one"))[0];
  assert.equal((await call("admin", `/api/staff/assignments/${oneRow.id}`, "PUT", { to_date: "2026-06-10", mode: "share" })).data.code, "one_rep_per_channel");
  await assert.rejects(pool.query("UPDATE staff_assignments SET to_date = '2026-06-10' WHERE id = $1", [oneRow.id]), { code: "KD001" });
  // an overlap from before the rule stays, may be shortened or ended, never made longer
  const { rows: [old] } = await asBefore("INSERT INTO staff_assignments (staff_id, channel_code, from_date, to_date) VALUES ($1, $2, '2026-07-01', '2026-07-31') RETURNING id", [people.one, A]);
  assert.equal((await call("admin", `/api/staff/assignments/${old.id}`, "PUT", { to_date: "2026-07-10" })).status, 200, "shortening an old overlap works");
  await pool.query("UPDATE staff_assignments SET created_by = $2 WHERE id = $1", [old.id, users.admin.id]); // no day added: allowed
  await assert.rejects(pool.query("UPDATE staff_assignments SET to_date = '2026-07-20' WHERE id = $1", [old.id]), { code: "KD001" });
  await assert.rejects(pool.query("UPDATE staff_assignments SET from_date = '2026-06-20' WHERE id = $1", [old.id]), { code: "KD001" });
  const longer = await call("admin", `/api/staff/assignments/${old.id}`, "PUT", { to_date: "2026-07-20", mode: "share" });
  assert.equal(longer.status, 409);
  assert.equal(longer.data.code, "one_rep_per_channel");
  assert.ok(longer.data.taken.some((t) => t.staff_id === people.two && Number.isInteger(t.id)));
  assert.ok((await rowBlockers(pool, old.id, "2026-07-20")).some((r) => r.staff_id === people.two));
  // the way out the screen offers: end the row in the way the day before (one tap, the usual row change), then give again
  assert.equal((await give("one", { channel_code: C, from_date: "2026-01-01" })).status, 201);
  const blocked = await give("two", { channel_code: C, from_date: "2026-06-01", mode: "share" });
  assert.equal(blocked.data.code, "one_rep_per_channel");
  const [inWay] = blocked.data.taken;
  assert.equal((await call("admin", `/api/staff/assignments/${inWay.id}`, "PUT", { to_date: "2026-05-31" })).status, 200);
  assert.equal((await give("two", { channel_code: C, from_date: "2026-06-01" })).status, 201);
  assert.deepEqual([(await repOn(pool, C, "2026-05-31")).staff_id, (await repOn(pool, C, "2026-06-01")).staff_id], [people.one, people.two]);
  // a single client may still be counted for both until D1e moves those rows into a channel
  const cl = await createCustomer({ name: `ITD1A client ${stamp}`, sales_channel: B, created_by: users.admin.id, erp_customer_id: erp("xs") });
  assert.equal((await give("one", { erp_customer_id: cl.erp_customer_id, from_date: "2026-03-01" })).status, 201);
  assert.equal((await give("two", { erp_customer_id: cl.erp_customer_id, from_date: "2026-04-01", mode: "share" })).status, 201);
});

test("To sort out: overlaps, client rows, customers without a channel, app vs Excel -- with counts; take Excel's", async () => {
  const noCh = await createCustomer({ name: `ITD1A none ${stamp}`, sales_channel: "", created_by: users.admin.id, erp_customer_id: erp("xn") });
  const variant = await createCustomer({ name: `ITD1A variant ${stamp}`, sales_channel: ` ${A.toLowerCase()}  `, created_by: users.admin.id });
  const off = await createCustomer({ name: `ITD1A off ${stamp}`, sales_channel: X, created_by: users.admin.id });
  const xa = await createCustomer({ name: `ITD1A excel a ${stamp}`, sales_channel: A, created_by: users.admin.id, erp_customer_id: erp("xa") });
  const xb = await createCustomer({ name: `ITD1A excel same ${stamp}`, sales_channel: B, created_by: users.admin.id, erp_customer_id: erp("xb") });
  const xu = await createCustomer({ name: `ITD1A excel unknown ${stamp}`, sales_channel: B, created_by: users.sales_manager.id, erp_customer_id: erp("xu") });
  await pool.query(
    "INSERT INTO erp_customer_data (erp_customer_id, customer_name, assigned_sales_rep, debt_amd) VALUES ($1, 'x', $2, 1000), ($3, 'x', $4, 0), ($5, 'x', 'No Such Channel', 0)",
    [erp("xa"), `  ${B.toUpperCase()} `, erp("xb"), B.toLowerCase(), erp("xu")]
  );
  const list = await call("sales_director", "/api/channel-sort-out");
  assert.equal(list.status, 200);
  const { overlaps, clients, no_channel, excel } = list.data;
  for (const g of [overlaps, clients, no_channel, excel]) assert.ok(Number.isInteger(g.count) && g.count >= g.rows.length);
  const ov = overlaps.rows.find((o) => o.channel === A);
  assert.ok(ov, "the old overlap of the previous test");
  assert.deepEqual([ov.from_date, ov.to_date], ["2026-07-01", "2026-07-10"]);
  assert.deepEqual(ov.reps.map((r) => r.staff_id).sort(), [people.one, people.two].sort());
  const cl = clients.rows.filter((c) => c.erp_customer_id === erp("xs"));
  assert.equal(cl.length, 2);
  assert.ok(cl.every((c) => c.customer_name === `ITD1A client ${stamp}` && c.sales_channel === B));
  const nc = (id) => no_channel.rows.find((r) => r.id === id);
  assert.equal(nc(noCh.id).problem, "none");
  assert.equal(nc(variant.id).problem, "unknown");
  assert.equal(nc(variant.id).suggested, A, "the active channel a free-text value means");
  assert.equal(nc(off.id).problem, "inactive");
  assert.ok(!no_channel.rows.some((r) => r.id === xa.id), "an active channel is fine");
  assert.ok(no_channel.rows.findIndex((r) => r.id === variant.id) < no_channel.rows.findIndex((r) => r.id === noCh.id), "a value to fix before an empty one");
  const ex = (id) => excel.rows.find((r) => r.id === id);
  assert.deepEqual([ex(xa.id).app_channel, ex(xa.id).excel_code], [A, B]);
  assert.equal(ex(xb.id), undefined, "same channel, other case and spaces: no difference");
  assert.equal(ex(xu.id).excel_code, null);
  assert.ok(excel.rows.findIndex((r) => r.id === xa.id) < excel.rows.findIndex((r) => r.id === xu.id), "the ones Excel can fix first");

  // take Excel's: an older pending request for another channel would put it back -- it is set aside
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [xa.id, users.sales_manager.id]);
  const req = await call("sales_manager", "/api/edit-requests", "POST", { customer_id: xa.id, changes: { sales_channel: C } });
  assert.equal(req.status, 201, JSON.stringify(req.data));
  const took = await call("sales_director", `/api/channel-sort-out/customers/${xa.id}/take-excel`, "POST");
  assert.equal(took.status, 200, JSON.stringify(took.data));
  assert.deepEqual([took.data.changed, took.data.sales_channel], [true, B]);
  assert.equal(await salesChannelOf(xa.id), B);
  assert.deepEqual(await periods(xa.id), [[B, "2000-01-01", null]], "a card made today: corrected for its whole past");
  const { rows: [h] } = await pool.query("SELECT reason, created_by FROM customer_channel_history WHERE customer_id = $1 AND to_date IS NULL", [xa.id]);
  assert.deepEqual([h.reason, h.created_by], ["taken from Excel", users.sales_director.id]);
  assert.equal((await pool.query("SELECT status FROM customer_edit_requests WHERE id = $1", [req.data.id])).rows[0].status, "rejected");
  assert.ok(!(await call("admin", "/api/channel-sort-out")).data.excel.rows.some((r) => r.id === xa.id), "gone from the list");
  assert.equal((await call("admin", `/api/channel-sort-out/customers/${xu.id}/take-excel`, "POST")).data.code, "unknown_sales_channel");
  assert.equal((await call("admin", `/api/channel-sort-out/customers/${variant.id}/take-excel`, "POST")).data.code, "no_excel_channel");
  assert.equal((await call("admin", "/api/channel-sort-out/customers/999999999/take-excel", "POST")).status, 404);

  // who may: the list for admin, CEO, sales director; taking Excel's = the right to change this customer's channel
  for (const who of ["admin", "ceo"]) assert.equal((await call(who, "/api/channel-sort-out")).status, 200, who);
  for (const who of ["sales_manager", "accountant"]) assert.equal((await call(who, "/api/channel-sort-out")).status, 403, who);
  assert.equal((await apiRequest("/api/channel-sort-out")).status, 401);
  assert.equal((await call("accountant", `/api/channel-sort-out/customers/${xb.id}/take-excel`, "POST")).status, 403);
  assert.equal((await call("sales_manager", `/api/channel-sort-out/customers/${xb.id}/take-excel`, "POST")).status, 403, "not their own customer");
  assert.equal((await call("sales_manager", `/api/channel-sort-out/customers/${xu.id}/take-excel`, "POST")).data.code, "unknown_sales_channel", "their own customer: allowed, Excel's value is no channel");
});
