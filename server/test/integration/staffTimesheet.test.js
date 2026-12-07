// Timesheet for the accountant (owner, 2026-12-02): who marks days, the new day kinds and what each does to pay, notes kept with who
// marked, "not checked" days, a person who left still in the month he worked, and salary changes that apply from the month they are made.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { computeMonthPay } from "../../src/money/payroll.js";
import { termsInForce } from "../../src/money/salaryHistory.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

// October 2026: 27 working days (Sundays 4, 11, 18, 25)
const OCT = "2026-10";
const OFFICE = { fixed_salary_amd: 270000, visit_based: false, min_visit_pct: null, paid_dayoffs_per_month: 1, commission_basis: "none", commission_pct: 0 };
const RATE = 270000 / 27; // 10,000 a day

test("each day kind's pay: sick unpaid and not from the allowance, vacation paid, half day = half, Sunday work = one extra day", () => {
  const marks = new Map([
    ["2026-10-01", "sick"],
    ["2026-10-02", "dayoff"], // the one paid day off of the allowance: sick did not use it
    ["2026-10-03", "vacation"],
    ["2026-10-04", "extra"], // a Sunday: worked on a day off
    ["2026-10-05", "half_day"],
    ["2026-10-06", { status: "unpaid", note: "no show", marked_by_name: "Acc", marked_at: "2026-10-06T10:00:00Z" }],
  ]);
  const pay = computeMonthPay(OFFICE, OCT, { today: "2026-10-31", holidays: new Set(), marks });
  const st = (d) => pay.days.find((x) => x.date === d);
  assert.equal(st("2026-10-01").state, "sick");
  assert.equal(st("2026-10-02").state, "dayoff_paid", "sick does not consume the paid day-off allowance");
  assert.equal(st("2026-10-03").state, "vacation");
  assert.equal(st("2026-10-04").state, "extra");
  assert.equal(st("2026-10-05").state, "half");
  assert.equal(st("2026-10-06").state, "unpaid");
  assert.equal(st("2026-10-06").note, "no show", "a mark object carries its note");
  // 27 working days: 1 sick + 1 unpaid = 0, half = 0.5, the other 24 = 1 each (day off + vacation + 22 unmarked) -> 24.5; + 1 extra
  assert.equal(pay.paid_days, 24.5);
  assert.equal(pay.extra_days, 1);
  assert.equal(pay.day_pay, Math.round(RATE * 25.5));
  // 27 working days, 5 marked -> 22 nobody marked; today (the 31st) is not over, so 21 are "not checked" (still paid)
  assert.equal(pay.unchecked_days, 21);
  assert.equal(st("2026-10-07").checked, false);
  assert.equal(st("2026-10-31").checked, true, "today is never 'not checked'");
  assert.equal(st("2026-10-01").checked, true);
  assert.equal(st("2026-10-11").checked, true, "a Sunday needs no check");
  // two sick days then two days off with an allowance of 1: the second day off is over the allowance
  const two = computeMonthPay(OFFICE, OCT, { today: "2026-10-31", marks: new Map([["2026-10-01", "sick"], ["2026-10-02", "sick"], ["2026-10-03", "dayoff"], ["2026-10-05", "dayoff"]]) });
  assert.equal(two.days.find((x) => x.date === "2026-10-03").state, "dayoff_paid");
  assert.equal(two.days.find((x) => x.date === "2026-10-05").state, "dayoff_unpaid");
  // work on a Sunday outside the employment is not paid
  const late = computeMonthPay({ ...OFFICE, start_date: "2026-10-10" }, OCT, { today: "2026-10-31", marks: new Map([["2026-10-04", "extra"]]) });
  assert.equal(late.extra_days, 0);
});

test("only the explicit 'extra' pays a Sunday / holiday: an old 'completed' there, or a holiday added later, is no silent +1", () => {
  // a legacy "completed" on a Sunday (before 2026-12-02) and a "completed" working day that later became a holiday
  const marks = new Map([["2026-10-04", "completed"], ["2026-10-07", "completed"]]);
  const before = computeMonthPay(OFFICE, OCT, { today: "2026-10-31", marks });
  assert.equal(before.days.find((x) => x.date === "2026-10-04").state, "off");
  assert.equal(before.extra_days, 0);
  const holiday = computeMonthPay(OFFICE, OCT, { today: "2026-10-31", marks, holidays: new Set(["2026-10-07"]) });
  assert.equal(holiday.days.find((x) => x.date === "2026-10-07").state, "off", "the new holiday is a day off, not extra pay");
  assert.equal(holiday.extra_days, 0);
  // "extra" on a day that is a working day again (the holiday removed): a worked day, paid once
  const back = computeMonthPay(OFFICE, OCT, { today: "2026-10-31", marks: new Map([["2026-10-07", "extra"]]) });
  assert.equal(back.days.find((x) => x.date === "2026-10-07").state, "paid");
  assert.equal(back.extra_days, 0);
});

test("today and later days are never 'not checked'; only past working days nobody marked", () => {
  const pay = computeMonthPay({ ...OFFICE, visit_based: true }, OCT, { today: "2026-10-15", marks: new Map() });
  // 1-14 October minus Sundays 4 and 11 = 12 past working days
  assert.equal(pay.unchecked_days, 12);
  assert.ok(pay.days.filter((x) => x.date >= "2026-10-15").every((x) => x.checked));
});

test("salary terms in force for a month: the latest change on or before it, else the first", () => {
  const rows = [
    { effective_month: "2026-09-01", fixed_salary_amd: 200000, commission_pct: 1 },
    { effective_month: "2026-12-01", fixed_salary_amd: 300000, commission_pct: 2 },
  ];
  assert.equal(termsInForce(rows, "2026-10").fixed_salary_amd, 200000);
  assert.equal(termsInForce(rows, "2026-12").fixed_salary_amd, 300000);
  assert.equal(termsInForce(rows, "2027-03").commission_pct, 2);
  assert.equal(termsInForce(rows, "2026-01").fixed_salary_amd, 200000, "before the first row: the first row");
  assert.equal(termsInForce([], "2026-10"), null);
});

// ---- through the API ---------------------------------------------------------------------------------------------------------------------
let admin, accountant, director, repUser, repUser2, ceo, cookies = {}, ids = {};
const api = (who, path, method = "GET", body) => apiRequest(`/api/staff${path}`, { method, cookie: cookies[who], body });
const shiftMonth = (m, delta) => {
  const [y, mo] = m.split("-").map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  accountant = await createUser("accountant", { name: "ITest TS Accountant" });
  director = await createUser("sales_director", { name: "ITest TS Director" }); // a person with a login carries the login's name
  repUser = await createUser("sales_manager", { name: "ITest TS Rep" });
  repUser2 = await createUser("sales_manager", { name: "ITest TS Rep Two" });
  ceo = await createUser("ceo", { name: "ITest TS CEO" });
  for (const [k, u] of Object.entries({ admin, accountant, director, rep: repUser, rep2: repUser2, ceo })) cookies[k] = await loginAs(u.email);
  const mk = async (body) => {
    const r = await api("admin", "/people", "POST", body);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  ids.boss = await mk({ name: "ITest TS Director", position: "TimesheetIT Director", kind: "director", fixed_salary_amd: 300000, user_id: director.id, start_date: "2025-01-01" });
  ids.rep = await mk({ name: "ITest TS Rep", position: "TimesheetIT SM", kind: "rep", reports_to: ids.boss, fixed_salary_amd: 270000, user_id: repUser.id, start_date: "2025-01-01" });
  ids.rep2 = await mk({ name: "ITest TS Rep Two", position: "TimesheetIT SM2", kind: "rep", reports_to: ids.boss, fixed_salary_amd: 270000, user_id: repUser2.id, start_date: "2025-01-01" });
  ids.acc = await mk({ name: "ITest TS Accountant Person", position: "TimesheetIT Accountant", kind: "office", fixed_salary_amd: 270000, user_id: accountant.id, start_date: "2025-01-01" });
  ids.ceo = await mk({ name: "ITest TS CEO Person", position: "TimesheetIT CEO", kind: "executive", fixed_salary_amd: 270000, user_id: ceo.id, start_date: "2025-01-01" });
});
test.after(async () => {
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'TimesheetIT%'");
  await pool.query("DELETE FROM staff_audit WHERE staff_name LIKE 'ITest TS%'");
  await cleanupAll();
  await stopTestServer();
});

test("who marks: the accountant marks anyone, a boss his own people, a rep nobody else; the sheet says why not", async () => {
  const day = "2026-10-08";
  assert.equal((await api("accountant", `/people/${ids.rep}/days/${day}`, "PUT", { status: "completed" })).status, 200);
  assert.equal((await api("accountant", `/people/${ids.boss}/days/${day}`, "PUT", { status: "completed" })).status, 200, "the accountant marks the director too");
  assert.equal((await api("director", `/people/${ids.rep2}/days/${day}`, "PUT", { status: "completed" })).status, 200, "a boss marks his own people");
  assert.equal((await api("director", `/people/${ids.boss}/days/${day}`, "PUT", { status: "sick" })).status, 403, "a boss does not mark himself");
  assert.equal((await api("rep", `/people/${ids.rep2}/days/${day}`, "PUT", { status: "completed" })).status, 403, "a rep cannot mark another rep");
  assert.equal((await api("rep", `/people/${ids.rep}/days/${day}`, "PUT", { status: "completed" })).status, 403, "nor himself");
  const own = (await api("rep", `/people/${ids.rep}/pay?month=${OCT}`)).data;
  assert.equal(own.can_mark, false);
  assert.equal(own.mark_block, "own");
  const people = (await api("accountant", "/people")).data.people;
  assert.ok(people.filter((p) => Object.values(ids).includes(p.id) && p.id !== ids.acc).every((p) => p.can_mark && p.mark_block === null));
});

test("own days: admin, the CEO and the accountant mark their own (owner 2026-12-02), logged in History; a rep or a boss does not", async () => {
  const day = "2026-10-09";
  assert.equal((await api("accountant", `/people/${ids.acc}/days/${day}`, "PUT", { status: "completed" })).status, 200, "the accountant marks herself");
  const own = (await api("accountant", `/people/${ids.acc}/pay?month=${OCT}`)).data;
  assert.equal(own.can_mark, true);
  assert.equal(own.mark_block, null);
  const row = (await api("accountant", "/people")).data.people.find((p) => p.id === ids.acc);
  assert.equal(row.can_mark, true);
  const { rows: logged } = await pool.query("SELECT 1 FROM staff_audit WHERE staff_id = $1 AND action = 'day_marked' AND after->>'day' = $2", [ids.acc, day]);
  assert.equal(logged.length, 1, "her own mark is in her History");
  await api("accountant", `/people/${ids.acc}/days/${day}`, "PUT", { status: null });
  assert.equal((await api("director", `/people/${ids.boss}/days/${day}`, "PUT", { status: "completed" })).status, 403, "a boss does not mark himself");
  assert.equal((await api("rep", `/people/${ids.rep}/days/${day}`, "PUT", { status: "completed" })).status, 403, "a rep does not mark himself");
  assert.equal((await api("ceo", `/people/${ids.ceo}/days/${day}`, "PUT", { status: "completed" })).status, 200, "the CEO marks his own days");
  assert.equal((await api("ceo", `/people/${ids.acc}/days/${day}`, "PUT", { status: "completed" })).status, 200, "admin / the CEO mark the accountant");
  assert.equal((await api("ceo", `/people/${ids.ceo}/pay?month=${OCT}`)).data.can_mark, true);
  await api("ceo", `/people/${ids.ceo}/days/${day}`, "PUT", { status: null });
  await api("ceo", `/people/${ids.acc}/days/${day}`, "PUT", { status: null });
});

test("every day mark set / change / clear is in the person's History, in the same transaction as the mark", async () => {
  const day = "2026-10-20";
  const put = (body) => api("accountant", `/people/${ids.rep2}/days/${day}`, "PUT", body);
  const log = async () => (await pool.query("SELECT before, after, actor_name, staff_name FROM staff_audit WHERE staff_id = $1 AND action = 'day_marked' AND COALESCE(after, before)->>'day' = $2 ORDER BY id", [ids.rep2, day])).rows;
  assert.equal((await put({ status: "sick", note: "Flu" })).status, 200);
  assert.equal((await put({ status: "sick" })).status, 200, "the same again: nothing new to log");
  assert.equal((await put({ status: "vacation" })).status, 200);
  assert.equal((await put({ status: null })).status, 200);
  assert.equal((await put({ status: null })).status, 200, "clearing an empty day: nothing to log");
  const rows = await log();
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].before, null);
  assert.deepEqual(rows[0].after, { day, status: "sick", note: "Flu" });
  assert.deepEqual(rows[1].before, { day, status: "sick", note: "Flu" });
  assert.deepEqual(rows[1].after, { day, status: "vacation", note: "Flu" });
  assert.deepEqual(rows[2].before, { day, status: "vacation", note: "Flu" });
  assert.equal(rows[2].after, null);
  assert.equal(rows[0].actor_name, "ITest TS Accountant");
  assert.equal(rows[0].staff_name, "ITest TS Rep Two");
  // the History sheet (admin / CEO) lists them like the other pay changes
  const hist = (await api("admin", `/people/${ids.rep2}/history`)).data.entries.filter((e) => e.action === "day_marked" && (e.after ?? e.before).day === day);
  assert.equal(hist.length, 3);
  // a refused mark leaves neither a mark nor a log line
  assert.equal((await api("rep", `/people/${ids.rep2}/days/${day}`, "PUT", { status: "sick" })).status, 403);
  assert.equal((await log()).length, 3);
});

test("the notes and who marked are shown only to those who may mark the person, not to the person himself", async () => {
  const day = "2026-10-21";
  assert.equal((await api("accountant", `/people/${ids.rep}/days/${day}`, "PUT", { status: "unpaid", note: "Private reason" })).status, 200);
  const mine = (await api("rep", `/people/${ids.rep}/pay?month=${OCT}`)).data.days.find((x) => x.date === day);
  assert.equal(mine.mark, "unpaid", "the person sees the kind of his day");
  assert.equal(mine.note, undefined);
  assert.equal(mine.marked_by_name, undefined);
  assert.equal(mine.marked_at, undefined);
  const boss = (await api("director", `/people/${ids.rep}/pay?month=${OCT}`)).data.days.find((x) => x.date === day);
  assert.equal(boss.note, "Private reason", "his boss marks him, so he sees the note");
  assert.equal(boss.marked_by_name, "ITest TS Accountant");
  assert.equal((await api("accountant", `/people/${ids.rep}/days/${day}`, "PUT", { status: null })).status, 200);
});

test("new kinds through the API, Sunday work pays one extra day, a Sunday takes only 'worked', impossible dates are refused", async () => {
  const put = (day, body) => api("accountant", `/people/${ids.rep}/days/${day}`, "PUT", body);
  assert.equal((await put("2026-10-12", { status: "sick" })).status, 200);
  assert.equal((await put("2026-10-13", { status: "vacation" })).status, 200);
  assert.equal((await put("2026-10-14", { status: "half_day" })).status, 200);
  assert.equal((await put("2026-10-18", { status: "extra" })).status, 200, "work on a Sunday");
  assert.equal((await put("2026-10-25", { status: "sick" })).status, 400, "a Sunday can only be marked as worked");
  assert.equal((await put("2026-10-25", { status: "completed" })).status, 200, "'worked' sent for a Sunday is stored as the explicit extra");
  assert.equal((await pool.query("SELECT status FROM staff_days WHERE staff_id = $1 AND day = '2026-10-25'", [ids.rep])).rows[0].status, "extra");
  assert.equal((await put("2026-10-25", { status: null })).status, 200);
  assert.equal((await put("2026-10-15", { status: "extra" })).status, 400, "a working day is not 'worked on a day off'");
  assert.equal((await put("2027-02-30", { status: "completed" })).status, 400, "an impossible date is a 400, not a 500");
  assert.equal((await put("2026-13-01", { status: "completed" })).status, 400);
  assert.equal((await put("2026-10-15", { status: "bogus" })).status, 400);
  const pay = (await api("accountant", `/people/${ids.rep}/pay?month=${OCT}`)).data;
  const st = (d) => pay.days.find((x) => x.date === d).state;
  assert.equal(st("2026-10-12"), "sick");
  assert.equal(st("2026-10-13"), "vacation");
  assert.equal(st("2026-10-14"), "half");
  assert.equal(st("2026-10-18"), "extra");
  // 27 working days: sick 0, half 0.5, the rest 1 (2026-10-08 completed, vacation, 23 unmarked) -> 25.5; + 1 Sunday
  assert.equal(pay.paid_days, 25.5);
  assert.equal(pay.extra_days, 1);
  assert.equal(pay.day_pay, Math.round(RATE * 26.5));
  // marked: 8th, 12th, 13th, 14th (the Sunday is not a working day) -> 23 working days not checked
  assert.equal(pay.unchecked_days, 23);
});

test("a note stays when the kind changes, comes back with who marked and when, and is cleared only when emptied", async () => {
  const day = "2026-10-16";
  const put = (body) => api("accountant", `/people/${ids.rep}/days/${day}`, "PUT", body);
  const get = async () => (await api("admin", `/people/${ids.rep}/pay?month=${OCT}`)).data.days.find((x) => x.date === day);
  assert.equal((await put({ status: "sick", note: "Flu, doctor's note" })).status, 200);
  let d = await get();
  assert.equal(d.note, "Flu, doctor's note");
  assert.equal(d.marked_by_name, "ITest TS Accountant");
  assert.ok(d.marked_at);
  assert.equal((await put({ status: "vacation" })).status, 200, "an older phone sends no note");
  d = await get();
  assert.equal(d.mark, "vacation");
  assert.equal(d.note, "Flu, doctor's note", "the note is kept");
  assert.equal((await put({ status: "vacation", note: "Moved to vacation" })).status, 200);
  assert.equal((await get()).note, "Moved to vacation");
  assert.equal((await put({ status: "vacation", note: "" })).status, 200, "an older phone always sends an empty note");
  assert.equal((await get()).note, "Moved to vacation", "an empty note keeps the one there");
  assert.equal((await put({ status: "sick", note: "  " })).status, 200);
  assert.equal((await get()).note, "Moved to vacation");
  assert.equal((await put({ status: "vacation", clear_note: true })).status, 200);
  assert.equal((await get()).note, null, "clear_note clears it");
  assert.equal((await put({ status: null })).status, 200);
});

test("a person who left this month stays on that month's payroll with the pay he earned, not on the next month's", async () => {
  const r = await api("admin", "/people", "POST", { name: "ITest TS Leaver", position: "TimesheetIT Leaver", kind: "office", fixed_salary_amd: 270000, start_date: "2025-01-01", end_date: "2026-10-15", active: false });
  assert.equal(r.status, 201);
  ids.leaver = r.data.id;
  const oct = (await api("accountant", `/payroll?month=${OCT}`)).data;
  const row = oct.rows.find((x) => x.id === ids.leaver);
  assert.ok(row, "listed in the month he worked");
  // 1-15 October minus Sundays 4 and 11 = 13 working days
  assert.equal(row.paid_days, 13);
  assert.equal(row.total, Math.round(RATE * 13));
  assert.equal(row.active, false);
  assert.ok(oct.totals.total >= row.total);
  const nov = (await api("accountant", "/payroll?month=2026-11")).data;
  assert.equal(nov.rows.find((x) => x.id === ids.leaver), undefined, "gone from the month after");
});

test("a salary change applies from the month it is made: earlier months keep the old salary", async () => {
  const now = yerevanToday().slice(0, 7);
  const before = shiftMonth(now, -2);
  const old = (await api("accountant", `/people/${ids.rep2}/pay?month=${before}`)).data;
  const oldNow = (await api("accountant", `/people/${ids.rep2}/pay?month=${now}`)).data;
  assert.equal((await api("accountant", `/people/${ids.rep2}`, "PUT", { fixed_salary_amd: 540000, reason: "Raise" })).status, 200);
  const after = (await api("accountant", `/people/${ids.rep2}/pay?month=${before}`)).data;
  assert.equal(after.daily_rate, old.daily_rate, "two months back keeps the old salary");
  assert.equal(after.total, old.total);
  assert.equal(after.fixed_salary_amd, 270000);
  const cur = (await api("accountant", `/people/${ids.rep2}/pay?month=${now}`)).data;
  assert.equal(cur.fixed_salary_amd, 540000, "this month uses the new salary");
  assert.equal(cur.daily_rate, oldNow.daily_rate * 2);
  // the payroll list agrees, and the person's card shows the current salary
  const list = (await api("accountant", `/payroll?month=${before}`)).data.rows.find((x) => x.id === ids.rep2);
  assert.equal(list.fixed_salary_amd, 270000);
  assert.equal((await api("accountant", "/people")).data.people.find((p) => p.id === ids.rep2).fixed_salary_amd, 540000);
  // the change is logged once, saying from when
  const { rows } = await pool.query("SELECT after FROM staff_audit WHERE staff_id = $1 AND action = 'pay_settings_changed'", [ids.rep2]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].after.effective_from, now);
});

test("a pay change can apply from last month: that month uses the new salary, the month before keeps the old; other months are refused", async () => {
  const now = yerevanToday().slice(0, 7);
  const last = shiftMonth(now, -1);
  const older = shiftMonth(now, -2);
  const r = await api("admin", "/people", "POST", { name: "ITest TS Effective", position: "TimesheetIT Effective", kind: "office", fixed_salary_amd: 270000, start_date: "2025-01-01" });
  const id = r.data.id;
  const salary = async (m) => (await api("accountant", `/people/${id}/pay?month=${m}`)).data.fixed_salary_amd;
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 300000, effective_from: shiftMonth(now, -2) })).status, 400, "two months back is refused");
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 300000, effective_from: shiftMonth(now, 1) })).status, 400, "next month is refused");
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 300000, effective_from: "bogus" })).status, 400);
  assert.equal(await salary(last), 270000, "a refused change changes nothing");
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 300000, effective_from: last, reason: "Raise for last month" })).status, 200);
  assert.equal(await salary(last), 300000, "last month uses the new salary");
  assert.equal(await salary(now), 300000);
  assert.equal(await salary(older), 270000, "the month before keeps the old one");
  const { rows } = await pool.query("SELECT after FROM staff_audit WHERE staff_id = $1 AND action = 'pay_settings_changed'", [id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].after.effective_from, last, "the log says from when");
  // this month (the default) over it: last month keeps last month's change
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 330000 })).status, 200);
  assert.equal(await salary(last), 300000);
  assert.equal(await salary(now), 330000);
});

test("a first salary edit of a person with no history (added by SQL) keeps the old salary in past months", async () => {
  const { rows } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, fixed_salary_amd, start_date) VALUES ('ITest TS NoHistory', 'TimesheetIT NoHistory', 'office', 270000, '2025-03-10') RETURNING id"
  );
  const id = rows[0].id;
  const now = yerevanToday().slice(0, 7);
  assert.equal((await api("accountant", `/people/${id}/pay?month=${OCT}`)).data.fixed_salary_amd, 270000);
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 400000 })).status, 200);
  assert.equal((await api("accountant", `/people/${id}/pay?month=${shiftMonth(now, -2)}`)).data.fixed_salary_amd, 270000, "a past month keeps the old salary");
  assert.equal((await api("accountant", `/people/${id}/pay?month=${now}`)).data.fixed_salary_amd, 400000);
  const hist = (await pool.query("SELECT effective_month::text AS m, fixed_salary_amd::float8 AS s FROM staff_salary_history WHERE staff_id = $1 ORDER BY effective_month", [id])).rows;
  assert.deepEqual(hist, [{ m: "2025-03-01", s: 270000 }, { m: `${now}-01`, s: 400000 }], "the old terms from the start month, then the new");
});

test("the payroll list counts the days nobody checked, per person and in total", async () => {
  const oct = (await api("accountant", `/payroll?month=${OCT}`)).data;
  const rep = oct.rows.find((x) => x.id === ids.rep);
  assert.equal(rep.unchecked_days, 23);
  const boss = oct.rows.find((x) => x.id === ids.boss);
  assert.equal(boss.unchecked_days, 26, "one of 27 working days marked");
  assert.ok(oct.totals.unchecked_days >= rep.unchecked_days + boss.unchecked_days);
});

test("backdating one pay field keeps the other field's months: a commission-only change for last month does not carry this month's raise back", async () => {
  const now = yerevanToday().slice(0, 7);
  const last = shiftMonth(now, -1);
  const r = await api("admin", "/people", "POST", { name: "ITest TS Fields", position: "TimesheetIT Fields", kind: "office", fixed_salary_amd: 200000, commission_pct: 1, start_date: "2025-01-01" });
  const id = r.data.id;
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 300000 })).status, 200, "a raise this month");
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { commission_pct: 2, effective_from: last })).status, 200, "commission backdated to last month");
  const { rows } = await pool.query("SELECT to_char(effective_month, 'YYYY-MM') AS m, fixed_salary_amd::float8 AS s, commission_pct::float8 AS c FROM staff_salary_history WHERE staff_id = $1 ORDER BY effective_month", [id]);
  const byMonth = Object.fromEntries(rows.map((x) => [x.m, [x.s, x.c]]));
  assert.deepEqual(byMonth[last], [200000, 2], "last month: old salary, new commission");
  assert.deepEqual(byMonth[now], [300000, 2], "this month: the raise, new commission");
  // and the reverse: a salary-only change for last month keeps the commission months
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { commission_pct: 3 })).status, 200);
  assert.equal((await api("accountant", `/people/${id}`, "PUT", { fixed_salary_amd: 250000, effective_from: last })).status, 200);
  const after = Object.fromEntries((await pool.query("SELECT to_char(effective_month, 'YYYY-MM') AS m, fixed_salary_amd::float8 AS s, commission_pct::float8 AS c FROM staff_salary_history WHERE staff_id = $1", [id])).rows.map((x) => [x.m, [x.s, x.c]]));
  assert.deepEqual(after[last], [250000, 2]);
  assert.deepEqual(after[now], [250000, 3]);
});
