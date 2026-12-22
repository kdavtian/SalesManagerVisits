// One place says whose a sales channel is (server/src/team/channelOwners.js; docs/staff-roadmap.md point 5). Until the one-time check is
// finished the Admin fields work as before; from then on the channel's owner and a rep's admin "Sales channel" follow the Staff list.
// ISOLATED (test/isolated-tests.txt): finishing the check is a company-wide switch, which would change the other files' channel pickers.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now();
const CH = `ITCO ${stamp}`;
const CH2 = `ITCO2 ${stamp}`;
let cookies = {};
let rep;
let rep2;
let admin;
const people = {};
const call = (who, path, method = "GET", body) => apiRequest(path, { method, cookie: cookies[who], body });
const ownerOf = async (code) => (await pool.query("SELECT manager_user_id FROM sales_channels WHERE code = $1", [code])).rows[0].manager_user_id;
const positionOf = async (id) => (await pool.query("SELECT position FROM users WHERE id = $1", [id])).rows[0].position;

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  const accountant = await createUser("accountant");
  rep = await createUser("sales_manager", { name: `ITCO Rep ${stamp}` });
  rep2 = await createUser("sales_manager", { name: `ITCO Rep Two ${stamp}` });
  cookies = { admin: await loginAs(admin.email), accountant: await loginAs(accountant.email) };
  await pool.query("UPDATE app_settings SET staff_channels_lead = false WHERE id = 1");
  await pool.query("INSERT INTO sales_channels (code, name, display_order) VALUES ($1, $1, 9001), ($2, $2, 9002)", [CH, CH2]);
  for (const [k, u] of [["rep", rep], ["rep2", rep2]]) {
    const made = await call("admin", "/api/staff/people", "POST", { name: u.name, position: `ITCO ${k}`, kind: "rep", user_id: u.id, start_date: "2025-01-01" });
    people[k] = made.data.id;
  }
});

test.after(async () => {
  await pool.query("UPDATE app_settings SET staff_channels_lead = false, staff_channels_lead_at = NULL, staff_channels_lead_by = NULL WHERE id = 1");
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = ANY($1)", [Object.values(people)]);
  await pool.query("DELETE FROM staff_members WHERE id = ANY($1)", [Object.values(people)]);
  await pool.query("DELETE FROM sales_channels WHERE code = ANY($1)", [[CH, CH2, `ITCO3 ${stamp}`]]);
  await cleanupAll();
  await stopTestServer();
});

test("the check lists what differs; finishing makes Admin follow Staff, and the old pickers refuse", async () => {
  // Admin says rep owns CH and has CH as "Sales channel"; Staff gives CH to rep two
  const { rows } = await pool.query("SELECT id FROM sales_channels WHERE code = $1", [CH]);
  const chId = rows[0].id;
  await pool.query("UPDATE sales_channels SET manager_user_id = $2 WHERE id = $1", [chId, rep.id]);
  await pool.query("UPDATE users SET position = $2 WHERE id = $1", [rep.id, CH]);
  assert.equal((await call("admin", `/api/staff/people/${people.rep2}/assignments`, "POST", { channel_code: CH, from_date: "2026-01-01" })).status, 201);
  assert.equal(await ownerOf(CH), rep.id, "before the check, giving in Staff changes nothing in Admin");
  assert.equal((await call("admin", "/api/staff/channel-lead")).data.lead, false);

  const check = (await call("accountant", "/api/staff/channel-check")).data;
  const line = check.channels.find((c) => c.code === CH);
  assert.deepEqual({ admin: line.admin.id, staff: line.staff.id, admin_staff_id: line.admin_staff_id }, { admin: rep.id, staff: rep2.id, admin_staff_id: people.rep });
  assert.deepEqual(check.logins.find((u) => u.user_id === rep2.id), { user_id: rep2.id, name: rep2.name, position: rep2.position ?? null, becomes: CH });

  // only the admin finishes it (a company-wide switch of who owns what); the accountant sees the check without the button
  assert.equal(check.can_finish, false);
  assert.equal((await call("accountant", "/api/staff/channel-check/finish", "POST", {})).status, 403);
  assert.equal((await call("admin", "/api/staff/channel-lead")).data.lead, false);

  // finished: Admin follows Staff at once
  const done = await call("admin", "/api/staff/channel-check/finish", "POST", {});
  assert.equal(done.status, 200);
  assert.equal((await call("admin", "/api/staff/channel-lead")).data.lead, true);
  assert.equal(await ownerOf(CH), rep2.id);
  assert.equal(await positionOf(rep2.id), CH);
  assert.equal(await positionOf(rep.id), CH, "a rep with no Staff channel keeps the field (the autofill's last guess)");
  assert.equal((await call("accountant", "/api/staff/channel-check")).data.channels.filter((c) => c.code === CH).length, 0);

  // the old pickers refuse a different owner; the same value sent back with another change is fine
  const perf = await call("admin", `/api/team-performance/channels/${chId}`, "PATCH", { manager_user_id: rep.id });
  assert.equal(perf.status, 409);
  assert.equal(perf.data.code, "staff_leads");
  const sc = await call("admin", `/api/sales-channels/${chId}`, "PATCH", { manager_user_id: rep.id });
  assert.equal(sc.status, 409);
  assert.equal((await call("admin", `/api/sales-channels/${chId}`, "PATCH", { manager_user_id: rep2.id, name: `${CH} renamed` })).status, 200);
  // an older app sends the rep's "Sales channel" with every profile save: it is not taken
  assert.equal((await call("admin", `/api/users/${rep2.id}`, "PATCH", { phone: "091000001", position: CH2 })).status, 200);
  assert.equal(await positionOf(rep2.id), CH);

  // a move in Staff moves the owner and both reps' "Sales channel" in the same save
  assert.equal((await call("admin", `/api/staff/people/${people.rep}/assignments`, "POST", { channel_code: CH, from_date: yerevanToday(), mode: "move" })).status, 201);
  assert.equal(await ownerOf(CH), rep.id);
  assert.equal(await positionOf(rep.id), CH);
  // a row that starts later changes nothing today
  assert.equal((await call("admin", `/api/staff/people/${people.rep2}/assignments`, "POST", { channel_code: CH2, from_date: "2099-01-01" })).status, 201);
  assert.equal(await ownerOf(CH2), null);

  // the person who leaves no longer owns it
  assert.equal((await call("admin", `/api/staff/people/${people.rep}`, "PUT", { active: false })).status, 200);
  assert.equal(await ownerOf(CH), null);

  // "X is right" from the check ends only the row of the person Staff names (replace_staff_id): 0 = nobody's, the left person's row stays.
  // Owner, 2026-12-22 (plan D1a): one rep per channel per period -- while the left person's row still runs, giving it to a second person
  // on the same days is refused (nothing written), until that row is ended or removed.
  const kept = await call("admin", `/api/staff/people/${people.rep2}/assignments`, "POST", { channel_code: CH, from_date: yerevanToday(), mode: "move", replace_staff_id: 0 });
  assert.equal(kept.status, 409);
  assert.equal(kept.data.code, "one_rep_per_channel");
  // the way out: the answer names the row in the way (id, person, dates, left) -- the overlay offers to end it the day before, or, as
  // here, where it only starts that day, to remove it; both through the usual Staff row change, logged in the person's History
  const { rows: [left] } = await pool.query("SELECT id FROM staff_assignments WHERE staff_id = $1 AND channel_code = $2 AND to_date IS NULL", [people.rep, CH]);
  assert.ok(left, "the left person's row stays");
  assert.deepEqual(kept.data.taken.map((r) => [r.id, r.staff_id, r.from_date, r.to_date, r.inactive]), [[left.id, people.rep, yerevanToday(), null, true]]);
  assert.equal(await ownerOf(CH), null, "nothing written");
  assert.equal((await call("admin", `/api/staff/assignments/${left.id}`, "DELETE")).status, 200);
  assert.ok((await call("admin", `/api/staff/people/${people.rep}/history`)).data.entries.some((h) => h.action === "channel_ended" && h.after === null), "logged");
  // then the same "X is right" again
  assert.equal((await call("admin", `/api/staff/people/${people.rep2}/assignments`, "POST", { channel_code: CH, from_date: yerevanToday(), mode: "move", replace_staff_id: 0 })).status, 201);
  assert.equal(await ownerOf(CH), rep2.id, "the owner follows");
  // the person deleted in Staff no longer owns it
  assert.equal((await call("admin", `/api/staff/people/${people.rep2}`, "DELETE", {})).status, 200);
  assert.equal(await ownerOf(CH), null);

  // a new direction sent with an owner by an older app is made, without the owner
  const made = await call("admin", "/api/sales-channels", "POST", { code: `ITCO3 ${stamp}`, name: `ITCO3 ${stamp}`, manager_user_id: rep.id });
  assert.equal(made.status, 201);
  assert.equal(await ownerOf(`ITCO3 ${stamp}`), null);
});
