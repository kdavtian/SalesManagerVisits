// Staff module (owner, 2026-10-23): payroll maths, the visit rule, day marks, access by hierarchy, salary payments from Cashflow.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { computeMonthPay, commissionWindow, onPayrollOf, monthBounds, parseSalaryInfo, salaryKeyMatches, normalizeStaffSettings } from "../../src/money/payroll.js";

const REP = { fixed_salary_amd: 200000, visit_based: true, user_id: 1, min_visit_pct: null, paid_dayoffs_per_month: 0, commission_basis: "none", commission_pct: 0 };
// October 2026: 31 days, 4 Sundays (4, 11, 18, 25) -> 27 working days (the owner's example: 200,000 / 27 = 7,407)
const OCT = "2026-10";
// a pay rule change starts on its from date (step C point 11): the tests that change a % and read October date it from the beginning

test("month bounds, salary info parsing, settings clamp", () => {
  assert.equal(monthBounds(OCT).days.length, 31);
  assert.equal(monthBounds("2026-13"), null);
  assert.deepEqual(parseSalaryInfo("SM YVN 2026 OCT"), { key: "sm yvn", month: "2026-10" });
  assert.deepEqual(parseSalaryInfo("Sales Manager B2B 2026 Jan"), { key: "sales manager b2b", month: "2026-01" });
  assert.equal(parseSalaryInfo("Зарплата за октябрь"), null);
  // the many ways people type it (owner, 2026-10-27)
  assert.deepEqual(parseSalaryInfo("SM VDZ, 2026 Sep."), { key: "sm vdz", month: "2026-09" });
  assert.deepEqual(parseSalaryInfo("Martin SEP 2026"), { key: "martin", month: "2026-09" });
  assert.deepEqual(parseSalaryInfo("Director September 2026"), { key: "director", month: "2026-09" });
  assert.deepEqual(parseSalaryInfo("Martin 2026-09"), { key: "martin", month: "2026-09" });
  assert.deepEqual(parseSalaryInfo("Martin 09/2026"), { key: "martin", month: "2026-09" });
  assert.equal(parseSalaryInfo("SM YVN 2026"), null);
  assert.ok(salaryKeyMatches("martin", { name: "Martin Petrosyan", position: "SM VDZ", pay_keys: [] }), "first name");
  assert.ok(salaryKeyMatches("sm  vdz", { name: "X", position: "SM VDZ", pay_keys: [] }), "position, spacing ignored");
  assert.ok(!salaryKeyMatches("sm yvn", { name: "X", position: "SM VDZ", pay_keys: [] }));
  assert.equal(normalizeStaffSettings({ min_visit_pct: 500 }).min_visit_pct, 100);
  assert.equal(normalizeStaffSettings(null).min_visit_pct, 75);
});

test("daily rate = fixed / working days; the 75 % rule pays or withholds a day", () => {
  const visits = new Map([["2026-10-01", { planned: 8, done: 6 }], ["2026-10-02", { planned: 8, done: 5 }], ["2026-10-03", { planned: 4, done: 3 }]]);
  const pay = computeMonthPay(REP, OCT, { today: "2026-10-03", holidays: new Set(), visits, defaultMinPct: 75 });
  assert.equal(pay.working_days, 27);
  assert.equal(pay.daily_rate, 7407);
  // 6/8 = 75 % pays, 5/8 = 62 % does not, 3/4 = 75 % pays
  assert.equal(pay.paid_days, 2);
  assert.equal(pay.day_pay, Math.round((200000 / 27) * 2));
  assert.equal(pay.days.find((d) => d.date === "2026-10-02").state, "unpaid");
  // the CEO lowers the threshold -> the 62 % day pays
  assert.equal(computeMonthPay(REP, OCT, { today: "2026-10-03", visits, defaultMinPct: 60 }).paid_days, 3);
  // a person's own threshold beats the company default
  assert.equal(computeMonthPay({ ...REP, min_visit_pct: 50 }, OCT, { today: "2026-10-03", visits, defaultMinPct: 90 }).paid_days, 3);
});

test("a boss can mark a day completed / day off / unpaid; holidays shrink the basis; no plan = paid automatically", () => {
  const visits = new Map([["2026-10-01", { planned: 3, done: 2 }]]); // 67 % -> unpaid by rule
  const marks = new Map([["2026-10-01", "completed"], ["2026-10-02", "dayoff"], ["2026-10-03", "dayoff"], ["2026-10-05", "unpaid"]]);
  const pay = computeMonthPay({ ...REP, paid_dayoffs_per_month: 1 }, OCT, { today: "2026-10-06", holidays: new Set(["2026-10-07"]), visits, marks });
  assert.equal(pay.working_days, 26, "a company holiday is not a working day");
  const st = (d) => pay.days.find((x) => x.date === d).state;
  assert.equal(st("2026-10-01"), "paid");
  assert.equal(st("2026-10-02"), "dayoff_paid");
  assert.equal(st("2026-10-03"), "dayoff_unpaid", "over the paid allowance");
  assert.equal(st("2026-10-04"), "off", "Sunday");
  assert.equal(st("2026-10-05"), "unpaid");
  assert.equal(st("2026-10-06"), "paid", "no approved plan: paid automatically");
  assert.equal(st("2026-10-02"), "dayoff_paid");
  assert.equal(st("2026-10-07"), "off");
  assert.equal(st("2026-10-08"), "future");
  assert.equal(pay.paid_days, 3);
  const open = computeMonthPay(REP, OCT, { today: "2026-10-09", holidays: new Set(), visits: new Map([["2026-10-09", { planned: 4, done: 1 }]]) });
  assert.equal(open.days.find((x) => x.date === "2026-10-09").state, "future", "today with a plan below the % stays open");
});

test("people who are not visit-based are paid every working day; commission, premiums, bonuses and deductions add up; balance = total - paid", () => {
  const office = { ...REP, visit_based: false, fixed_salary_amd: 270000, commission_basis: "collected", commission_pct: 2 };
  const pay = computeMonthPay(office, OCT, {
    today: "2026-10-31", holidays: new Set(), commissionBase: 5000000,
    items: [{ kind: "premium", amount_amd: 20000 }, { kind: "bonus", amount_amd: 30000 }, { kind: "deduction", amount_amd: 5000 }], paid: 300000,
  });
  assert.equal(pay.paid_days, 27);
  assert.equal(pay.day_pay, 270000);
  assert.equal(pay.commission.amount, 100000);
  assert.equal(pay.total, 270000 + 100000 + 20000 + 30000 - 5000);
  assert.equal(pay.balance, pay.total - 300000);
  // start / end dates keep days outside the employment out
  const joined = computeMonthPay({ ...office, start_date: "2026-10-16" }, OCT, { today: "2026-10-31" });
  assert.ok(joined.paid_days < 27 && joined.days[0].state === "outside");
  // the days the % is counted for (owner, 2026-12-06)
  assert.deepEqual(commissionWindow({}, OCT), { from: "2026-10-01", to: "2026-10-31", whole: true });
  assert.deepEqual(commissionWindow({ start_date: "2026-10-14", end_date: "2026-10-20" }, OCT), { from: "2026-10-14", to: "2026-10-20", whole: false });
  assert.deepEqual(commissionWindow({ start_date: "2026-09-01", end_date: "2026-12-31" }, OCT), { from: "2026-10-01", to: "2026-10-31", whole: true });
  assert.equal(commissionWindow({ start_date: "2026-11-01" }, OCT), null);
  assert.equal(commissionWindow({ end_date: "2026-09-30" }, OCT), null);
  // who is on a month's list: only those who worked in it; a person switched off needs the day they left
  assert.equal(onPayrollOf({ active: true, start_date: "2026-11-01" }, OCT), false);
  assert.equal(onPayrollOf({ active: true, start_date: "2026-10-31" }, OCT), true);
  assert.equal(onPayrollOf({ active: true, end_date: "2026-09-30" }, OCT), false);
  assert.equal(onPayrollOf({ active: false, end_date: "2026-10-01" }, OCT), true);
  assert.equal(onPayrollOf({ active: false, end_date: null }, OCT), false);
  // a visit-based person without a login: said out loud
  assert.equal(computeMonthPay({ ...REP, user_id: null }, OCT, { today: "2026-10-31" }).visits_unknown, true);
  assert.equal(computeMonthPay({ ...REP, user_id: 7 }, OCT, { today: "2026-10-31" }).visits_unknown, false);
  // ... and its unmarked past days are not paid (owner, 2026-12-07: "no pay"); a marked day is paid, today is not over yet
  // from December 2026 (NO_LOGIN_UNPAID_FROM); months before keep the rule they were paid by
  const noLogin = computeMonthPay({ ...REP, visit_based: true, user_id: null }, "2026-12", { today: "2026-12-15", marks: new Map([["2026-12-01", "completed"]]) });
  assert.equal(noLogin.days.find((x) => x.date === "2026-12-01").state, "paid");
  assert.equal(noLogin.days.find((x) => x.date === "2026-12-02").state, "unpaid");
  assert.equal(noLogin.days.find((x) => x.date === "2026-12-15").state, "future");
  assert.equal(noLogin.paid_days, 1);
  assert.equal(computeMonthPay({ ...REP, visit_based: true, user_id: null }, OCT, { today: "2026-10-15" }).days.find((x) => x.date === "2026-10-02").state, "paid", "October keeps its pay");
  // the same person without the visit rule: every unmarked past day is paid
  assert.equal(computeMonthPay({ ...REP, visit_based: false, user_id: null }, "2026-12", { today: "2026-12-15" }).days.find((x) => x.date === "2026-12-02").state, "paid");
});

// ---- through the API ---------------------------------------------------------------------------------------------------------------------
let admin, accountant, director, repUser, repUser2, stranger, cookies = {}, ids = {};
test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  accountant = await createUser("accountant");
  director = await createUser("sales_director", { name: "ITest Director" }); // a person with a login carries the login's name
  repUser = await createUser("sales_manager", { name: "ITest Rep" });
  repUser2 = await createUser("sales_manager", { name: "ITest Rep Two" });
  stranger = await createUser("delivery_manager");
  for (const [k, u] of Object.entries({ admin, accountant, director, rep: repUser, rep2: repUser2, stranger })) cookies[k] = await loginAs(u.email);
});
test.after(async () => {
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'ITest%'");
  await pool.query("DELETE FROM cash_entries WHERE info LIKE 'ITest Pos%'");
  await pool.query("UPDATE app_settings SET staff_settings = NULL WHERE id = 1");
  await cleanupAll();
  await stopTestServer();
});

const api = (who, path, method = "GET", body) => apiRequest(`/api/staff${path}`, { method, cookie: cookies[who], body });

test("an empty Staff is still open to admin / CEO / accountant (nobody has been added yet)", async () => {
  for (const who of ["admin", "accountant"]) {
    assert.equal((await api(who, "/people")).status, 200, who);
    assert.equal((await api(who, "/payroll?month=2026-10")).status, 200, who);
    assert.equal((await api(who, "/settings")).status, 200, who);
    assert.equal((await api(who, "/access")).data.has_access, true, who);
  }
  assert.equal((await api("stranger", "/people")).status, 403, "a driver who is not in the list sees nothing");
});

test("only admin / CEO / accountant manage people; the structure refuses loops", async () => {
  const mk = async (body) => {
    const r = await api("admin", "/people", "POST", body);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  ids.boss = await mk({ name: "ITest Director", position: "ITest Director", kind: "director", fixed_salary_amd: 300000, user_id: director.id });
  ids.rep = await mk({ name: "ITest Rep", position: "ITest SM", kind: "rep", reports_to: ids.boss, fixed_salary_amd: 200000, visit_based: true, user_id: repUser.id, channel: "SM YVN", commission_basis: "collected", commission_pct: 2, commission_channels: ["SM YVN"] });
  // the rep's direction: a dated row (the old typed list is not read any more). "share": another test file may hold SM YVN too.
  assert.equal((await api("admin", `/people/${ids.rep}/assignments`, "POST", { channel_code: "sm yvn", from_date: "2000-01-01", mode: "share" })).status, 201);
  ids.rep2 = await mk({ name: "ITest Rep Two", position: "ITest SM2", kind: "rep", reports_to: ids.boss, fixed_salary_amd: 200000, visit_based: true, user_id: repUser2.id });
  assert.equal((await api("rep", "/people", "POST", { name: "x", position: "y" })).status, 403);
  assert.equal((await api("admin", "/people", "POST", { name: "", position: "y" })).status, 400);
  assert.equal((await api("admin", "/people", "POST", { name: "Dup", position: "ITest Dup", user_id: repUser.id })).status, 409, "one login = one person");
  assert.equal((await api("admin", `/people/${ids.boss}`, "PUT", { reports_to: ids.rep })).status, 400, "the director cannot report to their own rep");
  assert.equal((await api("admin", `/people/${ids.boss}`, "PUT", { reports_to: ids.boss })).status, 400);
  assert.equal((await api("accountant", `/people/${ids.rep}`, "PUT", { fixed_salary_amd: 210000 })).status, 200);
  assert.equal((await api("admin", `/people/${ids.rep}`, "PUT", { fixed_salary_amd: 200000 })).status, 200);
});

test("who sees whom: everyone sees themselves, a boss sees the team, the rest see nothing", async () => {
  const names = async (who) => (await api(who, "/people")).data.people.map((p) => p.id);
  const all = await names("admin");
  assert.ok([ids.boss, ids.rep, ids.rep2].every((i) => all.includes(i)));
  assert.deepEqual((await names("accountant")).filter((i) => Object.values(ids).includes(i)).sort(), Object.values(ids).sort());
  assert.deepEqual((await names("director")).sort(), [ids.boss, ids.rep, ids.rep2].sort());
  assert.deepEqual(await names("rep"), [ids.rep]);
  assert.equal((await api("stranger", "/people")).status, 403);
  // pay detail follows the same scope
  assert.equal((await api("rep", `/people/${ids.rep}/pay?month=2026-10`)).status, 200);
  assert.equal((await api("rep", `/people/${ids.rep2}/pay?month=2026-10`)).status, 403);
  assert.equal((await api("director", `/people/${ids.rep2}/pay?month=2026-10`)).status, 200);
  assert.equal((await api("rep2", `/people/${ids.boss}/pay?month=2026-10`)).status, 403, "a rep never sees the director's salary");
  const payroll = await api("director", "/payroll?month=2026-10");
  assert.equal(payroll.data.rows.length, 3);
  assert.equal((await api("rep", "/payroll?month=2026-10")).data.rows.length, 1);
});

test("marking days: the boss, admin and the accountant can, the person themselves cannot", async () => {
  const day = "2026-10-09";
  assert.equal((await api("rep", `/people/${ids.rep}/days/${day}`, "PUT", { status: "completed" })).status, 403);
  // owner, 2026-12-02: the accountant records the timesheet (the old rule refused her)
  assert.equal((await api("accountant", `/people/${ids.rep}/days/${day}`, "PUT", { status: "completed" })).status, 200);
  assert.equal((await api("director", `/people/${ids.rep}/days/${day}`, "PUT", { status: "bogus" })).status, 400);
  assert.equal((await api("director", `/people/${ids.rep}/days/${day}`, "PUT", { status: "completed", note: "approved for 2 visits only" })).status, 200);
  assert.equal((await api("director", `/people/${ids.boss}/days/${day}`, "PUT", { status: "completed" })).status, 403, "a boss does not mark their own days");
  const pay = (await api("rep", `/people/${ids.rep}/pay?month=2026-10`)).data;
  assert.equal(pay.days.find((d) => d.date === day).state, "paid");
  assert.equal(pay.can_mark, false);
  assert.equal(pay.mark_block, "own", "the day sheet says why");
  assert.equal((await api("director", `/people/${ids.rep}/pay?month=2026-10`)).data.can_mark, true);
  assert.equal((await api("accountant", `/people/${ids.rep}/pay?month=2026-10`)).data.can_mark, true);
  assert.equal((await api("director", `/people/${ids.rep}/days/${day}`, "PUT", { status: null })).status, 200);
  assert.equal((await api("admin", `/people/${ids.rep}/pay?month=2026-10`)).data.days.find((d) => d.date === day).mark, null);
});

test("the visit rule reads the approved plan and the rep's check-ins", async () => {
  const customers = [];
  for (let i = 0; i < 4; i++) customers.push(await createCustomer({ created_by: repUser.id, assigned_manager_id: repUser.id }));
  const day = "2026-10-12";
  await pool.query("INSERT INTO visit_plans (user_id, plan_date, customer_ids, status, created_by) VALUES ($1, $2, $3, 'approved', $1)", [repUser.id, day, customers.map((c) => c.id)]);
  for (const c of customers.slice(0, 3)) {
    await pool.query("INSERT INTO checkins (customer_id, user_id, timestamp, lat, lng, distance_meters, within_range) VALUES ($1, $2, $3, 40.18, 44.51, 5, true)", [c.id, repUser.id, `${day}T08:00:00Z`]);
  }
  const pay = (await api("director", `/people/${ids.rep}/pay?month=2026-10`)).data;
  const d = pay.days.find((x) => x.date === day);
  assert.equal(d.planned, 4);
  assert.equal(d.done, 3);
  assert.equal(d.pct, 75);
  assert.equal(d.state, "paid", "3 of 4 = 75 % reaches the default threshold");
  // the CEO raises the bar -> the same day no longer pays
  assert.equal((await api("director", "/settings", "PUT", { min_visit_pct: 80 })).status, 403, "the sales director cannot change the company rule");
  assert.equal((await api("admin", "/settings", "PUT", { min_visit_pct: 80 })).data.min_visit_pct, 80);
  assert.equal((await api("director", `/people/${ids.rep}/pay?month=2026-10`)).data.days.find((x) => x.date === day).state, "unpaid");
  assert.equal((await api("admin", "/settings", "PUT", { min_visit_pct: 0 })).status, 400);
  await pool.query("UPDATE app_settings SET staff_settings = NULL WHERE id = 1");
  await pool.query("DELETE FROM visit_plans WHERE user_id = $1 AND plan_date = $2", [repUser.id, day]);
  await pool.query("DELETE FROM checkins WHERE user_id = $1", [repUser.id]);
});

test("premiums, bonuses and deductions: managed by admin / accountant, counted in the month", async () => {
  assert.equal((await api("director", `/people/${ids.rep}/items`, "POST", { month: "2026-10", kind: "premium", amount_amd: 1000 })).status, 403);
  assert.equal((await api("admin", `/people/${ids.rep}/items`, "POST", { month: "2026-10", kind: "gift", amount_amd: 1000 })).status, 400);
  assert.equal((await api("admin", `/people/${ids.rep}/items`, "POST", { month: "2026-10", kind: "premium", amount_amd: -5 })).status, 400);
  const a = await api("accountant", `/people/${ids.rep}/items`, "POST", { month: "2026-10", kind: "premium", amount_amd: 25000, note: "Q3" });
  const b = await api("admin", `/people/${ids.rep}/items`, "POST", { month: "2026-10", kind: "deduction", amount_amd: 4000 });
  assert.equal(a.status, 201);
  let pay = (await api("rep", `/people/${ids.rep}/pay?month=2026-10`)).data;
  assert.equal(pay.premiums, 25000);
  assert.equal(pay.deductions, 4000);
  assert.equal(pay.items.length, 2);
  assert.equal((await api("admin", `/people/${ids.rep}/pay?month=2026-11`)).data.premiums, 0, "another month is untouched");
  assert.equal((await api("director", `/items/${b.data.id}`, "DELETE")).status, 403);
  assert.equal((await api("admin", `/items/${b.data.id}`, "DELETE")).status, 200);
  pay = (await api("rep", `/people/${ids.rep}/pay?month=2026-10`)).data;
  assert.equal(pay.deductions, 0);
});

test("salary payments from Cashflow reduce the balance (position + year + month in the Info text)", async () => {
  const { rows: [cat] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'salary'");
  const { rows: [acc] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') ON CONFLICT DO NOTHING RETURNING id", [`ITest Acc ${Date.now()}`]);
  const accId = acc?.id ?? (await pool.query("SELECT id FROM cash_accounts LIMIT 1")).rows[0].id;
  await pool.query("UPDATE staff_members SET pay_keys = $2 WHERE id = $1", [ids.rep, ["ITest SM Long"]]);
  const put = (info, amt) =>
    pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, info, origin) VALUES ('2026-10-20', $1, $1, $2, $3, $4, 'manual')", [-amt, cat.id, accId, info]);
  await put("ITest SM 2026 OCT", 100000);
  await put("ITest SM Long 2026 OCT", 50000); // a second spelling of the same position
  await put("ITest SM 2026 SEP", 77000); // another month
  await put("ITest SM2 2026 OCT", 11000); // another person
  const pay = (await api("rep", `/people/${ids.rep}/pay?month=2026-10`)).data;
  assert.equal(pay.paid, 150000);
  assert.equal(pay.payments, 2);
  assert.equal(pay.balance, pay.total - 150000);
  await pool.query("DELETE FROM cash_entries WHERE info LIKE 'ITest SM%'");
  await pool.query("DELETE FROM cash_accounts WHERE name LIKE 'ITest Acc%'");
});

test("a former employee with the same position does not take the new person's salary (tie broken by dates, then by active)", async () => {
  const { rows: [cat] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'salary'");
  const { rows: [acc] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`ITest Acc4 ${Date.now()}`]);
  const { rows: [rep] } = await pool.query("SELECT position, start_date FROM staff_members WHERE id = $1", [ids.rep]);
  await pool.query("UPDATE staff_members SET start_date = '2026-09-01' WHERE id = $1", [ids.rep]); // took the job after the former one left
  const { rows: [old] } = await pool.query(
    "INSERT INTO staff_members (name, position, active, start_date, end_date) VALUES ('ITest Former Rep', $1, false, '2025-01-01', '2026-08-31') RETURNING id",
    [rep.position]
  );
  const put = (date, info) =>
    pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, info, origin) VALUES ($1, -1000, -1000, $2, $3, $4, 'manual')", [date, cat.id, acc.id, info]);
  const paidBefore = (await api("admin", `/people/${ids.rep}/pay?month=2026-10`)).data.paid;
  await put("2026-10-21", `${rep.position} 2026 OCT`);
  await put("2026-08-21", `${rep.position} 2026 AUG`);
  assert.equal((await api("admin", `/people/${ids.rep}/pay?month=2026-10`)).data.paid, paidBefore + 1000, "October goes to the current person");
  assert.equal((await api("admin", `/people/${old.id}/pay?month=2026-08`)).data.paid, 1000, "August goes to the former one (the new person had not started yet)");
  await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [acc.id]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [acc.id]);
  await pool.query("DELETE FROM staff_members WHERE id = $1", [old.id]);
  await pool.query("UPDATE staff_members SET start_date = $2 WHERE id = $1", [ids.rep, rep.start_date]);
});

test("a salary payment that names nobody is listed on Payroll and can be linked to a person (owner, 2026-10-27)", async () => {
  const { rows: [cat] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'salary'");
  const { rows: [acc] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`ITest Acc3 ${Date.now()}`]);
  const { rows: [row] } = await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, info, origin) VALUES ('2026-10-09', -199700, -199700, $1, $2, 'ITest Unknown Spelling', 'manual') RETURNING id",
    [cat.id, acc.id]
  );
  const before = (await api("admin", "/payroll?month=2026-10")).data;
  const line = before.unmatched.find((u) => u.id === row.id);
  assert.ok(line, "listed as not linked");
  assert.equal(line.amount_amd, 199700);
  assert.equal(line.month_from_date, true, "no month in the text: the month it was paid in");
  assert.deepEqual((await api("director", "/payroll?month=2026-10")).data.unmatched, [], "only the managers see (and link) them");
  assert.equal((await api("director", `/people/${ids.rep2}/pay-keys`, "POST", { entry_id: row.id })).status, 403);
  const paidBefore = (await api("admin", `/people/${ids.rep2}/pay?month=2026-10`)).data.paid;
  assert.equal((await api("admin", `/people/${ids.rep2}/pay-keys`, "POST", { entry_id: row.id })).status, 200);
  const linked = (await api("admin", `/people/${ids.rep2}/pay?month=2026-10`)).data;
  assert.equal(linked.paid, paidBefore + 199700);
  // the person's screen lists each payment: the day, the amount, and whether it left a cash desk or a bank account (owner, 2026-12-05)
  const { rows: [accRow] } = await pool.query("SELECT name, kind FROM cash_accounts WHERE id = $1", [acc.id]);
  assert.deepEqual(linked.payment_lines.find((l) => l.id === row.id), { id: row.id, date: "2026-10-09", amount_amd: 199700, account: accRow.name, account_kind: accRow.kind });
  assert.equal(linked.payment_lines.reduce((sum, l) => sum + l.amount_amd, 0), linked.paid_cashflow, "the lines add up to the Paid number");
  assert.equal(linked.payment_lines.length, linked.payments);
  assert.ok((await api("admin", "/payroll?month=2026-10")).data.rows.every((r) => r.payment_lines === undefined), "the list carries the sums only");
  assert.ok(!(await api("admin", "/payroll?month=2026-10")).data.unmatched.some((u) => u.id === row.id));
  await pool.query("DELETE FROM cash_entries WHERE id = $1", [row.id]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [acc.id]);
  await pool.query("UPDATE staff_members SET pay_keys = array_remove(pay_keys, 'itest unknown spelling') WHERE id = $1", [ids.rep2]);
});

test("commission: a rep gets the % of the money collected in their channel; the director's exclusions are honoured", async () => {
  const { rows: [cat] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order'");
  const { rows: [acc] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`ITest Acc2 ${Date.now()}`]);
  const put = (rep, amt) =>
    pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, sales_rep, info, origin) VALUES ('2026-10-15', $1, $1, $2, $3, $4, 'ITest Pos', 'manual')", [amt, cat.id, acc.id, rep]);
  await put("SM YVN", 1000000);
  await put("SM YVN", 500000);
  await put("SM Shirak", 700000);
  await put("KF", 900000);
  const rep = (await api("rep", `/people/${ids.rep}/pay?month=2026-10`)).data;
  assert.ok(rep.commission.base_amd >= 1500000, "the rep's own channel only (other channels' test money may exist in the shared DB)");
  assert.equal(rep.commission.pct, 2);
  assert.equal(rep.commission.amount, Math.round((rep.commission.base_amd * 2) / 100));
  // what the base is made of, direction by direction (owner, 2026-12-05): the parts add up to the base
  assert.deepEqual(rep.commission.parts.map((c) => c.channel), ["SM YVN"]);
  assert.equal(rep.commission.parts[0].amd, rep.commission.base_amd);
  await api("admin", `/people/${ids.boss}`, "PUT", { commission_basis: "collected", commission_pct: 2, commission_channels: [], commission_all_channels: true, commission_excluded: ["KF", "CAS"], from_date: "2000-01-01" });
  const withKf = (await api("director", `/people/${ids.boss}/pay?month=2026-10`)).data;
  await pool.query("DELETE FROM cash_entries WHERE info = 'ITest Pos' AND sales_rep = 'KF'");
  const noKf = (await api("director", `/people/${ids.boss}/pay?month=2026-10`)).data;
  assert.equal(withKf.commission.base_amd, noKf.commission.base_amd, "KF never counts for the director");
  assert.ok(!withKf.commission.parts.some((c) => c.channel === "KF"));
  assert.ok(withKf.commission.parts.find((c) => c.channel === "SM Shirak").amd >= 700000);
  assert.equal(withKf.commission.parts.reduce((sum, c) => sum + c.amd, 0), withKf.commission.base_amd);
  assert.ok(noKf.commission.base_amd >= 2200000);

  // Owner, 2026-12-06: the % counts only from the start date to the end date. The rep's money is on the 15th (1,500,000).
  const full = rep.commission.base_amd;
  const payOf = async () => (await api("rep", `/people/${ids.rep}/pay?month=2026-10`)).data;
  const dates = (start, end) => pool.query("UPDATE staff_members SET start_date = $2, end_date = $3 WHERE id = $1", [ids.rep, start, end]);
  const { rows: [was] } = await pool.query("SELECT start_date::text AS s, end_date::text AS e FROM staff_members WHERE id = $1", [ids.rep]);
  await put("SM YVN", 300000); // the 15th too
  await pool.query("UPDATE cash_entries SET entry_date = '2026-10-05' WHERE info = 'ITest Pos' AND amount = 300000");
  assert.equal((await payOf()).commission.base_amd, full + 300000, "no dates: the whole month");
  assert.equal((await payOf()).commission.from, null);
  await dates("2026-10-14", null);
  let late = await payOf();
  assert.equal(late.commission.base_amd, full, "started on the 14th: the money of the 5th is not theirs");
  assert.deepEqual([late.commission.from, late.commission.to], ["2026-10-14", "2026-10-31"]);
  assert.equal(late.commission.parts.reduce((sum, c) => sum + c.amd, 0), late.commission.base_amd, "the parts follow the same days");
  await dates("2026-10-15", null);
  assert.equal((await payOf()).commission.base_amd, full, "the start day itself counts");
  await dates("2026-10-16", null);
  assert.equal((await payOf()).commission.base_amd, 0);
  await dates(null, "2026-10-10");
  late = await payOf();
  assert.equal(late.commission.base_amd, 300000, "left on the 10th: only the money up to that day");
  assert.deepEqual([late.commission.from, late.commission.to], ["2026-10-01", "2026-10-10"]);
  await dates("2026-11-03", null);
  late = await payOf();
  assert.equal(late.commission.base_amd, 0, "a month before the start date: nothing");
  assert.equal(late.commission.outside, true);
  assert.equal(late.commission.amount, 0);
  assert.equal(late.day_pay, 0, "and no day of it is paid");
  // ... and the person is not on that month's Payroll list, while on the start month's they are
  assert.ok(!(await api("admin", "/payroll?month=2026-10")).data.rows.some((r) => r.id === ids.rep));
  assert.ok((await api("admin", "/payroll?month=2026-11")).data.rows.some((r) => r.id === ids.rep));
  await dates(was.s, was.e);

  // Owner, 2026-12-06: ONE dated list says whose a direction is (docs/staff-roadmap.md, step B).
  const rowsOf = async (id) => (await api("admin", `/people/${id}/assignments`)).data.rows;
  const give = (id, body) => api("admin", `/people/${id}/assignments`, "POST", body);
  let mine = await rowsOf(ids.rep);
  assert.deepEqual(mine.map((x) => [x.channel_code, x.from_date, x.to_date]), [["SM YVN", "2000-01-01", null]], "stored under the list's own spelling");
  assert.equal((await give(ids.rep, { channel_code: "SM YVN", from_date: "2026-10-01", mode: "share" })).data.code, "already");
  assert.equal((await give(ids.rep, { channel_code: "No Such Direction", from_date: "2026-10-01" })).data.code, "unknown_channel");
  assert.equal((await give(ids.rep, { channel_code: "SM YVN", from_date: "2026-13-01" })).data.code, "bad_date");
  assert.equal((await give(ids.rep, { channel_code: "SM Shirak", from_date: "2026-02-31" })).data.code, "bad_date", "not a calendar day");
  assert.equal((await api("rep", `/people/${ids.rep}/assignments`, "POST", { channel_code: "SM Shirak", from_date: "2026-10-01" })).status, 403, "a rep gives nothing to himself");
  assert.equal((await api("rep", `/people/${ids.rep}/assignments`)).status, 200, "but sees what his % is counted from");
  assert.equal((await api("rep", `/people/${ids.boss}/assignments`)).status, 403);
  // no direction at all: the % counts nothing and says so; saving the form is refused until one is added or "all" is ticked
  assert.equal((await api("admin", `/assignments/${mine[0].id}`, "DELETE")).status, 200);
  const none = await payOf();
  assert.equal(none.commission.base_amd, 0);
  assert.equal(none.commission.no_channels, true);
  assert.deepEqual(none.commission.parts, []);
  assert.deepEqual(none.channels, []);
  // the person stays editable in that state (review: their only direction may have been moved to somebody else) ...
  assert.equal((await api("admin", `/people/${ids.rep}`, "PUT", { commission_excluded: [] })).status, 200);
  assert.equal((await api("admin", `/people/${ids.rep}`, "PUT", { commission_all_channels: true })).status, 200);
  assert.ok((await payOf()).commission.base_amd >= full + 300000 + 700000, "all directions, said explicitly");
  // ... but a save that MAKES a % with nothing to count from is refused
  const off = await api("admin", `/people/${ids.rep}`, "PUT", { commission_all_channels: false });
  assert.equal(off.status, 400, "switching all off needs a direction");
  assert.equal(off.data.code, "needs_channels");
  // given from the 14th: the money of the 5th (300,000) is not theirs, the money of the 15th is
  assert.equal((await give(ids.rep, { channel_code: "SM YVN", from_date: "2026-10-14", mode: "share" })).status, 201);
  assert.equal((await api("admin", `/people/${ids.rep}`, "PUT", { commission_all_channels: false })).status, 200);
  let pay = await payOf();
  assert.equal(pay.commission.base_amd, full);
  assert.equal(pay.commission.no_channels, false);
  assert.deepEqual(pay.channels.map((c) => [c.code, c.from_date, c.to_date]), [["SM YVN", "2026-10-14", null]]);
  assert.equal(pay.commission.parts.reduce((sum, c) => sum + c.amd, 0), full, "the parts follow the same days");
  // somebody else takes it from the 15th: asked first, then moved -- the rep's row ends on the 14th, so the 15th is not theirs any more
  await api("admin", `/people/${ids.rep2}`, "PUT", { commission_basis: "collected", commission_pct: 1, commission_all_channels: true, from_date: "2000-01-01" });
  const taken = await give(ids.rep2, { channel_code: "SM YVN", from_date: "2026-10-15" });
  assert.equal(taken.status, 409);
  assert.equal(taken.data.code, "taken");
  assert.ok(taken.data.taken.some((x) => x.staff_id === ids.rep && x.name === "ITest Rep"));
  assert.equal((await rowsOf(ids.rep2)).length, 0, "nothing is written until the choice is made");
  assert.equal((await give(ids.rep2, { channel_code: "SM YVN", from_date: "2026-10-15", mode: "move" })).status, 201);
  mine = await rowsOf(ids.rep);
  assert.deepEqual(mine.map((x) => [x.from_date, x.to_date]), [["2026-10-14", "2026-10-14"]]);
  assert.equal((await payOf()).commission.base_amd, 0, "the 5th is before the row, the 15th after it");
  await api("admin", `/people/${ids.rep2}`, "PUT", { commission_all_channels: false });
  const two = (await api("admin", `/people/${ids.rep2}/pay?month=2026-10`)).data;
  assert.equal(two.commission.base_amd, full, "and the new person is paid from the 15th on");
  // review: the rep whose only direction was moved away stays editable (the red note says what is missing); making that state is refused
  assert.equal((await give(ids.rep2, { channel_code: "SM YVN", from_date: "2026-10-01", mode: "share" })).data.code, "already");
  const { rows: [second] } = await pool.query("SELECT id FROM staff_assignments WHERE staff_id = $1", [ids.rep2]);
  await pool.query("DELETE FROM staff_assignments WHERE id = $1", [second.id]);
  // (after rep two's row is gone: one rep per channel, the database refuses two open rows of SM YVN -- plan D1a)
  await pool.query("UPDATE staff_assignments SET from_date = '2026-10-16', to_date = NULL WHERE id = $1", [mine[0].id]);
  assert.equal((await give(ids.rep2, { channel_code: "SM YVN", from_date: "2026-10-01", mode: "move" })).status, 201);
  assert.deepEqual(await rowsOf(ids.rep), [], "a row that only starts after the day is removed whole");
  assert.equal((await api("admin", `/people/${ids.rep}`, "PUT", { note: "left" })).status, 200);
  assert.equal((await payOf()).commission.no_channels, true);
  // ... and taking it back: re-opening or lengthening a row that runs into somebody else's asks first too
  assert.equal((await give(ids.rep, { channel_code: "SM YVN", from_date: "2026-10-14", mode: "move" })).status, 201);
  mine = await rowsOf(ids.rep);
  const back = (await rowsOf(ids.rep2))[0];
  assert.equal(back.to_date, "2026-10-13");
  const longer = await api("admin", `/assignments/${back.id}`, "PUT", { to_date: null });
  assert.equal(longer.status, 409);
  assert.equal(longer.data.code, "taken");
  assert.equal((await api("admin", `/assignments/${back.id}`, "PUT", { to_date: "2026-10-12" })).status, 200, "a shorter row asks nothing");
  await pool.query("DELETE FROM staff_assignments WHERE id = $1", [back.id]);
  await pool.query("UPDATE staff_assignments SET to_date = '2026-10-14' WHERE id = $1", [mine[0].id]);
  assert.equal((await give(ids.rep2, { channel_code: "SM YVN", from_date: "2026-10-15", mode: "share" })).status, 201);
  // the last day can be changed (never before the first), a row added by mistake removed; both are in the person's History
  const theirs = (await rowsOf(ids.rep2))[0];
  assert.equal((await api("admin", `/assignments/${theirs.id}`, "PUT", { to_date: "2026-10-01" })).data.code, "bad_date");
  assert.equal((await api("admin", `/assignments/${theirs.id}`, "PUT", { to_date: "2026-10-20" })).status, 200);
  assert.equal((await rowsOf(ids.rep2))[0].to_date, "2026-10-20");
  assert.equal((await api("rep", `/assignments/${theirs.id}`, "DELETE")).status, 403);
  assert.equal((await api("admin", `/assignments/${theirs.id}`, "DELETE")).status, 200);
  assert.equal((await api("admin", `/assignments/${mine[0].id}`, "PUT", { to_date: null })).status, 200, "still theirs again");
  assert.equal((await payOf()).commission.base_amd, full);
  const actions = (await api("admin", `/people/${ids.rep}/history`)).data.entries.map((h) => h.action);
  assert.ok(actions.includes("channel_given") && actions.includes("channel_ended"));
  // Owner, 2026-12-06: "I can also give ... some clients to another sales rep lets say from 17/12/26". One client of the rep's direction
  // goes to rep two from the 17th: that client's money counts for rep two from then on, and no longer for the rep through the direction.
  const cid = `itest-cl-${Date.now()}`;
  await pool.query("INSERT INTO customers (name, erp_customer_id, sales_channel, lat, lng, created_by) VALUES ('ITest Given Client', $1, 'SM YVN', 40.18, 44.51, (SELECT id FROM users ORDER BY id LIMIT 1))", [cid]);
  const pays = (day, amt) => pool.query(
    "INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, sales_rep, erp_customer_id, info, origin) VALUES ($1, $2, $2, $3, $4, 'SM YVN', $5, 'ITest Pos', 'manual')",
    [day, amt, cat.id, acc.id, cid]);
  await pays("2026-10-16", 40000);
  await pays("2026-10-18", 60000);
  assert.equal((await payOf()).commission.base_amd, full + 100000, "both payments are the rep's while nobody else has the client");
  await api("admin", `/people/${ids.rep2}`, "PUT", { commission_basis: "collected", commission_pct: 1, from_date: "2000-01-01" });
  const payTwo = async () => (await api("admin", `/people/${ids.rep2}/pay?month=2026-10`)).data;
  assert.equal((await give(ids.rep2, { erp_customer_id: "no-such-client", from_date: "2026-10-17" })).data.code, "unknown_customer");
  // nobody has the client by name, but the rep has its direction and loses the money: asked first, by name, and written in the rep's History
  const ask = await give(ids.rep2, { erp_customer_id: cid, from_date: "2026-10-17" });
  assert.equal(ask.status, 409);
  assert.equal(ask.data.through, true);
  assert.ok(ask.data.taken.some((x) => x.staff_id === ids.rep));
  assert.equal((await payOf()).commission.base_amd, full + 100000, "asking changes nothing");
  assert.equal((await give(ids.rep2, { erp_customer_id: cid, from_date: "2026-10-17", mode: "move" })).status, 201);
  assert.ok((await api("admin", `/people/${ids.rep}/history`)).data.entries.some((h) => h.action === "client_ended" && h.after?.moved_to));
  assert.equal((await payOf()).commission.base_amd, full + 40000, "the 18th is not the rep's any more");
  const twoPay = await payTwo();
  assert.equal(twoPay.commission.base_amd, 60000, "rep two has no direction, only this client from the 17th");
  assert.equal(twoPay.commission.no_channels, false);
  assert.deepEqual(twoPay.clients.map((c) => [c.erp_customer_id, c.name, c.from_date]), [[cid, "ITest Given Client", "2026-10-17"]]);
  assert.equal(twoPay.commission.parts.reduce((sum, c) => sum + c.amd, 0), 60000);
  // the money never counts for nobody: a client's person who left before the day, has no percentage, or counts every direction anyway
  // does not take it away from the direction
  const setTwo = (sql) => pool.query(`UPDATE staff_members SET ${sql} WHERE id = $1`, [ids.rep2]);
  // the % basis lives in the dated pay rule (step C point 11): a raw change sets the rule too
  const basisTwo = (b) => pool.query("UPDATE staff_pay_rules SET commission_basis = $2 WHERE staff_id = $1", [ids.rep2, b]);
  await setTwo("end_date = '2026-10-17'");
  assert.equal((await payOf()).commission.base_amd, full + 100000, "rep two left on the 17th: the 18th is the rep's again");
  await setTwo("end_date = NULL, commission_basis = 'none'");
  await basisTwo("none");
  assert.equal((await payOf()).commission.base_amd, full + 100000);
  await setTwo("commission_basis = 'collected', commission_all_channels = true");
  await basisTwo("collected");
  assert.equal((await payOf()).commission.base_amd, full + 100000);
  await setTwo("commission_all_channels = false");
  assert.equal((await payOf()).commission.base_amd, full + 40000);
  // "never counted" is about directions: the client given by name still counts
  assert.equal((await api("admin", `/people/${ids.rep2}`, "PUT", { commission_excluded: ["SM YVN"] })).status, 200);
  assert.equal((await payTwo()).commission.base_amd, 60000);
  await api("admin", `/people/${ids.rep2}`, "PUT", { commission_excluded: [] });
  // the director (all directions) is not touched by who has a client
  const dirBase = (await api("director", `/people/${ids.boss}/pay?month=2026-10`)).data.commission.base_amd;
  assert.ok(dirBase >= full + 100000);
  // the client goes back to the rep from the 18th: asked first, then moved -- rep two keeps the 17th only
  const again = await give(ids.rep, { erp_customer_id: cid, from_date: "2026-10-18" });
  assert.equal(again.data.code, "taken");
  assert.equal((await give(ids.rep, { erp_customer_id: cid, from_date: "2026-10-18", mode: "move" })).status, 201);
  assert.equal((await payOf()).commission.base_amd, full + 100000);
  assert.equal((await payTwo()).commission.base_amd, 0);
  const hist = (await api("admin", `/people/${ids.rep2}/history`)).data.entries.map((h) => h.action);
  assert.ok(hist.includes("client_given") && hist.includes("client_ended"));
  await pool.query("DELETE FROM staff_assignments WHERE erp_customer_id = $1", [cid]);
  await pool.query("DELETE FROM cash_entries WHERE erp_customer_id = $1", [cid]);
  await pool.query("DELETE FROM customers WHERE erp_customer_id = $1", [cid]);
  // back to how the other tests expect the two reps
  await api("admin", `/people/${ids.rep2}`, "PUT", { commission_basis: "none", commission_pct: 0, from_date: "2000-01-01" });
  await pool.query("UPDATE staff_assignments SET from_date = '2000-01-01' WHERE id = $1", [mine[0].id]);
  // switching a person off without an end date stores the day (today), so the months they worked keep them
  assert.equal((await api("admin", `/people/${ids.rep2}`, "PUT", { active: false, end_date: null })).status, 200);
  const { rows: [left] } = await pool.query("SELECT end_date::text AS e FROM staff_members WHERE id = $1", [ids.rep2]);
  assert.match(left.e, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok((await api("admin", `/payroll?month=${left.e.slice(0, 7)}`)).data.rows.some((r) => r.id === ids.rep2));
  // ... and switching them on again clears that passed day (review: they stayed unpaid and left the next months' lists)
  assert.equal((await api("admin", `/people/${ids.rep2}`, "PUT", { active: true, end_date: left.e })).status, 200);
  assert.equal((await pool.query("SELECT end_date FROM staff_members WHERE id = $1", [ids.rep2])).rows[0].end_date, null);
  await pool.query("DELETE FROM cash_entries WHERE info = 'ITest Pos'");
  await pool.query("DELETE FROM cash_accounts WHERE name LIKE 'ITest Acc2%'");
});
