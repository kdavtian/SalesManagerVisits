// Plan D1b (docs/data-simplification-plan.md Phase D; owner decisions 2026-12-23): the "Channels & reps" screen -- rename (the code
// changes everywhere the app keeps it), merge, give a channel to a rep, move customers, remove only when never used, close / reopen.
// Made-up names and codes only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { channelPeriods } from "../../src/customers/channelHistory.js";
import { normalizeCode, codeProblem, customerMoveProblem, isUnused, excelWarnings, cleanName, laterDay, dayBefore, currentCodeOf, pastReasonProblem, USAGE_KEYS } from "../../src/team/channelArrangeRules.js";
import { canArrangeChannels, canBackdateChannelMove, ROLES } from "../../src/shared/roles.js";

const stamp = `${Date.now()}${process.pid}`.slice(-9);
const P = `ITD1B`;
const code = (k) => `${P} ${k}${stamp}`;
const today = yerevanToday();
const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const erp = (k) => `${P}-${stamp}-${k}`;

const ARRANGERS = ["admin", "ceo", "sales_director", "accountant"];
const OTHERS = ["sales_manager", "operations_director", "warehouse_manager", "delivery_manager"];
const cookies = {};
const users = {};
const people = {};
const channelIds = new Map(); // code -> id
const madeCodes = new Set();
const erpIds = new Set();
const call = (who, p, method = "GET", body) => apiRequest(p, { method, cookie: cookies[who], body });
const periods = async (id) => (await channelPeriods(pool, id)).map((r) => [r.channel_code, r.from_date, r.to_date]);
const salesChannelOf = async (id) => (await pool.query("SELECT sales_channel FROM customers WHERE id = $1", [id])).rows[0].sales_channel;
const logCount = async (id) => (await pool.query("SELECT count(*)::int AS n FROM customer_channel_log WHERE customer_id = $1", [id])).rows[0].n;
const rowsOf = async (staffId) =>
  (await pool.query("SELECT channel_code, from_date::text AS f, to_date::text AS t FROM staff_assignments WHERE staff_id = $1 ORDER BY from_date", [staffId])).rows.map((r) => [r.channel_code, r.f, r.t]);
// the card (and its history) as if made days ago: a change today is then a real move, not a same-day correction of a new card
const age = async (id) => {
  await pool.query("UPDATE customers SET created_at = now() - interval '30 days' WHERE id = $1", [id]);
  await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '30 days' WHERE customer_id = $1", [id]);
};
async function channel(k, { active = true } = {}) {
  const c = code(k);
  const { rows } = await pool.query("INSERT INTO sales_channels (code, name, display_order, active) VALUES ($1, $1, 9200, $2) RETURNING id", [c, active]);
  channelIds.set(c, rows[0].id);
  madeCodes.add(c);
  return { code: c, id: rows[0].id };
}
async function customerIn(chCode, name) {
  const cu = await createCustomer({ name: `${P} ${name} ${stamp}`, sales_channel: chCode, created_by: users.admin.id });
  await age(cu.id);
  return cu;
}
const give = (staffKey, chCode, from) => pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, $3) RETURNING id", [people[staffKey], chCode, from]);
// a row the one-rep rule would refuse, written as if from before the rule (session_replication_role skips the triggers)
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
  for (const role of [...ARRANGERS, ...OTHERS]) {
    users[role] = await createUser(role, { name: `${P} ${role} ${stamp}` });
    cookies[role] = await loginAs(users[role].email);
  }
  for (const k of ["one", "two", "three"]) {
    const made = await call("admin", "/api/staff/people", "POST", { name: `${P} Rep ${k} ${stamp}`, position: `${P} ${k}`, kind: "rep", start_date: "2025-01-01" });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    people[k] = made.data.id;
  }
});

test.after(async () => {
  const codes = [...madeCodes];
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = ANY($1)", [Object.values(people)]);
  await pool.query("DELETE FROM staff_audit WHERE staff_id = ANY($1)", [Object.values(people)]).catch(() => {});
  await pool.query("DELETE FROM staff_members WHERE id = ANY($1)", [Object.values(people)]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [[...erpIds]]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = ANY($1)", [[...erpIds]]);
  await pool.query("DELETE FROM cash_entries WHERE sales_rep LIKE $1", [`${P}%${stamp}%`]);
  await pool.query("DELETE FROM sales_performance WHERE rep_name LIKE $1", [`${P}%${stamp}%`]);
  await pool.query("DELETE FROM perf_actuals_brand_monthly WHERE channel_code LIKE $1", [`${P}%${stamp}%`]);
  await pool.query("UPDATE staff_members SET commission_excluded = '{}' WHERE $1 = ANY(commission_excluded)", [code("USEX")]);
  await pool.query("DELETE FROM route_distribution WHERE region LIKE $1", [`${P}%${stamp}%`]);
  await pool.query("DELETE FROM payments WHERE customer_name_snapshot LIKE $1", [`${P}%${stamp}%`]);
  await pool.query("DELETE FROM customer_edit_requests WHERE customer_id IN (SELECT id FROM customers WHERE name LIKE $1)", [`${P}%${stamp}%`]);
  await pool.query("DELETE FROM sales_channel_changes WHERE old_code LIKE $1 OR new_code LIKE $1", [`${P}%${stamp}%`]);
  await cleanupAll();
  await pool.query("DELETE FROM sales_channels WHERE code = ANY($1) OR code LIKE $2", [codes, `${P}%${stamp}%`]);
  await stopTestServer();
});

// ---- the rules ----------------------------------------------------------------------------------------------------------------------

test("rules: code format, reserved codes, names, who may move customers back in time", () => {
  assert.equal(normalizeCode("  SM   Gyumri "), "SM Gyumri");
  assert.equal(codeProblem("SM Gyumri"), null);
  assert.equal(codeProblem("Սմ Երևան"), null, "Armenian letters are letters");
  assert.equal(codeProblem(""), "code_invalid");
  assert.equal(codeProblem("-SM"), "code_invalid");
  assert.equal(codeProblem("SM/YVN"), "code_invalid");
  assert.equal(codeProblem("x".repeat(41)), "code_invalid");
  assert.equal(codeProblem("potential"), "code_reserved");
  assert.equal(codeProblem("Competitors"), "code_reserved");
  assert.equal(cleanName("  A  "), "A");
  assert.equal(cleanName(""), null);
  assert.equal(cleanName("x".repeat(61)), null);
  assert.equal(laterDay("2026-01-05", "2026-01-03"), "2026-01-05");
  assert.equal(laterDay("2026-01-05", null), "2026-01-05");
  assert.equal(dayBefore("2026-03-01"), "2026-02-28");
  const t = "2026-12-23";
  for (const role of ROLES) {
    assert.equal(canArrangeChannels(role), ARRANGERS.includes(role), role);
    assert.equal(canBackdateChannelMove(role), ["admin", "ceo", "sales_director"].includes(role), role);
    assert.equal(customerMoveProblem({ from: t, today: t, role }), null, `${role}: today is open to all (the route checks who arranges)`);
    assert.equal(customerMoveProblem({ from: "2026-12-01", today: t, role, reason: "fix" }), canBackdateChannelMove(role) ? null : "backdate_not_allowed", role);
  }
  assert.equal(customerMoveProblem({ from: "2026-12-01", today: t, role: "sales_director", reason: "  " }), "reason_required");
  assert.equal(customerMoveProblem({ from: "2026-12-24", today: t, role: "admin" }), "future_date");
  assert.equal(customerMoveProblem({ from: "2026-02-31", today: t, role: "admin" }), "bad_date");
  const zero = Object.fromEntries(USAGE_KEYS.map((k) => [k, 0]));
  assert.equal(isUnused(zero), true);
  for (const k of USAGE_KEYS) assert.equal(isUnused({ ...zero, [k]: 1 }), false, k);
  for (const k of ["staff", "logins", "edit_requests"]) assert.ok(USAGE_KEYS.includes(k), k);
  assert.equal(pastReasonProblem("2026-12-01", t, ""), "reason_required");
  assert.equal(pastReasonProblem("2026-12-01", t, "late"), null);
  assert.equal(pastReasonProblem(t, t, ""), null);
  // a chain of changes, newest first: A -> B, then B -> C (and a loop stops)
  const chain = [{ kind: "rename", old_code: "B", new_code: "C" }, { kind: "rename", old_code: "A", new_code: "B" }];
  assert.equal(currentCodeOf("A", chain), "C");
  assert.equal(currentCodeOf("a ", chain), "C");
  assert.equal(currentCodeOf("Z", chain), "Z");
  assert.equal(currentCodeOf("A", [{ old_code: "B", new_code: "A" }, { old_code: "A", new_code: "B" }]), "A", "renamed back");
  // a text renamed away, then a NEW channel given that text and renamed: the old text's own chain only
  assert.equal(currentCodeOf("A", [{ old_code: "A", new_code: "D" }, { old_code: "B", new_code: "C" }, { old_code: "A", new_code: "B" }], 0), "D");
  assert.deepEqual(excelWarnings(chain, new Map([["a", 3]]), new Set(["c"])), [{ kind: "rename", old_code: "A", new_code: "C", lines: 3 }]);
  assert.deepEqual(
    excelWarnings([{ kind: "rename", old_code: "B", new_code: "C" }, { kind: "merge", old_code: "A", new_code: "B" }], new Map([["a", 1]]), new Set(["c"])),
    [{ kind: "merge", old_code: "A", new_code: "C", lines: 1 }],
    "merged into B, then B renamed C: rename A to C"
  );
  const warn = excelWarnings(
    [
      { kind: "rename", old_code: "Old A", new_code: "New A" },
      { kind: "rename", old_code: "old  a", new_code: "Older" }, // an older change of the same text: the latest wins
      { kind: "merge", old_code: "M1", new_code: "M2" },
      { kind: "rename", old_code: "sm x", new_code: "SM X" }, // case only: the old text is an active code again
    ],
    new Map([["old a", 5], ["m1", 0], ["sm x", 9]]),
    new Set(["sm x"])
  );
  assert.deepEqual(warn, [{ kind: "rename", old_code: "Old A", new_code: "New A", lines: 5 }]);
});

// ---- who ----------------------------------------------------------------------------------------------------------------------------

test("who: admin, CEO, sales director and accountant open the screen and change things; everybody else gets 403 everywhere", async () => {
  const w = await channel("WHO");
  const b = await channel("WHOB");
  for (const role of ARRANGERS) {
    const r = await call(role, "/api/channels");
    assert.equal(r.status, 200, role);
    assert.ok(r.data.channels.some((c) => c.code === w.code), role);
    assert.equal((await call(role, `/api/channels/${w.id}/customers`)).status, 200, role);
  }
  const writes = [
    [`/api/channels`, "GET"],
    [`/api/channels/${w.id}/customers`, "GET"],
    [`/api/channels/${w.id}/rename`, "POST", { code: code("WHOX") }],
    [`/api/channels/${w.id}/merge`, "POST", { into_id: b.id }],
    [`/api/channels/${w.id}/give`, "POST", { staff_id: people.one, from: today }],
    [`/api/channels/${w.id}/move-customers`, "POST", { customer_ids: [1], to_id: b.id }],
    [`/api/channels/${w.id}`, "PATCH", { active: false }],
    [`/api/channels/${w.id}`, "DELETE"],
  ];
  for (const role of OTHERS) {
    for (const [p, m, body] of writes) assert.equal((await call(role, p, m, body)).status, 403, `${role} ${m} ${p}`);
    assert.equal((await call(role, "/api/sales-channels", "POST", { code: code(`N${role.length}`) })).status, 403, role);
  }
  // a new channel: the four arrangers (the old admin-only POST); the rules of a new one stay the admin's
  const made = await call("accountant", "/api/sales-channels", "POST", { code: code("NEWACC"), name: `${P} new ${stamp}`, visit_mode: "no_visit", debt_mode: "none" });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  madeCodes.add(code("NEWACC"));
  assert.equal(made.data.visit_mode, "field", "the accountant cannot set rules: the default stays");
  assert.equal(made.data.name, `${P} new ${stamp}`);
  const sd = await call("sales_director", "/api/sales-channels", "POST", { code: code("NEWSD") });
  assert.equal(sd.status, 201, JSON.stringify(sd.data));
  madeCodes.add(code("NEWSD"));
  assert.equal(sd.data.name, code("NEWSD"), "no name: the code");
  const logged = await pool.query("SELECT kind, created_by FROM sales_channel_changes WHERE new_code = $1", [code("NEWACC")]);
  assert.deepEqual(logged.rows.map((r) => [r.kind, r.created_by]), [["create", users.accountant.id]]);
  // the rules editor (PATCH) stays the admin's
  assert.equal((await call("accountant", `/api/sales-channels/${made.data.id}`, "PATCH", { debt_mode: "call" })).status, 403);
});

// ---- rename -------------------------------------------------------------------------------------------------------------------------

test("rename: the code changes in every app copy, customers keep their periods (no move, no split), Excel stays and is counted", async () => {
  const r = await channel("REN");
  const other = await channel("RENO");
  const newCode = code("RENNEW");
  madeCodes.add(newCode);
  // a customer that was in another channel and came to REN 10 days ago; one in REN since the opening day
  const c1 = await customerIn(other.code, "ren one");
  await pool.query("SELECT customer_channel_set($1, $2, $3::date, 'test', NULL)", [c1.id, r.code, day(-10)]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [c1.id, r.code]);
  const c2 = await customerIn(r.code, "ren two");
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [c2.id, erp("r2")]);
  erpIds.add(erp("r2"));
  const before1 = await periods(c1.id);
  assert.deepEqual(before1, [[other.code, "2000-01-01", day(-11)], [r.code, day(-10), null]]);
  const logs1 = await logCount(c1.id);
  // two reps overlapping from before the one-rep rule: the rename must not trip the rule
  await asBefore("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $3, '2025-01-01'), ($2, $3, '2025-06-01')", [people.one, people.two, r.code]);
  await pool.query("UPDATE staff_members SET channel = $2, commission_excluded = ARRAY['KEEP', $3] WHERE id = $1", [people.one, r.code, ` ${r.code.toLowerCase()} `]);
  const rep = await createUser("sales_manager", { name: `${P} renrep ${stamp}` });
  await pool.query("UPDATE users SET position = $2 WHERE id = $1", [rep.id, r.code]);
  await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, created_by, sales_channel)
     VALUES ($1, $2, 1000, now(), $3, 'x', $3, $4)`,
    [c2.id, `${P} pay ${stamp}`, users.admin.id, r.code]
  );
  await pool.query("INSERT INTO route_distribution (region, sales_channel) VALUES ($1, $2)", [`${P} region ${stamp}`, r.code]);
  await pool.query("INSERT INTO customer_edit_requests (customer_id, requested_by, changes) VALUES ($1, $2, $3)", [c2.id, users.admin.id, JSON.stringify({ sales_channel: r.code, phone: "1" })]);
  // Excel's copies (replaced by every sync): never rewritten
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, customer_name, assigned_sales_rep) VALUES ($1, 'x', $2)", [erp("r2"), r.code]);
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, sales_rep) VALUES ($1, $2, $3, $4), ($1, $5, $3, $4)", [erp("r2"), erp("o1"), day(-3), r.code, erp("o2")]);
  await pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, sales_rep) VALUES ($1, 100, 100, $2)", [day(-3), r.code]);

  // refusals first
  assert.equal((await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: "Potential" })).data.code, "code_reserved");
  assert.equal((await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: "-bad" })).status, 400);
  const dup = await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: other.code.toLowerCase() });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, "code_exists");
  const free = await customerIn(`${P} FREE${stamp}`, "free text");
  const inUse = await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: `${P}   free${stamp}` });
  assert.equal(inUse.status, 409, JSON.stringify(inUse.data));
  assert.equal(inUse.data.code, "code_in_use");
  assert.equal(await salesChannelOf(free.id), `${P} FREE${stamp}`);
  assert.equal((await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: r.code })).data.code, "nothing");
  // the new text already stands in a route distribution / a payment for something else
  await pool.query("INSERT INTO route_distribution (region, sales_channel) VALUES ($1, $2)", [`${P} region2 ${stamp}`, `${P} ROUTEONLY${stamp}`]);
  const viaRoute = await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: `${P} routeonly${stamp}` });
  assert.deepEqual([viaRoute.status, viaRoute.data.code, viaRoute.data.in_use?.routes], [409, "code_in_use", 1]);
  await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, created_by, sales_channel)
     VALUES ($1, $2, 1, now(), $3, 'x', $3, $4)`,
    [free.id, `${P} pay2 ${stamp}`, users.admin.id, `${P} PAYONLY${stamp}`]
  );
  const viaPay = await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: `${P} PAYONLY${stamp}` });
  assert.deepEqual([viaPay.status, viaPay.data.code, viaPay.data.in_use?.payments], [409, "code_in_use", 1]);
  // Excel's monthly tables count too
  await pool.query("INSERT INTO sales_performance (rep_name, month) VALUES ($1, '2026-01-01')", [r.code]);
  await pool.query("INSERT INTO perf_actuals_brand_monthly (channel_code, month, brand) VALUES ($1, '2026-01-01', 'Castrol')", [r.code]);

  const done = await call("accountant", `/api/channels/${r.id}/rename`, "POST", { code: `  ${newCode} ` });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.code, newCode);
  assert.equal(done.data.name, newCode, "a name that was the code follows it");
  const ch = (await pool.query("SELECT code, name FROM sales_channels WHERE id = $1", [r.id])).rows[0];
  assert.deepEqual([ch.code, ch.name], [newCode, newCode]);
  // the periods: same days, new text; nothing logged per customer (no move)
  assert.deepEqual(await periods(c1.id), [[other.code, "2000-01-01", day(-11)], [newCode, day(-10), null]]);
  assert.deepEqual(await periods(c2.id), [[newCode, "2000-01-01", null]]);
  assert.equal(await logCount(c1.id), logs1, "no customer_channel_log row for a rename");
  assert.equal(await salesChannelOf(c1.id), newCode);
  assert.equal(await salesChannelOf(c2.id), newCode);
  assert.deepEqual(await rowsOf(people.one), [[newCode, "2025-01-01", null]]);
  assert.deepEqual(await rowsOf(people.two), [[newCode, "2025-06-01", null]]);
  const sm = (await pool.query("SELECT channel, commission_excluded FROM staff_members WHERE id = $1", [people.one])).rows[0];
  assert.deepEqual([sm.channel, sm.commission_excluded], [newCode, ["KEEP", newCode]]);
  assert.equal((await pool.query("SELECT position FROM users WHERE id = $1", [rep.id])).rows[0].position, newCode);
  assert.equal((await pool.query("SELECT sales_channel FROM payments WHERE customer_name_snapshot = $1", [`${P} pay ${stamp}`])).rows[0].sales_channel, newCode);
  assert.equal((await pool.query("SELECT sales_channel FROM route_distribution WHERE region = $1", [`${P} region ${stamp}`])).rows[0].sales_channel, newCode);
  const er = (await pool.query("SELECT changes FROM customer_edit_requests WHERE customer_id = $1", [c2.id])).rows[0].changes;
  assert.deepEqual(er, { sales_channel: newCode, phone: "1" });
  // Excel untouched, and the screen says how much of it still writes the old text
  assert.equal((await pool.query("SELECT assigned_sales_rep FROM erp_customer_data WHERE erp_customer_id = $1", [erp("r2")])).rows[0].assigned_sales_rep, r.code);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM erp_order_lines WHERE sales_rep = $1", [r.code])).rows[0].n, 2);
  const cards = await call("sales_director", "/api/channels");
  const warn = cards.data.excel_old.find((x) => x.old_code === r.code);
  assert.deepEqual(warn, { kind: "rename", old_code: r.code, new_code: newCode, lines: 6 });
  const card = cards.data.channels.find((c) => c.id === r.id);
  assert.equal(card.customer_count, 2);
  assert.equal(card.deletable, false);
  const log = (await pool.query("SELECT kind, old_code, new_code, counts, created_by FROM sales_channel_changes WHERE channel_id = $1 AND kind = 'rename'", [r.id])).rows[0];
  assert.equal(log.old_code, r.code);
  assert.equal(log.created_by, users.accountant.id);
  assert.equal(log.counts.customers, 2);
  assert.equal(log.counts.reps, 2);
  // renamed again: the warning about the FIRST text names the code of today
  const third = code("RENTHIRD");
  madeCodes.add(third);
  assert.equal((await call("admin", `/api/channels/${r.id}/rename`, "POST", { code: third })).status, 200);
  const again = (await call("admin", "/api/channels")).data.excel_old;
  assert.deepEqual(again.find((x) => x.old_code === r.code), { kind: "rename", old_code: r.code, new_code: third, lines: 6 });
  // the old PATCH still refuses a code change
  assert.equal((await call("admin", `/api/sales-channels/${r.id}`, "PATCH", { code: "X" })).data.code, "code_locked");
});

// ---- merge --------------------------------------------------------------------------------------------------------------------------

test("merge A into B from a day: customers move from that day, A's rep ends the day before, A closes; refusals", async () => {
  const a = await channel("MA");
  const b = await channel("MB");
  const off = await channel("MOFF", { active: false });
  const x = await channel("MX");
  const c1 = await customerIn(a.code, "merge one");
  const c2 = await customerIn(x.code, "merge two");
  await pool.query("SELECT customer_channel_set($1, $2, $3::date, 'test', NULL)", [c2.id, a.code, day(-3)]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [c2.id, a.code]);
  await give("one", a.code, "2025-01-01");
  await give("two", b.code, "2025-01-01");

  assert.equal((await call("admin", `/api/channels/${a.id}/merge`, "POST", { into_id: a.id })).data.code, "merge_self");
  assert.equal((await call("admin", `/api/channels/${a.id}/merge`, "POST", { into_id: off.id })).data.code, "target_inactive");
  const acc = await call("accountant", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id, from: day(-5), reason: "x" });
  assert.equal(acc.status, 403);
  assert.equal(acc.data.code, "backdate_not_allowed");
  assert.equal((await call("sales_director", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id, from: day(-5) })).data.code, "reason_required");
  assert.equal(await salesChannelOf(c1.id), a.code, "nothing moved by the refusals");

  const done = await call("sales_director", `/api/channels/${a.id}/merge`, "POST", { into_id: b.id, from: day(-5), reason: "one team now" });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.customers, 2);
  assert.deepEqual(await periods(c1.id), [[a.code, "2000-01-01", day(-6)], [b.code, day(-5), null]]);
  // joined A after the day: moves from the day it joined, its earlier channel stays
  assert.deepEqual(await periods(c2.id), [[x.code, "2000-01-01", day(-4)], [b.code, day(-3), null]]);
  assert.equal(await salesChannelOf(c1.id), b.code);
  assert.deepEqual((await rowsOf(people.one)).filter((r) => r[0] === a.code), [[a.code, "2025-01-01", day(-6)]]);
  assert.deepEqual((await rowsOf(people.two)).filter((r) => r[0] === b.code), [[b.code, "2025-01-01", null]], "B keeps its rep");
  assert.equal((await pool.query("SELECT active FROM sales_channels WHERE id = $1", [a.id])).rows[0].active, false);
  const reason = (await pool.query("SELECT reason, created_by FROM customer_channel_log WHERE customer_id = $1 ORDER BY id DESC LIMIT 1", [c1.id])).rows[0];
  assert.match(reason.reason, /^merged .* into .*: one team now$/);
  assert.equal(reason.created_by, users.sales_director.id);
  // Excel keeps writing A until the owner renames it: the warning
  erpIds.add(erp("m1"));
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, sales_rep) VALUES ($1, $1, $2, $3)", [erp("m1"), today, a.code]);
  const cards = await call("admin", "/api/channels");
  assert.deepEqual(cards.data.excel_old.find((w) => w.old_code === a.code), { kind: "merge", old_code: a.code, new_code: b.code, lines: 1 });
  // a backdated merge takes every day of A from that day, also of customers that left A (or left and came back)
  const a2 = await channel("MA2");
  const cx = await channel("MC2");
  const left = await customerIn(a2.code, "merge left");
  await pool.query("SELECT customer_channel_set($1, $2, $3::date, 'test', NULL)", [left.id, cx.code, day(-10)]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [left.id, cx.code]);
  const back = await customerIn(a2.code, "merge back");
  await pool.query("SELECT customer_channel_set($1, $2, $3::date, 'test', NULL)", [back.id, cx.code, day(-20)]);
  await pool.query("SELECT customer_channel_set($1, $2, $3::date, 'test', NULL)", [back.id, a2.code, day(-14)]);
  const before = await customerIn(cx.code, "merge never"); // in C all along: untouched
  const m2 = await call("admin", `/api/channels/${a2.id}/merge`, "POST", { into_id: b.id, from: day(-30), reason: "one team" });
  assert.equal(m2.status, 200, JSON.stringify(m2.data));
  assert.equal(m2.data.customers, 2);
  assert.deepEqual(await periods(left.id), [[a2.code, "2000-01-01", day(-31)], [b.code, day(-30), day(-11)], [cx.code, day(-10), null]]);
  assert.deepEqual(await periods(back.id), [[a2.code, "2000-01-01", day(-31)], [b.code, day(-30), day(-21)], [cx.code, day(-20), day(-15)], [b.code, day(-14), null]]);
  assert.equal(await salesChannelOf(left.id), cx.code);
  assert.equal(await salesChannelOf(back.id), b.code);
  assert.deepEqual(await periods(before.id), [[cx.code, "2000-01-01", null]]);
  // merging from today is open to the accountant too
  const c = await channel("MC");
  await customerIn(c.code, "merge three");
  assert.equal((await call("accountant", `/api/channels/${c.id}/merge`, "POST", { into_id: b.id })).status, 200);
});

// ---- give a channel to a rep --------------------------------------------------------------------------------------------------------

test("give a channel to a rep: the holder ends the day before; a later period of somebody else blocks with 409 and the rows", async () => {
  const g = await channel("GIVE");
  await give("one", g.code, "2025-01-01");
  // a day before today needs a reason, for every arranger
  const noWhy = await call("accountant", `/api/channels/${g.id}/give`, "POST", { staff_id: people.two, from: day(-2) });
  assert.deepEqual([noWhy.status, noWhy.data.code], [400, "reason_required"]);
  const out = await call("accountant", `/api/channels/${g.id}/give`, "POST", { staff_id: people.two, from: day(-2), reason: "took over on Monday" });
  assert.equal(out.status, 201, JSON.stringify(out.data));
  assert.ok((await rowsOf(people.one)).some((r) => r[0] === g.code && r[2] === day(-3)));
  assert.ok((await rowsOf(people.two)).some((r) => r[0] === g.code && r[1] === day(-2) && r[2] === null));
  const gl = (await pool.query("SELECT reason, from_date::text AS f, created_by FROM sales_channel_changes WHERE channel_id = $1 AND kind = 'give'", [g.id])).rows;
  assert.deepEqual(gl, [{ reason: "took over on Monday", f: day(-2), created_by: users.accountant.id }]);
  const card = (await call("admin", "/api/channels")).data.channels.find((c) => c.id === g.id);
  assert.equal(card.rep_now.staff_id, people.two);
  assert.equal(card.previous.staff_id, people.one);
  assert.equal((await call("admin", `/api/channels/${g.id}/give`, "POST", { staff_id: people.two, from: day(-1), reason: "x" })).data.code, "already");

  // a third person planned later: giving from today would put two reps on those days -> refused, the row in the way listed
  const h = await channel("GIVE2");
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date, to_date) VALUES ($1, $2, '2025-01-01', $3)", [people.one, h.code, day(10)]);
  await give("three", h.code, day(20));
  const blocked = await call("sales_director", `/api/channels/${h.id}/give`, "POST", { staff_id: people.two, from: day(-2), reason: "x" });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, "one_rep_per_channel");
  assert.deepEqual(blocked.data.taken.map((t) => t.staff_id), [people.three]);
  assert.ok(blocked.data.taken[0].id);
  assert.ok((await rowsOf(people.one)).some((r) => r[0] === h.code && r[2] === day(10)), "nothing changed (one transaction)");
  assert.equal((await call("admin", `/api/channels/${h.id}/give`, "POST", { staff_id: people.two, from: "2026-02-31" })).data.code, "bad_date");
});

// ---- move customers -----------------------------------------------------------------------------------------------------------------

test("move customers: many at once in one transaction (one bad id = nobody moved); back in time only admin / CEO / sales director with a reason", async () => {
  const m = await channel("MOVE");
  const to = await channel("MOVETO");
  const off = await channel("MOVEOFF", { active: false });
  const [c1, c2, c3] = [await customerIn(m.code, "mv one"), await customerIn(m.code, "mv two"), await customerIn(m.code, "mv three")];
  const list = await call("accountant", `/api/channels/${m.id}/customers`);
  assert.deepEqual(list.data.customers.map((c) => c.id).sort(), [c1.id, c2.id, c3.id].sort());
  assert.deepEqual([list.data.total, list.data.limit], [3, 3000]);

  const bad = await call("accountant", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c1.id, 2147480000, c2.id], to_id: to.id });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "customer_not_found");
  assert.equal(await salesChannelOf(c1.id), m.code, "rolled back");
  assert.equal((await call("accountant", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c1.id], to_id: off.id })).data.code, "target_inactive");
  const back = await call("accountant", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c1.id], to_id: to.id, from: day(-2), reason: "late" });
  assert.equal(back.status, 403);
  assert.equal(back.data.code, "backdate_not_allowed");

  const ok = await call("accountant", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c1.id, c2.id], to_id: to.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.moved, 2);
  assert.deepEqual(await periods(c1.id), [[m.code, "2000-01-01", day(-1)], [to.code, today, null]]);
  assert.equal(await salesChannelOf(c3.id), m.code);
  assert.equal((await call("accountant", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c1.id], to_id: to.id })).data.code, "not_in_channel");

  assert.equal((await call("sales_director", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c3.id], to_id: to.id, from: day(-4) })).data.code, "reason_required");
  const sd = await call("sales_director", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c3.id], to_id: to.id, from: day(-4), reason: "was theirs since" });
  assert.equal(sd.status, 200, JSON.stringify(sd.data));
  assert.deepEqual(await periods(c3.id), [[m.code, "2000-01-01", day(-5)], [to.code, day(-4), null]]);
  const log = (await pool.query("SELECT reason, created_by FROM customer_channel_log WHERE customer_id = $1 ORDER BY id DESC LIMIT 1", [c3.id])).rows[0];
  assert.deepEqual([log.reason, log.created_by], ["was theirs since", users.sales_director.id]);

  // in D until day -6, in M from day -5: moving M -> TO from day -50 moves only its days in M; D keeps its days
  const d = await channel("MOVED");
  const c4 = await customerIn(d.code, "mv four");
  await pool.query("SELECT customer_channel_set($1, $2, $3::date, 'test', NULL)", [c4.id, m.code, day(-5)]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [c4.id, m.code]);
  const far = await call("admin", `/api/channels/${m.id}/move-customers`, "POST", { customer_ids: [c4.id], to_id: to.id, from: day(-50), reason: "old mistake" });
  assert.equal(far.status, 200, JSON.stringify(far.data));
  assert.deepEqual(await periods(c4.id), [[d.code, "2000-01-01", day(-6)], [to.code, day(-5), null]]);

  // all: true moves every customer of the channel, read on the server (not limited by the screen's list)
  const n1 = await customerIn(m.code, "mv all one");
  const n2 = await customerIn(m.code, "mv all two");
  const all = await call("accountant", `/api/channels/${m.id}/move-customers`, "POST", { all: true, to_id: to.id });
  assert.equal(all.status, 200, JSON.stringify(all.data));
  assert.equal(all.data.moved, 2);
  assert.deepEqual([await salesChannelOf(n1.id), await salesChannelOf(n2.id)], [to.code, to.code]);
  assert.equal((await call("accountant", `/api/channels/${m.id}/move-customers`, "POST", { all: true, to_id: to.id })).data.code, "no_customers");
});

// ---- remove / close / reopen --------------------------------------------------------------------------------------------------------

test("remove only a channel nothing ever used; otherwise 409 with what used it. Close asks first when customers have it; reopen", async () => {
  const e = await channel("DEL");
  let card = (await call("admin", "/api/channels")).data.channels.find((c) => c.id === e.id);
  assert.equal(card.deletable, true);
  const del = await call("ceo", `/api/channels/${e.id}`, "DELETE");
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal((await pool.query("SELECT 1 FROM sales_channels WHERE id = $1", [e.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT kind FROM sales_channel_changes WHERE channel_id = $1", [e.id])).rows[0].kind, "delete");
  assert.equal((await call("ceo", `/api/channels/${e.id}`, "DELETE")).status, 404);

  // only Excel ever wrote it: still used
  const x = await channel("DELX");
  erpIds.add(erp("dx"));
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, sales_rep) VALUES ($1, $1, $2, $3)", [erp("dx"), today, x.code.toLowerCase()]);
  card = (await call("admin", "/api/channels")).data.channels.find((c) => c.id === x.id);
  assert.equal(card.deletable, false);
  const refused = await call("admin", `/api/channels/${x.id}`, "DELETE");
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "in_use");
  assert.equal(refused.data.usage.excel, 1);

  const k = await channel("CLOSE");
  const cu = await customerIn(k.code, "close one");
  const ask = await call("accountant", `/api/channels/${k.id}`, "PATCH", { active: false });
  assert.equal(ask.status, 409);
  assert.deepEqual([ask.data.code, ask.data.customers], ["has_customers", 1]);
  assert.equal((await call("accountant", `/api/channels/${k.id}`, "PATCH", { active: false, confirm: true })).status, 200);
  assert.equal((await pool.query("SELECT active FROM sales_channels WHERE id = $1", [k.id])).rows[0].active, false);
  assert.equal(await salesChannelOf(cu.id), k.code, "customers keep it");
  assert.equal((await call("accountant", `/api/channels/${k.id}`, "PATCH", { active: true })).status, 200);
  const kinds = (await pool.query("SELECT kind FROM sales_channel_changes WHERE channel_id = $1 ORDER BY id", [k.id])).rows.map((r) => r.kind);
  assert.deepEqual(kinds, ["close", "reopen"]);
});

test("two renames to the same code at once: one wins, the other is 409 code_exists (never 500)", async () => {
  const x = await channel("RACEA");
  const y = await channel("RACEB");
  const target = code("RACEWIN");
  madeCodes.add(target);
  const both = await Promise.all([
    call("admin", `/api/channels/${x.id}/rename`, "POST", { code: target }),
    call("ceo", `/api/channels/${y.id}/rename`, "POST", { code: target }),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.data)));
  assert.equal(both.find((r) => r.status === 409).data.code, "code_exists");
});

test("never used also means: no Staff channel / commission list, no rep login's Sales channel, no pending card edit", async () => {
  const u1 = await channel("USEX");
  const u2 = await channel("USEP");
  const u3 = await channel("USEE");
  const u4 = await channel("USEC");
  await pool.query("UPDATE staff_members SET commission_excluded = commission_excluded || $2::text WHERE id = $1", [people.three, u1.code]);
  const rep = await createUser("sales_manager", { name: `${P} userep ${stamp}` });
  await pool.query("UPDATE users SET position = $2 WHERE id = $1", [rep.id, u2.code.toLowerCase()]);
  const other = await channel("USEOTHER");
  const cu = await customerIn(other.code, "use edit");
  await pool.query("INSERT INTO customer_edit_requests (customer_id, requested_by, changes) VALUES ($1, $2, $3)", [cu.id, users.admin.id, JSON.stringify({ sales_channel: u3.code })]);
  await pool.query("UPDATE staff_members SET channel = $2 WHERE id = $1", [people.three, u4.code]);
  const cards = (await call("admin", "/api/channels")).data.channels;
  const byId = (id) => cards.find((c) => c.id === id);
  assert.deepEqual([byId(u1.id).deletable, byId(u1.id).usage.staff], [false, 1]);
  assert.deepEqual([byId(u2.id).deletable, byId(u2.id).usage.logins], [false, 1]);
  assert.deepEqual([byId(u3.id).deletable, byId(u3.id).usage.edit_requests], [false, 1]);
  assert.deepEqual([byId(u4.id).deletable, byId(u4.id).usage.staff], [false, 1]);
  for (const u of [u1, u2, u3, u4]) assert.equal((await call("admin", `/api/channels/${u.id}`, "DELETE")).data.code, "in_use", u.code);
  await pool.query("UPDATE staff_members SET channel = NULL WHERE id = $1", [people.three]);
});
