// One person, two linked sides (server/src/team/staffLink.js; docs/staff-roadmap.md point 8): a new sales rep login makes its Staff record,
// a paused / left login sets the last working day, a renamed login renames the person.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

let adminCookie;
const madeUsers = [];
const staffOf = async (userId) =>
  (await pool.query("SELECT id, name, position, kind, active, start_date::text AS start_date, end_date::text AS end_date, fixed_salary_amd::float8 AS salary, commission_basis FROM staff_members WHERE user_id = $1", [userId])).rows;
const call = (path, method, body) => apiRequest(path, { method, cookie: adminCookie, body });

test.before(async () => {
  await startTestServer();
  const admin = await createUser("admin");
  adminCookie = await loginAs(admin.email);
});

test.after(async () => {
  await pool.query("DELETE FROM staff_members WHERE user_id = ANY($1)", [madeUsers]);
  await pool.query("DELETE FROM users WHERE id = ANY($1)", [madeUsers]);
  await cleanupAll();
  await stopTestServer();
});

test("a new sales rep login makes its Staff record (no pay yet); another role does not; the name is typed once", async () => {
  const stamp = Date.now();
  const rep = await call("/api/users", "POST", { email: `itest-link-${stamp}@kadmotors.local`, password: "a-valid-password", name: "Itest Linked Rep", role: "sales_manager", position: "SM YVN" });
  assert.equal(rep.status, 201);
  madeUsers.push(rep.data.id);
  const [person] = await staffOf(rep.data.id);
  assert.ok(person, "the Staff record exists");
  assert.equal(rep.data.staff_id, person.id);
  assert.deepEqual(
    { name: person.name, position: person.position, kind: person.kind, active: person.active, start: person.start_date, salary: person.salary, basis: person.commission_basis },
    { name: "Itest Linked Rep", position: "SM YVN", kind: "rep", active: true, start: yerevanToday(), salary: 0, basis: "none" }
  );
  const history = (await call(`/api/staff/people/${person.id}/history`)).data.entries;
  assert.ok(history.some((h) => h.action === "person_created"));

  const office = await call("/api/users", "POST", { email: `itest-link-acc-${stamp}@kadmotors.local`, password: "a-valid-password", name: "Itest Linked Accountant", role: "accountant" });
  madeUsers.push(office.data.id);
  assert.equal((await staffOf(office.data.id)).length, 0);
  // made a sales rep later: the record comes then, once
  assert.equal((await call(`/api/users/${office.data.id}/role`, "PATCH", { role: "sales_manager" })).status, 200);
  assert.equal((await staffOf(office.data.id)).length, 1);
  await call(`/api/users/${office.data.id}/role`, "PATCH", { role: "sales_manager" });
  assert.equal((await staffOf(office.data.id)).length, 1);

  // renamed in Admin: the person follows; a name typed in Staff for a linked person is not taken
  assert.equal((await call(`/api/users/${rep.data.id}`, "PATCH", { name: "Itest Linked Rep Renamed" })).status, 200);
  assert.equal((await staffOf(rep.data.id))[0].name, "Itest Linked Rep Renamed");
  assert.equal((await call(`/api/staff/people/${person.id}`, "PUT", { name: "Somebody Else", note: "x" })).status, 200);
  assert.equal((await staffOf(rep.data.id))[0].name, "Itest Linked Rep Renamed");
  assert.equal((await call(`/api/staff/people/${person.id}`, "PUT", { name: "Somebody Else" })).status, 200);
  assert.equal((await staffOf(rep.data.id))[0].name, "Itest Linked Rep Renamed");

  // a person added in Staff with a login takes the login's name; unlinked, the name can be typed again
  const other = (await staffOf(office.data.id))[0];
  assert.equal((await call(`/api/staff/people/${other.id}`, "PUT", { user_id: null, name: "Typed By Hand" })).status, 200);
  assert.equal((await pool.query("SELECT name FROM staff_members WHERE id = $1", [other.id])).rows[0].name, "Typed By Hand");
  assert.equal((await call(`/api/staff/people/${other.id}`, "PUT", { user_id: office.data.id })).status, 200);
  assert.equal((await staffOf(office.data.id))[0].name, "Itest Linked Accountant");
});

test("a paused or left login sets the person's last working day; switched back on, the person works again", async () => {
  const stamp = Date.now();
  const rep = await call("/api/users", "POST", { email: `itest-link-off-${stamp}@kadmotors.local`, password: "a-valid-password", name: "Itest Leaving Linked Rep", role: "sales_manager" });
  madeUsers.push(rep.data.id);
  const off = await call(`/api/users/${rep.data.id}/status`, "POST", { status: "offboarded", note: "left" });
  assert.equal(off.status, 200);
  assert.deepEqual({ active: off.data.staff.active, end: off.data.staff.end_date }, { active: false, end: yerevanToday() });
  let [person] = await staffOf(rep.data.id);
  assert.deepEqual([person.active, person.end_date], [false, yerevanToday()]);
  const history = (await call(`/api/staff/people/${person.id}/history`)).data.entries;
  assert.ok(history.some((h) => h.action === "pay_settings_changed" && h.after?.active === false && h.after?.end_date === yerevanToday()));
  // a second "off" changes nothing
  assert.equal((await call(`/api/users/${rep.data.id}/status`, "POST", { status: "paused" })).data.staff, null);

  const on = await call(`/api/users/${rep.data.id}/status`, "POST", { status: "active" });
  assert.deepEqual({ active: on.data.staff.active, end: on.data.staff.end_date }, { active: true, end: null });
  [person] = await staffOf(rep.data.id);
  assert.deepEqual([person.active, person.end_date], [true, null]);

  // an end date typed in Staff beforehand is kept
  await pool.query("UPDATE staff_members SET end_date = '2020-01-31' WHERE id = $1", [person.id]);
  assert.equal((await call(`/api/users/${rep.data.id}/status`, "POST", { status: "paused" })).data.staff.end_date, "2020-01-31");
});
