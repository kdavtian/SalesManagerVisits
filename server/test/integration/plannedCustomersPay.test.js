// Improvement plan 1.3 (owner, 2026-11-29): the weekly route plan counts for the "75 % of planned visits or the day is unpaid" rule, the
// rep's Home card, the afternoon reminder and Vaghinak (field/plannedCustomers.js). A waiting / refused one-off change does not empty the
// day; days before app_settings.weekly_plan_pay_from keep the old count; a finished rule day is frozen.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackCheckin } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { computeMonthPay, visitsOf } from "../../src/money/payroll.js";
import { plannedForUsers, plannedDaysOf, effectiveOneOffIds, fallbackForChange, freezeRuleDay, freezeFinishedDays } from "../../src/field/plannedCustomers.js";
import { removeFromPlans } from "../../src/customers/customerLifecycle.js";
import { plannedForDay } from "../../src/team/vaghinak/engine.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

// March 2025, long past: Wednesdays 5, 12, 19, 26; Friday 14. The weekly rule counts from the 10th in this test (passed to visitsOf,
// not written to app_settings: test files run in parallel on one database).
const MONTH = "2025-03";
const PAY_FROM = "2025-03-10";
const TODAY = "2025-04-15"; // the whole month is over
const REP = { fixed_salary_amd: 270000, visit_based: true, min_visit_pct: null, paid_dayoffs_per_month: 0, commission_basis: "none", commission_pct: 0 };
let rep, repCookie, director, directorCookie, c;

async function visitAt(customerId, day) {
  const { rows } = await pool.query(
    "INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, timestamp) VALUES ($1, $2, 40.18, 44.51, 5, true, $3) RETURNING id",
    [customerId, rep.id, `${day}T08:00:00Z`]
  );
  trackCheckin(rows[0].id);
}
const setRule = (dow, ids) =>
  pool.query(
    `INSERT INTO visit_plan_rules (user_id, day_of_week, customer_ids, created_by, active) VALUES ($1, $2, $3, $1, true)
     ON CONFLICT (user_id, day_of_week) DO UPDATE SET customer_ids = EXCLUDED.customer_ids, active = true`,
    [rep.id, dow, ids]
  );
// the rep has a login (the visits read are that login's): without one the visit rule pays no unmarked day
const pay = async (extra = {}) => computeMonthPay({ ...REP, user_id: rep.id }, MONTH, { today: TODAY, holidays: new Set(), defaultMinPct: 75, visits: await visitsOf(rep.id, MONTH, pool, TODAY, { payFrom: PAY_FROM }), ...extra });
const dayOf = (p, d) => p.days.find((x) => x.date === d);

test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  repCookie = await loginAs(rep.email);
  director = await createUser("admin");
  directorCookie = await loginAs(director.email);
  c = [];
  for (let i = 0; i < 4; i++) c.push((await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id })).id);
  await pool.query("DELETE FROM weekly_plan_days WHERE day BETWEEN '2025-03-01' AND '2025-05-31'");
  await setRule(3, c); // every Wednesday: the 4 customers
});
test.after(async () => {
  await pool.query("DELETE FROM weekly_plan_days WHERE day BETWEEN '2025-03-01' AND '2025-05-31'");
  await pool.query("DELETE FROM weekly_plan_days WHERE day >= $1::date - 1", [yerevanToday()]);
  await pool.query("DELETE FROM visit_plans WHERE user_id = $1", [rep.id]);
  await pool.query("DELETE FROM visit_plan_rules WHERE user_id = $1", [rep.id]);
  await cleanupAll();
  await stopTestServer();
});

test("the pure rules: approved wins, a waiting change keeps the plan in force before it", () => {
  assert.deepEqual(effectiveOneOffIds({ status: "approved", customer_ids: [1, 2] }), [1, 2]);
  assert.equal(effectiveOneOffIds({ status: "pending", customer_ids: [1, 2], fallback_customer_ids: null }), null, "null = the weekly rule");
  assert.deepEqual(effectiveOneOffIds({ status: "rejected", customer_ids: [9], fallback_customer_ids: [1] }), [1]);
  assert.equal(fallbackForChange({ status: "approved", customer_ids: [1] }, "approved"), null);
  assert.deepEqual(fallbackForChange({ status: "approved", customer_ids: [1] }, "pending"), [1]);
  assert.deepEqual(fallbackForChange({ status: "pending", customer_ids: [5], fallback_customer_ids: [1] }, "pending"), [1]);
  assert.equal(fallbackForChange(null, "pending"), null);
});

test("a weekly-rule day under 75 % is unpaid; at 75 % it is paid", async () => {
  await visitAt(c[0], "2025-03-12");
  await visitAt(c[1], "2025-03-12"); // 2 of 4 = 50 %
  for (const id of c.slice(0, 3)) await visitAt(id, "2025-03-26"); // 3 of 4 = 75 %
  const p = await pay();
  assert.deepEqual([dayOf(p, "2025-03-12").planned, dayOf(p, "2025-03-12").done, dayOf(p, "2025-03-12").state], [4, 2, "unpaid"]);
  assert.deepEqual([dayOf(p, "2025-03-26").planned, dayOf(p, "2025-03-26").done, dayOf(p, "2025-03-26").state], [4, 3, "paid"]);
  assert.equal(dayOf(p, "2025-03-17").state, "paid", "a Monday with no rule and no plan is paid automatically, as before");
});

test("days before the start date keep the old count: a rule day there is not measured", async () => {
  const p = await pay();
  assert.equal(dayOf(p, "2025-03-05").planned, null, "Wednesday the 5th is before 2025-03-10");
  assert.equal(dayOf(p, "2025-03-05").state, "paid");
  // an approved one-off plan before the start date still counts, the old way
  await pool.query("INSERT INTO visit_plans (user_id, plan_date, customer_ids, status, created_by) VALUES ($1, '2025-03-04', $2, 'approved', $1)", [rep.id, [c[0], c[1]]]);
  const again = await pay();
  assert.deepEqual([dayOf(again, "2025-03-04").planned, dayOf(again, "2025-03-04").state], [2, "unpaid"]);
});

test("a day off or a holiday is not measured, as pay does today", async () => {
  const p = await pay({ marks: new Map([["2025-03-12", "dayoff"]]), holidays: new Set(["2025-03-26"]) });
  assert.equal(dayOf(p, "2025-03-12").state, "dayoff_unpaid", "a day off, not a failed visit day");
  assert.equal(dayOf(p, "2025-03-26").state, "off");
});

test("a finished rule day is frozen: changing the rule later does not rewrite it", async () => {
  await pay(); // the 12th is read, so it is frozen
  await setRule(3, [c[0]]);
  const p = await pay();
  assert.equal(dayOf(p, "2025-03-12").planned, 4, "still the 4 customers the rule had that day");
  await setRule(3, c);
});

test("an approved one-off plan overrides the rule; a waiting or refused change keeps it; approving switches", async () => {
  // Wednesday the 19th: an approved one-off plan of one customer, visited -> 100 %, although the rule had 4
  await pool.query("INSERT INTO visit_plans (user_id, plan_date, customer_ids, status, created_by) VALUES ($1, '2025-03-19', $2, 'approved', $1)", [rep.id, [c[0]]]);
  await visitAt(c[0], "2025-03-19");
  assert.deepEqual([dayOf(await pay(), "2025-03-19").planned, dayOf(await pay(), "2025-03-19").state], [1, "paid"]);

  // the rep asks to change it (a new list waits for approval): the approved list keeps counting
  const ask = await apiRequest("/api/visit-plans", { method: "POST", cookie: repCookie, body: { date: "2025-03-19", customer_ids: c.slice(0, 3) } });
  assert.equal(ask.status, 201);
  assert.equal(ask.data.status, "pending");
  assert.deepEqual(ask.data.fallback_customer_ids, [c[0]]);
  assert.equal(dayOf(await pay(), "2025-03-19").planned, 1, "pending does not empty or replace the day");

  // refused: still the earlier approved list
  const no = await apiRequest(`/api/visit-plans/${ask.data.id}`, { method: "PATCH", cookie: directorCookie, body: { action: "reject", reason: "no" } });
  assert.equal(no.status, 200);
  assert.equal(dayOf(await pay(), "2025-03-19").planned, 1);

  // a new request, approved: the new list counts (1 of 3 visited -> unpaid)
  const again = await apiRequest("/api/visit-plans", { method: "POST", cookie: repCookie, body: { date: "2025-03-19", customer_ids: c.slice(0, 3) } });
  assert.deepEqual(again.data.fallback_customer_ids, [c[0]], "a refused row passes on the plan in force, not its own refused list");
  const yes = await apiRequest(`/api/visit-plans/${again.data.id}`, { method: "PATCH", cookie: directorCookie, body: { action: "approve" } });
  assert.equal(yes.data.fallback_customer_ids, null);
  assert.deepEqual([dayOf(await pay(), "2025-03-19").planned, dayOf(await pay(), "2025-03-19").state], [3, "unpaid"]);
});

test("a waiting change on a rule day keeps the weekly rule (pay, Vaghinak, the shared module)", async () => {
  // Friday the 14th has no rule: give it one, then the rep asks for a one-off change
  await setRule(5, [c[2], c[3]]);
  await pool.query("DELETE FROM weekly_plan_days WHERE day = '2025-03-14'"); // frozen by the earlier tests without a Friday rule: unfreeze
  const ask = await apiRequest("/api/visit-plans", { method: "POST", cookie: repCookie, body: { date: "2025-03-14", customer_ids: [c[0]] } });
  assert.equal(ask.data.status, "pending");
  assert.equal(ask.data.fallback_customer_ids, null, "it replaced the weekly rule");
  const days = await plannedDaysOf(rep.id, "2025-03-14", "2025-03-14", { today: TODAY });
  assert.deepEqual(days.get("2025-03-14").sort(), [c[2], c[3]].sort());
  const one = await plannedForUsers([rep.id], "2025-03-14", { today: TODAY });
  assert.equal(one.get(rep.id).source, "rule");
  const v = await plannedForDay(pool, [rep.id], "2025-03-14");
  assert.deepEqual([...v.get(rep.id)].sort(), [c[2], c[3]].sort(), "Vaghinak sees the same plan");
  await pool.query("DELETE FROM visit_plan_rules WHERE user_id = $1 AND day_of_week = 5", [rep.id]);
});

test("Home card: today's weekly rule with a waiting change still shows the rule's customers", async () => {
  const today = yerevanToday();
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  await setRule(dow, [c[0], c[1], c[2], c[3]]);
  await pool.query("DELETE FROM visit_plans WHERE user_id = $1 AND plan_date = $2", [rep.id, today]);
  const ask = await apiRequest("/api/visit-plans", { method: "POST", cookie: repCookie, body: { date: today, customer_ids: [c[0]] } });
  assert.equal(ask.data.status, "pending");
  const r = await apiRequest("/api/visit-plans/my-day", { cookie: repCookie });
  assert.equal(r.status, 200);
  assert.equal(r.data.planned, 4, "the waiting change does not empty the card");
  assert.equal(r.data.required, 3);
  await pool.query("DELETE FROM visit_plans WHERE user_id = $1 AND plan_date = $2", [rep.id, today]);
  if (dow !== 3) await pool.query("DELETE FROM visit_plan_rules WHERE user_id = $1 AND day_of_week = $2", [rep.id, dow]);
});

test("a frozen day is read back, not recomputed; deleting a customer does not rewrite it (paid history)", async () => {
  await pay(); // freezes the month's past days
  const before = await freezeRuleDay("2025-03-12");
  assert.equal(before.get(rep.id).length, 4);
  await setRule(3, [c[0]]);
  assert.deepEqual((await freezeRuleDay("2025-03-12")).get(rep.id), before.get(rep.id), "a second freeze returns what was stored");
  await removeFromPlans(pool, c[3]); // what deleting a customer does to plans
  const { rows: [row] } = await pool.query("SELECT plans FROM weekly_plan_days WHERE day = '2025-03-12'");
  assert.ok(row.plans[String(rep.id)].includes(c[3]), "the frozen past day still lists the deleted customer");
  assert.equal(dayOf(await pay(), "2025-03-12").planned, 4, "so a paid day is not recalculated");
  await setRule(3, c);
});

test("pay does not resolve days after today (they are 'future' whatever they hold)", async () => {
  const mid = await visitsOf(rep.id, MONTH, pool, "2025-03-20", { payFrom: PAY_FROM });
  assert.ok(![...mid.keys()].some((d) => d > "2025-03-20"), "nothing after today");
  assert.ok(mid.has("2025-03-19"));
});

test("a weekly rule counts only customers the rep may check in at (a reassigned one is left out)", async () => {
  const other = await createUser("sales_manager");
  const theirs = (await createCustomer({ created_by: other.id, assigned_manager_id: other.id })).id;
  await setRule(2, [c[0], theirs]); // Tuesdays: one own customer and one now assigned to someone else
  await pool.query("DELETE FROM weekly_plan_days WHERE day = '2025-05-13'");
  const days = await plannedDaysOf(rep.id, "2025-05-13", "2025-05-13", { today: "2025-06-01" });
  assert.deepEqual(days.get("2025-05-13"), [c[0]], "the other rep's customer is not in the pay denominator");
  await pool.query("DELETE FROM visit_plan_rules WHERE user_id = $1 AND day_of_week = 2", [rep.id]);
});

test("the job freezes today from 23:30 Yerevan, so a rule edit after midnight cannot reach the finished day", async () => {
  await setRule(5, [c[0], c[1]]); // Friday 2025-05-16
  await pool.query("DELETE FROM weekly_plan_days WHERE day BETWEEN '2025-05-15' AND '2025-05-16'");
  assert.deepEqual((await freezeFinishedDays(new Date("2025-05-16T19:00:00Z"))).frozen, ["2025-05-15"], "23:00: only yesterday");
  assert.deepEqual((await freezeFinishedDays(new Date("2025-05-16T19:40:00Z"))).frozen, ["2025-05-15", "2025-05-16"], "23:40: today too");
  await setRule(5, [c[0]]); // edited after midnight
  const days = await plannedDaysOf(rep.id, "2025-05-16", "2025-05-16", { today: "2025-05-17" });
  assert.deepEqual(days.get("2025-05-16").sort(), [c[0], c[1]].sort());
  await pool.query("DELETE FROM visit_plan_rules WHERE user_id = $1 AND day_of_week = 5", [rep.id]);
});
