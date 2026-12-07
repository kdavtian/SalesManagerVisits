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

test("a login that left sets the person's last working day; back on in the same month, the person works again; a pause is leave", async () => {
  const stamp = Date.now();
  const rep = await call("/api/users", "POST", { email: `itest-link-off-${stamp}@kadmotors.local`, password: "a-valid-password", name: "Itest Leaving Linked Rep", role: "sales_manager" });
  madeUsers.push(rep.data.id);
  // a pause is leave, not leaving: the person stays on pay
  assert.equal((await call(`/api/users/${rep.data.id}/status`, "POST", { status: "paused" })).data.staff, null);
  let [person] = await staffOf(rep.data.id);
  assert.deepEqual([person.active, person.end_date], [true, null]);
  assert.equal((await call(`/api/users/${rep.data.id}/status`, "POST", { status: "active" })).data.staff, null);

  const off = await call(`/api/users/${rep.data.id}/status`, "POST", { status: "offboarded", note: "left" });
  assert.equal(off.status, 200);
  assert.deepEqual({ active: off.data.staff.active, end: off.data.staff.end_date }, { active: false, end: yerevanToday() });
  [person] = await staffOf(rep.data.id);
  assert.deepEqual([person.active, person.end_date], [false, yerevanToday()]);
  const history = (await call(`/api/staff/people/${person.id}/history`)).data.entries;
  assert.ok(history.some((h) => h.action === "pay_settings_changed" && h.after?.active === false && h.after?.end_date === yerevanToday()));
  // the same status again changes nothing
  assert.equal((await call(`/api/users/${rep.data.id}/status`, "POST", { status: "offboarded" })).data.staff, null);

  const on = await call(`/api/users/${rep.data.id}/status`, "POST", { status: "active" });
  assert.deepEqual({ active: on.data.staff.active, end: on.data.staff.end_date }, { active: true, end: null });
  [person] = await staffOf(rep.data.id);
  assert.deepEqual([person.active, person.end_date], [true, null]);
  // "active" on an active login never switches on a person switched off in Staff
  await pool.query("UPDATE staff_members SET active = false, end_date = $2 WHERE id = $1", [person.id, yerevanToday()]);
  assert.equal((await call(`/api/users/${rep.data.id}/status`, "POST", { status: "active" })).data.staff, null);
  assert.equal((await staffOf(rep.data.id))[0].active, false);
  await pool.query("UPDATE staff_members SET active = true, end_date = NULL WHERE id = $1", [person.id]);

  // an end date typed in Staff beforehand is kept; a return after an earlier month is decided in Staff, no month is rewritten here
  await pool.query("UPDATE staff_members SET end_date = '2020-01-31' WHERE id = $1", [person.id]);
  assert.equal((await call(`/api/users/${rep.data.id}/status`, "POST", { status: "offboarded" })).data.staff.end_date, "2020-01-31");
  const back = await call(`/api/users/${rep.data.id}/status`, "POST", { status: "active" });
  assert.equal(back.data.staff.check, true);
  [person] = await staffOf(rep.data.id);
  assert.deepEqual([person.active, person.end_date], [false, "2020-01-31"]);
});

test("a person already in Staff under the same name is linked, not made twice; an unrelated profile save renames nobody; an empty shell goes with its login", async () => {
  const stamp = Date.now();
  const name = `Itest Typed First ${stamp}`;
  const typed = await call("/api/staff/people", "POST", { name, position: `ITestLink ${stamp}`, kind: "rep", fixed_salary_amd: 150000 });
  assert.equal(typed.status, 201);
  const rep = await call("/api/users", "POST", { email: `itest-link-same-${stamp}@kadmotors.local`, password: "a-valid-password", name, role: "sales_manager", position: `ITestLink ${stamp}` });
  madeUsers.push(rep.data.id);
  assert.equal(rep.data.staff_id, typed.data.id);
  const people = await staffOf(rep.data.id);
  assert.equal(people.length, 1);
  assert.equal(people[0].salary, 150000);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM staff_members WHERE name = $1", [name])).rows[0].n, 1);

  // the names differ (typed differently in Staff before): a phone change in Admin leaves the Staff name; a real rename carries over, logged
  await pool.query("UPDATE staff_members SET name = $2 WHERE id = $1", [typed.data.id, `${name} Full`]);
  assert.equal((await call(`/api/users/${rep.data.id}`, "PATCH", { name, phone: "091000000" })).status, 200);
  assert.equal((await staffOf(rep.data.id))[0].name, `${name} Full`);
  assert.equal((await call(`/api/users/${rep.data.id}`, "PATCH", { name: `${name} New` })).status, 200);
  assert.equal((await staffOf(rep.data.id))[0].name, `${name} New`);
  const history = (await call(`/api/staff/people/${typed.data.id}/history`)).data.entries;
  assert.ok(history.some((h) => h.after?.name === `${name} New` && h.before?.name === `${name} Full`));

  // deleting a login: a person with pay stays (unlinked); a shell nobody ever set pay for goes with it
  assert.equal((await call(`/api/users/${rep.data.id}`, "DELETE")).status, 204);
  assert.equal((await pool.query("SELECT user_id FROM staff_members WHERE id = $1", [typed.data.id])).rows[0].user_id, null);
  await pool.query("DELETE FROM staff_members WHERE id = $1", [typed.data.id]);
  const shell = await call("/api/users", "POST", { email: `itest-link-shell-${stamp}@kadmotors.local`, password: "a-valid-password", name: `Itest Shell ${stamp}`, role: "sales_manager" });
  assert.ok(shell.data.staff_id);
  assert.equal((await call(`/api/users/${shell.data.id}`, "DELETE")).status, 204);
  assert.equal((await pool.query("SELECT 1 FROM staff_members WHERE id = $1", [shell.data.staff_id])).rowCount, 0);
});
