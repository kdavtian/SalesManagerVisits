// Staff roadmap step C, points 9 + 11 (owner, 2026-12-09): one dated pay rule per person; a change starts on a DAY; the pay of a day is the
// rule in force on it (salary / working days, % basis and %, visit rule, days-off allowance); the % is rounded once on the month total.
// The migration's backfill turns the old month history into rules without changing any month's pay.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { computeMonthPay, payForStaff, marksOf, itemsOf, holidaysOf, commissionBaseOf, getStaffSettings } from "../../src/money/payroll.js";
import { ruleOn, ruleSpans, cleanFromDate, syncTodayRule } from "../../src/money/payRules.js";
import { withTermsOf } from "../../src/money/salaryHistory.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { MIGRATIONS_DIR } from "../../src/shared/paths.js";

let accountant, cookie;
test.before(async () => {
  await startTestServer();
  accountant = await createUser("accountant", { name: "ITest PayRule Accountant" });
  cookie = await loginAs(accountant.email);
});
test.after(async () => {
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'PayRuleIT%'");
  await pool.query("DELETE FROM staff_audit WHERE staff_name LIKE 'ITest PayRule%'");
  await cleanupAll();
  await stopTestServer();
});
const api = (path, method = "GET", body) => apiRequest(`/api/staff${path}`, { method, cookie, body });

const NOV = "2026-11"; // 30 days, Sundays 1/8/15/22/29: 25 working days; 12 of them before the 16th
const base = { id: 1, start_date: "2025-01-01", end_date: null, user_id: null, commission_basis: "none", commission_pct: 0, visit_based: false, paid_dayoffs_per_month: 0 };
const rule = (from, x) => ({ from_date: from, to_date: null, fixed_salary_amd: 0, commission_basis: "none", commission_pct: 0, visit_based: false, min_visit_pct: null, paid_dayoffs_per_month: 0, ...x });

test("pure: each day pays the salary of its rule; one rule is exactly the old salary / W x days", () => {
  const rules = [rule("2026-01-01", { fixed_salary_amd: 250000 }), rule("2026-11-16", { fixed_salary_amd: 500000 })];
  const pay = computeMonthPay(base, NOV, { today: "2026-12-09", rules });
  assert.equal(pay.working_days, 25);
  assert.equal(pay.day_pay, 12 * 10000 + 13 * 20000, "12 days at 250k/25, 13 days at 500k/25");
  assert.equal(pay.rule.fixed_salary_amd, 500000, "a past month shows the rule of its last day");
  assert.deepEqual(pay.rule_spans.map((x) => [x.from, x.to, x.fixed_salary_amd]), [["2026-11-01", "2026-11-15", 250000], ["2026-11-16", "2026-11-30", 500000]]);
  const one = computeMonthPay({ ...base, fixed_salary_amd: 333333 }, NOV, { today: "2026-12-09" });
  assert.equal(one.day_pay, Math.round((333333 / 25) * 25));
  // mid-month, today inside: earned so far and the most the month can reach follow each day's rule too
  const mid = computeMonthPay(base, NOV, { today: "2026-11-20", rules });
  assert.equal(mid.day_pay_to_date, 12 * 10000 + 5 * 20000, "the 16th-20th: five working days");
  assert.equal(mid.day_pay_max, 12 * 10000 + 13 * 20000);
});

test("pure: a day off uses the allowance of its day's rule, minus the days off already paid this month", () => {
  const marks = new Map([["2026-11-03", "dayoff"], ["2026-11-20", "dayoff"]]);
  const cut = [rule("2026-01-01", { fixed_salary_amd: 250000, paid_dayoffs_per_month: 2 }), rule("2026-11-16", { fixed_salary_amd: 250000, paid_dayoffs_per_month: 0 })];
  const a = computeMonthPay(base, NOV, { today: "2026-12-09", rules: cut, marks });
  assert.equal(a.days.find((d) => d.date === "2026-11-03").state, "dayoff_paid");
  assert.equal(a.days.find((d) => d.date === "2026-11-20").state, "dayoff_unpaid", "the allowance is 0 from the 16th");
  const raise = [rule("2026-01-01", { fixed_salary_amd: 250000, paid_dayoffs_per_month: 0 }), rule("2026-11-16", { fixed_salary_amd: 250000, paid_dayoffs_per_month: 1 })];
  const b = computeMonthPay(base, NOV, { today: "2026-12-09", rules: raise, marks });
  assert.equal(b.days.find((d) => d.date === "2026-11-03").state, "dayoff_unpaid");
  assert.equal(b.days.find((d) => d.date === "2026-11-20").state, "dayoff_paid");
  const both = [rule("2026-01-01", { paid_dayoffs_per_month: 1 }), rule("2026-11-16", { paid_dayoffs_per_month: 1 })];
  const c = computeMonthPay(base, NOV, { today: "2026-12-09", rules: both, marks });
  assert.equal(c.days.find((d) => d.date === "2026-11-20").state, "dayoff_unpaid", "one paid day off a month, used on the 3rd");
});

test("pure: the visit rule follows the day; the % parts are added exactly and rounded once", () => {
  const visits = new Map([["2026-11-05", { planned: 4, done: 1 }], ["2026-11-20", { planned: 4, done: 1 }]]);
  const rules = [rule("2026-01-01", { visit_based: false }), rule("2026-11-16", { visit_based: true })];
  const pay = computeMonthPay({ ...base, user_id: 5 }, NOV, { today: "2026-12-09", rules, visits, defaultMinPct: 75 });
  assert.equal(pay.days.find((d) => d.date === "2026-11-05").state, "paid", "before the 16th the visits do not count");
  assert.equal(pay.days.find((d) => d.date === "2026-11-20").state, "unpaid");
  const seg = computeMonthPay(base, NOV, {
    today: "2026-12-09",
    commissionSegments: [{ from: "2026-11-01", to: "2026-11-10", basis: "collected", pct: 2, base: 100.25 }, { from: "2026-11-11", to: "2026-11-30", basis: "sales", pct: 3, base: 100.25 }],
  });
  assert.equal(seg.commission.amount, 5, "2.005 + 3.0075 = 5.0125 -> 5");
  assert.equal(seg.commission.segments.length, 2);
  const half = computeMonthPay(base, NOV, {
    today: "2026-12-09",
    commissionSegments: [{ from: "2026-11-01", to: "2026-11-10", basis: "collected", pct: 1, base: 50 }, { from: "2026-11-11", to: "2026-11-30", basis: "collected", pct: 3, base: 50 }],
  });
  assert.equal(half.commission.amount, 2, "0.5 + 1.5 = 2 once (each part rounded first would be 1 + 2 = 3)");
});

test("pure: the rule of a day, spans and from dates", () => {
  const rules = [rule("2026-03-01", { fixed_salary_amd: 2 }), rule("2026-01-01", { fixed_salary_amd: 1 })];
  assert.equal(ruleOn(rules, "2025-06-01").fixed_salary_amd, 1, "before the first rule: the first rule");
  assert.equal(ruleOn(rules, "2026-02-28").fixed_salary_amd, 1);
  assert.equal(ruleOn(rules, "2026-03-01").fixed_salary_amd, 2);
  assert.equal(ruleOn([], "2026-03-01"), null);
  assert.deepEqual(ruleSpans(rules, "2026-02-01", "2026-03-31").map((x) => [x.from, x.to]), [["2026-02-01", "2026-02-28"], ["2026-03-01", "2026-03-31"]]);
  assert.equal(cleanFromDate("2026-12-17"), "2026-12-17");
  assert.equal(cleanFromDate("2026-11"), "2026-11-01", "the previous app version sends a month");
  for (const bad of ["2026-02-30", "bogus", "1999-12-31", "", null]) assert.equal(cleanFromDate(bad), null, String(bad));
});

test("API: a change from a day keeps the days before it; any day is accepted; a later day waits and starts by itself", async () => {
  const now = yerevanToday();
  const month = now.slice(0, 7);
  const r = await api("/people", "POST", { name: "ITest PayRule A", position: "PayRuleIT A", kind: "office", fixed_salary_amd: 250000, start_date: "2025-01-01" });
  assert.equal(r.status, 201);
  const id = r.data.id;
  const pay = async (m) => (await api(`/people/${id}/pay?month=${m}`)).data;
  const oct = await pay("2026-10");
  assert.equal((await api(`/people/${id}`, "PUT", { fixed_salary_amd: 300000, from_date: "bogus" })).status, 400);
  // a day in the middle of November (more than a month back is allowed: the screen warns first)
  assert.equal((await api(`/people/${id}`, "PUT", { fixed_salary_amd: 500000, from_date: "2026-11-16", reason: "Raise" })).status, 200);
  const nov = await pay(NOV);
  assert.equal(nov.day_pay, 12 * 10000 + 13 * 20000, "the days before the 16th keep 250,000");
  assert.equal((await pay("2026-10")).total, oct.total, "October does not change");
  const { rows: log } = await pool.query("SELECT before, after FROM staff_audit WHERE staff_id = $1 AND action = 'pay_settings_changed'", [id]);
  assert.deepEqual(log.map((x) => [x.before, x.after]), [[{ fixed_salary_amd: 250000 }, { fixed_salary_amd: 500000, effective_from: "2026-11-16" }]]);
  // the visit rule and days off are dated too (they used to rewrite every month)
  assert.equal((await api(`/people/${id}`, "PUT", { paid_dayoffs_per_month: 3, from_date: "2026-11-20" })).status, 200);
  assert.equal(ruleOn((await pool.query("SELECT from_date::text AS from_date, to_date, paid_dayoffs_per_month FROM staff_pay_rules WHERE staff_id = $1", [id])).rows, "2026-11-19").paid_dayoffs_per_month, 0);
  // a later salary change, typed earlier than this later rule, does not overwrite the later rule's days off
  assert.equal((await api(`/people/${id}`, "PUT", { fixed_salary_amd: 450000, from_date: "2026-11-18" })).status, 200);
  const rules = (await pool.query("SELECT from_date::text AS from_date, fixed_salary_amd::float8 AS s, paid_dayoffs_per_month AS d FROM staff_pay_rules WHERE staff_id = $1 ORDER BY from_date", [id])).rows;
  assert.deepEqual(rules.filter((x) => x.from_date >= "2026-11-01").map((x) => [x.from_date, x.s, x.d]), [["2026-11-16", 500000, 0], ["2026-11-18", 450000, 0], ["2026-11-20", 450000, 3]]);
  // a day still ahead: the person row (lists, other screens) keeps today's rule until that day
  const ahead = `${Number(now.slice(0, 4)) + 1}-01-15`;
  assert.equal((await api(`/people/${id}`, "PUT", { fixed_salary_amd: 700000, from_date: ahead })).status, 200);
  assert.equal((await api("/people")).data.people.find((p) => p.id === id).fixed_salary_amd, 450000);
  assert.equal((await pay(month)).fixed_salary_amd, 450000);
  await syncTodayRule(pool, [id], ahead);
  assert.equal((await api("/people")).data.people.find((p) => p.id === id).fixed_salary_amd, 700000, "the hourly job switches it on that day");
  // the previous app version: a month, no from date
  assert.equal((await api(`/people/${id}`, "PUT", { commission_pct: 1, commission_basis: "collected", commission_all_channels: true, effective_from: month })).status, 200);
  assert.ok((await pool.query("SELECT 1 FROM staff_pay_rules WHERE staff_id = $1 AND from_date = $2 AND commission_pct = 1", [id, `${month}-01`])).rows.length);
  // the card's history list
  assert.ok((await pay(month)).pay_rules.length >= 5);
});

test("migration 242: the old month history becomes rules and every month's pay stays identical", async () => {
  const { rows: [u] } = await pool.query("INSERT INTO users (email, password_hash, name, role) VALUES ('itest-payrule-rep-' || floor(random() * 1e9)::text || '@x.test', 'x', 'ITest PayRule Rep', 'sales_manager') RETURNING id");
  const { rows: [p] } = await pool.query(
    `INSERT INTO staff_members (user_id, name, position, kind, fixed_salary_amd, visit_based, min_visit_pct, paid_dayoffs_per_month, commission_basis, commission_pct, commission_all_channels, start_date)
     VALUES ($1, 'ITest PayRule Old', 'PayRuleIT Old', 'rep', 300000, true, 60, 2, 'collected', 2, false, '2026-08-11') RETURNING *, start_date::text AS start_date, fixed_salary_amd::float8 AS fixed_salary_amd, commission_pct::float8 AS commission_pct`,
    [u.id]
  );
  // its own made-up direction and its own Cashflow rows: the collected base is this test's money only (an "all directions" person counted
  // every Oil order row of the shared database, so another file's row in the same shard changed the expected pay -- #827/#829 CI)
  const channel = `PRIT-${p.id}-${Date.now().toString(36)}`;
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2026-01-01')", [p.id, channel]);
  const { rows: [oil] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order' LIMIT 1");
  const { rows: [acc] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`ITest PayRule Cash ${channel}`]);
  const ownRows = [];
  for (const [d, amount] of [["2026-08-20", 400000], ["2026-09-15", 250000], ["2026-10-10", 300000], ["2026-11-20", 500000], ["2026-12-05", 150000]]) {
    const { rows: [e] } = await pool.query(
      "INSERT INTO cash_entries (entry_date, amount, amount_amd, account_id, category_id, origin, sales_rep) VALUES ($1, $2, $2, $3, $4, 'manual', $5) RETURNING id",
      [d, amount, acc.id, oil.id, channel]
    );
    ownRows.push(e.id);
  }
  await pool.query(
    `INSERT INTO staff_salary_history (staff_id, effective_month, fixed_salary_amd, commission_pct) VALUES ($1, '2026-08-01', 240000, 1.5), ($1, '2026-10-01', 270000, 1.5), ($1, '2026-11-01', 300000, 2)`,
    [p.id]
  );
  await pool.query("INSERT INTO staff_days (staff_id, day, status) VALUES ($1, '2026-09-03', 'dayoff'), ($1, '2026-09-04', 'dayoff'), ($1, '2026-09-05', 'dayoff'), ($1, '2026-10-07', 'half_day'), ($1, '2026-11-12', 'extra')", [p.id]);
  // the old way: the month terms of that month, the rest from the person row
  const old = async (month) => {
    const s = await withTermsOf(p, month);
    return computeMonthPay(s, month, {
      today: "2026-12-09", holidays: await holidaysOf(month), defaultMinPct: (await getStaffSettings()).min_visit_pct,
      marks: await marksOf(p.id, month), visits: new Map(), commissionBase: await commissionBaseOf(s, month), items: await itemsOf(p.id, month), claims: [],
    });
  };
  const expected = {};
  for (const m of ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]) expected[m] = await old(m);
  // the migration as it ran on deploy (its statements only add what is missing)
  await pool.query("DELETE FROM staff_pay_rules WHERE staff_id = $1", [p.id]);
  await pool.query(readFileSync(`${MIGRATIONS_DIR}/242_staff_pay_rules.sql`, "utf8"));
  const { rows: made } = await pool.query("SELECT from_date::text AS d, fixed_salary_amd::float8 AS s, commission_pct::float8 AS c, commission_basis AS b, visit_based AS v, min_visit_pct AS m, paid_dayoffs_per_month AS o FROM staff_pay_rules WHERE staff_id = $1 ORDER BY from_date", [p.id]);
  assert.deepEqual(made, [
    { d: "2026-08-01", s: 240000, c: 1.5, b: "collected", v: true, m: 60, o: 2 },
    { d: "2026-10-01", s: 270000, c: 1.5, b: "collected", v: true, m: 60, o: 2 },
    { d: "2026-11-01", s: 300000, c: 2, b: "collected", v: true, m: 60, o: 2 },
  ]);
  for (const [m, want] of Object.entries(expected)) {
    const got = await payForStaff(p, m, { today: "2026-12-09" });
    for (const k of ["total", "day_pay", "day_pay_to_date", "day_pay_max", "daily_rate", "paid_days", "unpaid_days", "unchecked_days", "working_days"]) assert.equal(got[k], want[k], `${m} ${k}`);
    assert.equal(got.commission.amount, want.commission.amount, `${m} commission`);
    assert.equal(got.commission.base_amd, want.commission.base_amd, `${m} base`);
    assert.deepEqual(got.days.map((d) => d.state), want.days.map((d) => d.state), `${m} days`);
  }
  // the base is this test's own money, not zero (otherwise the commission comparison would prove nothing)
  assert.ok(expected["2026-10"].commission.base_amd > 0, "October base from its own rows");
  await pool.query("DELETE FROM cash_entries WHERE id = ANY($1)", [ownRows]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [acc.id]);
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = $1", [p.id]);
  await pool.query("DELETE FROM staff_members WHERE id = $1", [p.id]);
  await pool.query("DELETE FROM users WHERE id = $1", [u.id]);
});

test("review: a save compares with TODAY's rule -- a name-only save keeps earlier rules; a days-off change from later keeps a raise typed for later", async () => {
  const now = yerevanToday();
  const month = now.slice(0, 7);
  const r = await api("/people", "POST", { name: "ITest PayRule B", position: "PayRuleIT B", kind: "office", fixed_salary_amd: 400000, start_date: "2025-01-01" });
  const id = r.data.id;
  const rows = async () => (await pool.query("SELECT from_date::text AS d, fixed_salary_amd::float8 AS s, paid_dayoffs_per_month AS o FROM staff_pay_rules WHERE staff_id = $1 ORDER BY from_date", [id])).rows;
  // a raise from yesterday-or-today inside this month, then a save of the whole form with only the position changed (no from date: the 1st)
  const day = now.slice(8) === "01" ? now : `${month}-02`;
  assert.equal((await api(`/people/${id}`, "PUT", { fixed_salary_amd: 500000, from_date: day })).status, 200);
  const form = { name: "ITest PayRule B", position: "PayRuleIT B2", fixed_salary_amd: 500000, commission_basis: "none", commission_pct: 0, visit_based: false, min_visit_pct: null, paid_dayoffs_per_month: 0 };
  const before = await rows();
  assert.equal((await api(`/people/${id}`, "PUT", form)).status, 200);
  assert.deepEqual(await rows(), before, "nothing in the form's rule changed: no rule is written");
  // a raise for a later month, then days off changed from that month with the form showing today's salary
  const ahead = `${Number(now.slice(0, 4)) + 1}-01-01`;
  assert.equal((await api(`/people/${id}`, "PUT", { fixed_salary_amd: 600000, from_date: ahead })).status, 200);
  assert.equal((await api(`/people/${id}`, "PUT", { ...form, paid_dayoffs_per_month: 2, from_date: ahead })).status, 200);
  const last = (await rows()).at(-1);
  assert.deepEqual(last, { d: ahead, s: 600000, o: 2 }, "the January raise stays");
  // the old app (a month, all fields): only the salary it changed goes back to that month
  assert.equal((await api(`/people/${id}`, "PUT", { ...form, fixed_salary_amd: 450000, effective_from: month })).status, 200);
  assert.equal((await rows()).find((x) => x.d === `${month}-01`).o, 0, "today's days off are not copied into the month's 1st");
});

test("review: one earning part names its basis; a first rule inside the month is not a change", () => {
  const rules = [rule("2026-01-01", { commission_basis: "collected", commission_pct: 3 }), rule("2026-11-16", { commission_basis: "none" })];
  const pay = computeMonthPay(base, NOV, {
    today: "2026-12-09", rules,
    commissionSegments: [{ from: "2026-11-01", to: "2026-11-15", basis: "collected", pct: 3, base: 1000000 }, { from: "2026-11-16", to: "2026-11-30", basis: "none", pct: 0, base: 0 }],
  });
  assert.equal(pay.commission.basis, "collected");
  assert.equal(pay.commission.pct, 3);
  assert.equal(pay.commission.amount, 30000);
  assert.deepEqual(ruleSpans([rule("2026-11-10", { fixed_salary_amd: 1 })], "2026-11-01", "2026-11-30").map((x) => [x.from, x.to]), [["2026-11-01", "2026-11-30"]]);
});
