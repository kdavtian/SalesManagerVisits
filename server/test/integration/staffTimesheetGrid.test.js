// The team timesheet grid (owner, 2026-12-02: "like the old Excel Tabel"): the whole team x the days in one answer with the Payroll numbers,
// who sees and marks which row, many days at once in one transaction with one log line per changed day, "confirm the not-checked days", and
// the .xlsx for the roles that see everybody's pay.
import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, testBaseUrl } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { computeMonthPay, marksOf } from "../../src/money/payroll.js";
import { cellCode, MAX_BULK_MARKS } from "../../src/team/staffTimesheet.js";

const OCT = "2026-10"; // a past month: Sundays 4, 11, 18, 25; 27 working days
let cookies = {};
const ids = {};
const users = {};
const api = (who, path, method = "GET", body) => apiRequest(`/api/staff${path}`, { method, cookie: cookies[who], body });
const grid = async (who, month = OCT) => (await api(who, `/timesheet?month=${month}`)).data;
const bulk = (who, marks, extra = {}) => api(who, "/days/bulk", "POST", { month: OCT, marks, ...extra });
const auditCount = async () =>
  Number((await pool.query("SELECT count(*) FROM staff_audit WHERE action = 'day_marked' AND staff_id = ANY($1)", [Object.values(ids)])).rows[0].count);
const markOf = async (staffId, day) => (await pool.query("SELECT status, note FROM staff_days WHERE staff_id = $1 AND day = $2", [staffId, day])).rows[0] ?? null;

test.before(async () => {
  await startTestServer();
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'GridIT%'");
  users.admin = await createUser("admin");
  users.accountant = await createUser("accountant", { name: "ITest GR Accountant" });
  users.director = await createUser("sales_director", { name: "ITest GR Director" }); // a person with a login carries the login's name
  users.rep = await createUser("sales_manager", { name: "ITest GR Rep" });
  users.rep2 = await createUser("sales_manager", { name: "ITest GR Rep Two" });
  for (const [k, u] of Object.entries(users)) cookies[k] = await loginAs(u.email);
  const mk = async (body) => {
    const r = await api("admin", "/people", "POST", { start_date: "2025-01-01", fixed_salary_amd: 270000, ...body });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  ids.boss = await mk({ name: "ITest GR Director", position: "GridIT Director", kind: "director", user_id: users.director.id, fixed_salary_amd: 300000 });
  ids.rep = await mk({ name: "ITest GR Rep", position: "GridIT SM", kind: "rep", reports_to: ids.boss, user_id: users.rep.id, paid_dayoffs_per_month: 1 });
  ids.rep2 = await mk({ name: "ITest GR Rep Two", position: "GridIT SM2", kind: "rep", reports_to: ids.boss, user_id: users.rep2.id });
  ids.acc = await mk({ name: "ITest GR Accountant Person", position: "GridIT Accountant", kind: "office", user_id: users.accountant.id });
  ids.late = await mk({ name: "ITest GR Late Starter", position: "GridIT Late", kind: "office", start_date: "2026-10-10" });
  ids.leaver = await mk({ name: "ITest GR Leaver", position: "GridIT Leaver", kind: "office", end_date: "2026-10-15", active: false });
});
test.after(async () => {
  await pool.query("DROP TRIGGER IF EXISTS itest_grid_fail ON staff_audit").catch(() => {});
  await pool.query("DELETE FROM staff_audit WHERE staff_name LIKE 'ITest GR%'");
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'GridIT%'");
  await cleanupAll();
  await stopTestServer();
});

test("the grid: every day of the month, one row per person on the Payroll list, the same numbers as the person's pay", async () => {
  await api("accountant", `/people/${ids.rep}/days/2026-10-01`, "PUT", { status: "sick", note: "Flu" });
  await api("accountant", `/people/${ids.rep}/days/2026-10-02`, "PUT", { status: "half_day" });
  await api("accountant", `/people/${ids.rep}/days/2026-10-04`, "PUT", { status: "extra" });
  const g = await grid("accountant");
  assert.equal(g.month, OCT);
  assert.equal(g.days.length, 31);
  assert.deepEqual(g.days[3], { date: "2026-10-04", wd: 6, off: true, holiday: false }, "4 October is a Sunday (Monday = 0)");
  assert.equal(g.can_export, true);
  const mine = g.rows.filter((r) => Object.values(ids).includes(r.id));
  assert.equal(mine.length, 6, "the leaver is on the month he worked part of");
  assert.equal((await grid("accountant", "2026-11")).rows.find((r) => r.id === ids.leaver), undefined, "and not on the month after");
  const payroll = (await api("accountant", `/payroll?month=${OCT}`)).data.rows;
  for (const row of mine) {
    const pay = (await api("accountant", `/people/${row.id}/pay?month=${OCT}`)).data;
    const list = payroll.find((r) => r.id === row.id);
    for (const k of ["paid_days", "extra_days", "unpaid_days", "unchecked_days", "total", "paid", "balance", "working_days", "daily_rate"]) {
      assert.equal(row[k], pay[k], `${row.name} ${k}`);
      assert.equal(row[k], list[k], `${row.name} ${k} = the Payroll list`);
    }
    assert.equal(row.days.length, 31);
    row.days.forEach((d, i) => {
      assert.equal(d.state, pay.days[i].state, `${row.name} ${d.date}`);
      assert.equal(d.mark ?? null, pay.days[i].mark);
      assert.equal(d.checked !== false, pay.days[i].checked);
    });
  }
  // and the pure rule itself, for the rep (office-like: not visit-based)
  const rep = mine.find((r) => r.id === ids.rep);
  const direct = computeMonthPay(
    { fixed_salary_amd: 270000, visit_based: false, paid_dayoffs_per_month: 1, commission_basis: "none", start_date: "2025-01-01" },
    OCT, { today: g.today, holidays: new Set(), marks: await marksOf(ids.rep, OCT) }
  );
  assert.equal(rep.paid_days, direct.paid_days);
  assert.equal(rep.unpaid_days, direct.unpaid_days, "the grid's unpaid days are payroll's own count");
  assert.equal(rep.total, direct.total);
  assert.equal(rep.unpaid_days, 1.5, "sick 1 + half day 0.5");
  assert.equal(rep.extra_days, 1);
  assert.equal(rep.days[0].note, "Flu", "the accountant marks the rep: she sees the note");
  const late = mine.find((r) => r.id === ids.late);
  assert.equal(late.days[4].state, "outside");
  // the footer is the sum of the rows
  for (const k of ["paid_days", "unpaid_days", "unchecked_days", "total", "balance"]) assert.equal(g.totals[k], g.rows.reduce((s, r) => s + r[k], 0), k);
});

test("scope: a rep sees only his own row (read-only), a boss his people (his own row read-only), the accountant everyone and marks her own row too", async () => {
  const rep = await grid("rep");
  assert.deepEqual(rep.rows.map((r) => r.id), [ids.rep]);
  assert.equal(rep.rows[0].can_mark, false);
  assert.equal(rep.rows[0].mark_block, "own");
  assert.equal(rep.rows[0].is_self, true);
  assert.equal(rep.rows[0].days[0].mark, "sick", "he sees the kind of his day");
  assert.equal(rep.rows[0].days[0].note, undefined, "but not the note");
  assert.equal(rep.can_export, false);
  const boss = await grid("director");
  assert.deepEqual(boss.rows.map((r) => r.id).sort(), [ids.boss, ids.rep, ids.rep2].sort());
  assert.equal(boss.rows.find((r) => r.id === ids.rep).can_mark, true);
  assert.equal(boss.rows.find((r) => r.id === ids.boss).mark_block, "own");
  assert.equal(boss.can_export, false);
  const acc = await grid("accountant");
  const own = acc.rows.find((r) => r.id === ids.acc);
  assert.equal(own.is_self, true);
  assert.equal(own.can_mark, true, "owner 2026-12-02 (#729): the accountant marks her own days");
  assert.equal(own.mark_block, null);
  assert.ok(acc.rows.filter((r) => Object.values(ids).includes(r.id)).every((r) => r.can_mark));
});

test("bulk: allowed marks are written, the others skipped with the reason; one log line per changed day; the same again changes nothing", async () => {
  const logBefore = await auditCount();
  const marks = [
    { staff_id: ids.rep, day: "2026-10-05", status: "vacation" },
    { staff_id: ids.rep2, day: "2026-10-05", status: "sick", note: "Flu" },
    { staff_id: ids.rep, day: "2026-10-11", status: "completed" }, // a Sunday: "worked" over a row skips its Sundays (only "extra" goes there)
    { staff_id: ids.rep, day: "2026-10-11", status: "completed" }, // the same day again: the first one decides
    { staff_id: ids.acc, day: "2026-10-05", status: "completed" }, // her own row: hers to mark too (#729), logged like any other
    { staff_id: ids.rep, day: "2026-11-02", status: "completed" }, // not this month
    { staff_id: ids.rep, day: "2026-10-32", status: "completed" },
    { staff_id: ids.rep, day: "bogus", status: "completed" },
    { staff_id: ids.late, day: "2026-10-06", status: "completed" }, // before he started
    { staff_id: ids.leaver, day: "2026-10-20", status: "completed" }, // after he left
    { staff_id: ids.rep, day: "2026-10-06", status: "bogus" },
    { staff_id: ids.rep, day: "2026-10-07", status: "extra" }, // a working day is not "worked on a day off"
    { staff_id: ids.rep, day: "2026-10-05", status: "sick" }, // the same day twice
    { staff_id: 999999999, day: "2026-10-05", status: "completed" },
  ];
  const r = await bulk("accountant", marks);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.applied, 3);
  assert.equal(r.data.unchanged, 0);
  const reasons = r.data.skipped.map((s) => `${s.staff_id}:${s.day}:${s.reason}`);
  assert.deepEqual(reasons, [
    `${ids.rep}:2026-10-11:non_working_day`, `${ids.rep}:2026-10-11:duplicate`, `${ids.rep}:2026-11-02:bad_date`,
    `${ids.rep}:2026-10-32:bad_date`, `${ids.rep}:bogus:bad_date`, `${ids.late}:2026-10-06:outside`, `${ids.leaver}:2026-10-20:outside`,
    `${ids.rep}:2026-10-06:unknown_status`, `${ids.rep}:2026-10-07:working_day`, `${ids.rep}:2026-10-05:duplicate`, `999999999:2026-10-05:not_allowed`,
  ]);
  assert.deepEqual(await markOf(ids.rep, "2026-10-05"), { status: "vacation", note: null });
  assert.deepEqual(await markOf(ids.rep2, "2026-10-05"), { status: "sick", note: "Flu" });
  assert.deepEqual(await markOf(ids.acc, "2026-10-05"), { status: "completed", note: null });
  assert.equal(await markOf(ids.rep, "2026-10-11"), null);
  assert.equal((await auditCount()) - logBefore, 3, "one log line per changed day (her own day too)");
  const { rows } = await pool.query("SELECT after, actor_name FROM staff_audit WHERE staff_id = $1 AND action = 'day_marked' ORDER BY id DESC LIMIT 1", [ids.rep2]);
  assert.deepEqual(rows[0].after, { day: "2026-10-05", status: "sick", note: "Flu" });
  assert.equal(rows[0].actor_name, "ITest GR Accountant");
  // the same again (a note left out keeps the note): nothing written, nothing logged
  const again = await bulk("accountant", [{ staff_id: ids.rep, day: "2026-10-05", status: "vacation" }, { staff_id: ids.rep2, day: "2026-10-05", status: "sick" }, { staff_id: ids.rep2, day: "2026-10-06", status: null }]);
  assert.equal(again.status, 200);
  assert.deepEqual([again.data.applied, again.data.unchanged, again.data.skipped.length], [0, 3, 0]);
  assert.equal((await auditCount()) - logBefore, 3);
  // "worked on a day off" goes on a Sunday; clearing works like the one-day sheet
  const sun = await bulk("accountant", [{ staff_id: ids.rep2, day: "2026-10-11", status: "extra" }, { staff_id: ids.rep2, day: "2026-10-05", status: null }]);
  assert.deepEqual([sun.data.applied, sun.data.skipped.length], [2, 0]);
  assert.equal((await markOf(ids.rep2, "2026-10-11")).status, "extra");
  assert.equal(await markOf(ids.rep2, "2026-10-05"), null);
});

test("bulk scope: a boss marks his people only; a rep marks nobody", async () => {
  const boss = await bulk("director", [
    { staff_id: ids.rep, day: "2026-10-08", status: "completed" },
    { staff_id: ids.boss, day: "2026-10-08", status: "completed" },
    { staff_id: ids.acc, day: "2026-10-08", status: "completed" },
  ]);
  assert.equal(boss.data.applied, 1);
  assert.deepEqual(boss.data.skipped.map((s) => s.reason), ["own", "not_allowed"]);
  const rep = await bulk("rep", [{ staff_id: ids.rep, day: "2026-10-09", status: "completed" }, { staff_id: ids.rep2, day: "2026-10-09", status: "completed" }]);
  assert.equal(rep.status, 200);
  assert.equal(rep.data.applied, 0);
  assert.deepEqual(rep.data.skipped.map((s) => s.reason), ["own", "not_allowed"]);
  assert.equal(await markOf(ids.rep2, "2026-10-09"), null);
});

test("bulk input: too many days, none, or a bad month is a 400", async () => {
  const many = Array.from({ length: MAX_BULK_MARKS + 1 }, () => ({ staff_id: ids.rep, day: "2026-10-05", status: "completed" }));
  assert.equal((await bulk("accountant", many)).status, 400);
  assert.equal((await bulk("accountant", [])).status, 400);
  assert.equal((await api("accountant", "/days/bulk", "POST", { month: "2026-13", marks: [{ staff_id: ids.rep, day: "2026-10-05", status: "completed" }] })).status, 400);
  assert.equal((await api("accountant", "/days/bulk", "POST", { month: OCT, marks: "x" })).status, 400);
});

test("bulk is one transaction: a failure in the middle leaves no mark and no log line", async () => {
  // a trigger that fails the log line of the second mark (as a lost connection or a full disk would)
  await pool.query(`CREATE OR REPLACE FUNCTION itest_grid_fail() RETURNS trigger AS $$
    BEGIN IF NEW.after->>'note' = 'ITEST_FAIL' THEN RAISE EXCEPTION 'forced failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await pool.query("CREATE TRIGGER itest_grid_fail BEFORE INSERT ON staff_audit FOR EACH ROW EXECUTE FUNCTION itest_grid_fail()");
  try {
    const logBefore = await auditCount();
    const r = await bulk("accountant", [
      { staff_id: ids.rep2, day: "2026-10-12", status: "completed" },
      { staff_id: ids.rep2, day: "2026-10-13", status: "sick", note: "ITEST_FAIL" },
      { staff_id: ids.rep2, day: "2026-10-14", status: "completed" },
    ]);
    assert.equal(r.status, 500);
    for (const d of ["2026-10-12", "2026-10-13", "2026-10-14"]) assert.equal(await markOf(ids.rep2, d), null, d);
    assert.equal(await auditCount(), logBefore);
  } finally {
    await pool.query("DROP TRIGGER IF EXISTS itest_grid_fail ON staff_audit");
    await pool.query("DROP FUNCTION IF EXISTS itest_grid_fail()");
  }
});

test("bulk: a mark without a status is refused (only an explicit null clears the day)", async () => {
  await api("accountant", `/people/${ids.rep2}/days/2026-10-15`, "PUT", { status: "vacation" });
  const r = await bulk("accountant", [{ staff_id: ids.rep2, day: "2026-10-15" }, { staff_id: ids.rep2, day: "2026-10-16", note: "only a note" }]);
  assert.equal(r.status, 200);
  assert.equal(r.data.applied, 0);
  assert.deepEqual(r.data.skipped.map((x) => `${x.day}:${x.reason}`), ["2026-10-15:unknown_status", "2026-10-16:unknown_status"]);
  assert.equal((await markOf(ids.rep2, "2026-10-15")).status, "vacation", "not cleared");
  assert.equal((await bulk("accountant", [{ staff_id: ids.rep2, day: "2026-10-15", status: null }])).data.applied, 1);
  assert.equal(await markOf(ids.rep2, "2026-10-15"), null);
});

// A mark written by somebody else WHILE the bulk request runs: an uncommitted row of another connection that the request has to wait for.
async function whileAnotherMarks(staffId, day, status, request) {
  const other = await pool.connect();
  try {
    await other.query("BEGIN");
    await other.query("INSERT INTO staff_days (staff_id, day, status) VALUES ($1, $2, $3)", [staffId, day, status]);
    const pending = request();
    // wait until the request is blocked on that row, then let the other mark commit
    for (let i = 0; i < 100; i++) {
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows[0].n > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await other.query("COMMIT");
    return await pending;
  } finally {
    other.release();
  }
}

test("only_unmarked never overwrites a mark made while the request runs; a plain mark writes over it and logs what was there", async () => {
  const r = await whileAnotherMarks(ids.rep2, "2026-10-19", "sick", () =>
    bulk("accountant", [{ staff_id: ids.rep2, day: "2026-10-19", status: "completed" }, { staff_id: ids.rep2, day: "2026-10-20", status: "completed" }], { only_unmarked: true })
  );
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.applied, 1);
  assert.deepEqual(r.data.skipped, [{ staff_id: ids.rep2, day: "2026-10-19", reason: "already_marked" }]);
  assert.equal((await markOf(ids.rep2, "2026-10-19")).status, "sick", "the other mark stays");
  const logged = await pool.query("SELECT count(*)::int AS n FROM staff_audit WHERE staff_id = $1 AND action = 'day_marked' AND after->>'day' = '2026-10-19'", [ids.rep2]);
  assert.equal(logged.rows[0].n, 0, "nothing logged for the day not written");
  const plain = await whileAnotherMarks(ids.rep2, "2026-10-21", "sick", () => bulk("accountant", [{ staff_id: ids.rep2, day: "2026-10-21", status: "vacation" }]));
  assert.equal(plain.data.applied, 1);
  assert.equal((await markOf(ids.rep2, "2026-10-21")).status, "vacation");
  const { rows } = await pool.query("SELECT before, after FROM staff_audit WHERE staff_id = $1 AND action = 'day_marked' ORDER BY id DESC LIMIT 1", [ids.rep2]);
  assert.deepEqual([rows[0].before?.status, rows[0].after.status], ["sick", "vacation"], "the log has the mark it replaced");
  for (const d of ["2026-10-19", "2026-10-20", "2026-10-21"]) await api("accountant", `/people/${ids.rep2}/days/${d}`, "PUT", { status: null });
});

test("confirm the not-checked days: each becomes what the automatic rule decided (worked / absent), pay does not change; a day marked meanwhile is not overwritten", async () => {
  // a visit-based rep with an approved plan of two customers on the 7th, none visited: below the plan, the rule does not pay that day
  const u = await createUser("sales_manager", { name: "ITest GR Visit Rep" });
  const vb = (await api("admin", "/people", "POST", { name: "ITest GR Visit Rep", position: "GridIT VB", kind: "rep", reports_to: ids.boss, user_id: u.id, start_date: "2025-01-01", fixed_salary_amd: 270000, visit_based: true })).data.id;
  const c1 = (await createCustomer({ created_by: u.id, assigned_manager_id: u.id })).id;
  const c2 = (await createCustomer({ created_by: u.id, assigned_manager_id: u.id })).id;
  await pool.query("INSERT INTO visit_plans (user_id, plan_date, customer_ids, status, created_by) VALUES ($1, '2026-10-07', $2, 'approved', $1)", [u.id, [c1, c2]]);
  try {
    const g0 = await grid("accountant");
    const vb0 = g0.rows.find((r) => r.id === vb);
    const rep20 = g0.rows.find((r) => r.id === ids.rep2);
    assert.equal(vb0.days[6].state, "unpaid", "the 7th: below the visit plan");
    assert.equal(vb0.days[6].checked, false, "and nobody checked it");
    assert.equal(vb0.unpaid_days, 1);
    const open = (row) => row.days.filter((d) => d.checked === false);
    assert.equal(open(vb0).length, vb0.unchecked_days);
    assert.ok(open(rep20).length > 20);
    // somebody marks one of rep2's after the grid was loaded
    await api("director", `/people/${ids.rep2}/days/${open(rep20)[0].date}`, "PUT", { status: "unpaid" });
    const marks = [...open(vb0), ...open(rep20)].map((d, i) => ({ staff_id: i < open(vb0).length ? vb : ids.rep2, day: d.date }));
    marks.push({ staff_id: vb, day: "2026-10-04" }); // a Sunday: not a not-checked day
    // a stale status sent by an old screen is ignored: the kind is the rule's
    marks[0] = { ...marks[0], status: "completed" };
    const r = await bulk("accountant", marks, { confirm_unchecked: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.applied, open(vb0).length + open(rep20).length - 1);
    assert.deepEqual(r.data.confirmed, { completed: r.data.applied - 1, unpaid: 1 });
    assert.deepEqual(r.data.skipped, [{ staff_id: ids.rep2, day: open(rep20)[0].date, reason: "already_marked" }, { staff_id: vb, day: "2026-10-04", reason: "already_checked" }]);
    assert.equal((await markOf(ids.rep2, open(rep20)[0].date)).status, "unpaid", "the boss's mark stays");
    assert.equal((await markOf(vb, "2026-10-07")).status, "unpaid", "the below-plan day is confirmed as absent, not as worked");
    assert.equal((await markOf(vb, "2026-10-08")).status, "completed");
    const g1 = await grid("accountant");
    const vb1 = g1.rows.find((r) => r.id === vb);
    const rep21 = g1.rows.find((r) => r.id === ids.rep2);
    assert.equal(vb1.unchecked_days, 0);
    assert.equal(rep21.unchecked_days, 0);
    for (const k of ["total", "paid_days", "unpaid_days", "day_pay", "balance"]) assert.equal(vb1[k], vb0[k], `the visit-based rep's ${k} is the same before and after`);
    assert.equal(vb1.days[6].state, "unpaid");
    assert.equal(rep21.paid_days, rep20.paid_days - 1, "rep2: the same pay, minus the day the boss marked absent");
    // a visit-rule person without a login: confirming would store absences that stay after the login is linked -- left for a person
    await pool.query("UPDATE staff_members SET user_id = NULL WHERE id = $1", [vb]);
    const noLogin = await bulk("accountant", [{ staff_id: vb, day: "2026-10-09" }], { confirm_unchecked: true });
    assert.deepEqual(noLogin.data.skipped, [{ staff_id: vb, day: "2026-10-09", reason: "no_login" }]);
    assert.ok((await grid("accountant")).rows.find((r) => r.id === vb).visits_unknown);
    await pool.query("UPDATE staff_members SET user_id = $2 WHERE id = $1", [vb, u.id]);
    // again: nothing left to confirm
    const again = await bulk("accountant", marks, { confirm_unchecked: true });
    assert.equal(again.data.applied, 0);
    assert.ok(again.data.skipped.every((x) => ["already_marked", "already_checked"].includes(x.reason)));
  } finally {
    await pool.query("DELETE FROM visit_plans WHERE user_id = $1", [u.id]);
    await pool.query("DELETE FROM staff_audit WHERE staff_id = $1", [vb]);
    await pool.query("DELETE FROM staff_members WHERE id = $1", [vb]);
  }
});

test("the one-day mark refuses a day outside the start / end dates too (clearing stays allowed)", async () => {
  const r = await api("accountant", `/people/${ids.late}/days/2026-10-06`, "PUT", { status: "completed" });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, "outside");
  assert.equal((await api("accountant", `/people/${ids.late}/days/2026-10-06`, "PUT", { status: null })).status, 200);
});

test("the .xlsx: the accountant gets the month with Armenian codes and totals; a rep and a boss get 403", async () => {
  const get = (who) => fetch(`${testBaseUrl()}/api/staff/timesheet.xlsx?month=${OCT}`, { headers: { Cookie: cookies[who] } });
  assert.equal((await get("rep")).status, 403);
  assert.equal((await get("director")).status, 403);
  const res = await get("accountant");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /spreadsheetml/);
  assert.match(res.headers.get("content-disposition"), /timesheet-2026-10\.xlsx/);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const ws = wb.worksheets[0];
  assert.match(String(ws.getCell("A1").value), /Տաբել · Հոկտեմբեր 2026/);
  assert.equal(ws.getRow(2).getCell(3).value, 1, "day 1 in the first day column");
  assert.equal(ws.getRow(3).getCell(3).value, "Հի", "1 October 2026 is a Thursday (Հինգշաբթի)");
  let repRow = null;
  ws.eachRow((row) => {
    if (row.getCell(1).value === "ITest GR Rep") repRow = row;
  });
  assert.ok(repRow, "the rep's row");
  const day = (n) => repRow.getCell(2 + n).value;
  assert.equal(day(1), "Հվ", "sick");
  assert.equal(day(2), "½");
  assert.equal(day(4), "+1", "worked on a Sunday");
  assert.equal(day(5), "Ար", "vacation (bulk)");
  assert.ok(!day(11), "a plain Sunday is empty");
  assert.equal(day(9), "Ա*", "a past day nobody checked, paid by the rule");
  const g = (await grid("accountant")).rows.find((r) => r.id === ids.rep);
  assert.equal(repRow.getCell(2 + 31 + 1).value, g.paid_days + g.extra_days);
  // day counts are General (Excel shows 22 / 21.5, never "22."), money "#,##0"
  for (const i of [1, 2, 3]) assert.ok([undefined, "General"].includes(repRow.getCell(2 + 31 + i).numFmt), `day total ${i}: ${repRow.getCell(2 + 31 + i).numFmt}`);
  assert.equal(repRow.getCell(2 + 31 + 2).value, 1.5, "sick 1 + half day 0.5");
  assert.equal(repRow.getCell(2 + 31 + 4).numFmt, "#,##0");
  assert.equal(repRow.getCell(2 + 31 + 4).value, g.total);
  assert.equal(repRow.getCell(2 + 31 + 5).value, g.balance);
  // the codes the file uses for each kind
  assert.equal(cellCode({ state: "outside" }), "—");
  assert.equal(cellCode({ state: "unpaid", checked: false }), "Բց*");
});
