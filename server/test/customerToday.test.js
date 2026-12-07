// The customer card's "Today" line (client/public/js/customerToday.js, owner 2026-12-07, plan G): one action, first match wins.
import test from "node:test";
import assert from "node:assert/strict";
import { todayAction } from "../../client/public/js/customerToday.js";

const overdueDebt = { debt_summary: { overdue_amd: 1076100, oldest_due_days: 539 } };
const schedule = (over = {}) => ({ planned_today: false, visited_today: false, cadence: { overdue: false, overdue_days: 0 }, ...over });

test("overdue debt comes first, with the usual order size", () => {
  const a = todayAction({ ...overdueDebt, reorder_state: "late", usual_order_amd: 349500.4 }, schedule({ planned_today: true }));
  assert.deepEqual(a, { kind: "collect", byCall: false, overdueAmd: 1076100, lateDays: 539, usualAmd: 349500 });
});

test("a data error never asks to collect (no overdue amount is shown for it)", () => {
  const a = todayAction({ ...overdueDebt, erp_aging_bucket: "Data error - review", reorder_state: "due", reorder_days_since: 20, reorder_gap_days: 14 }, schedule());
  assert.equal(a.kind, "order");
});

test("the direction's debt mode: never chased (KF, CAS) = no collect; call (OEM, CVO, PCO, SM B2B) = by phone", () => {
  assert.equal(todayAction({ ...overdueDebt, debt_mode: "none" }, schedule()), null);
  assert.equal(todayAction({ ...overdueDebt, debt_mode: "none", reorder_state: "due" }, schedule()).kind, "order");
  const call = todayAction({ ...overdueDebt, debt_mode: "call" }, schedule());
  assert.equal(call.kind, "collect");
  assert.equal(call.byCall, true);
});

test("debt not yet due is not an action", () => {
  assert.equal(todayAction({ debt_summary: { overdue_amd: 0, oldest_due_days: -12 } }, schedule()), null);
});

test("the order when the usual gap has passed", () => {
  assert.deepEqual(todayAction({ reorder_state: "due", reorder_days_since: 15, reorder_gap_days: 14 }, schedule()), { kind: "order", late: false, daysSince: 15, gapDays: 14, usualAmd: null });
  assert.equal(todayAction({ reorder_state: "late", reorder_days_since: 40, reorder_gap_days: 14 }, schedule()).late, true);
});

test("the visit: planned today, or late against the rhythm; none once visited today", () => {
  assert.deepEqual(todayAction({}, schedule({ planned_today: true })), { kind: "visit", planned: true, usualAmd: null });
  assert.deepEqual(todayAction({}, schedule({ cadence: { overdue: true, overdue_days: 6 } })), { kind: "visit", planned: false, usualAmd: null });
  assert.equal(todayAction({}, schedule({ planned_today: true, visited_today: true })), null);
  // no schedule loaded: the customer's own overdue flag
  assert.equal(todayAction({ overdue: true }, null).kind, "visit");
});

test("nothing to do = no line; closed, competitor and never-visited channels get no visit", () => {
  assert.equal(todayAction({}, schedule()), null);
  assert.equal(todayAction({ ...overdueDebt, closed_at: "2026-11-01" }, schedule()), null);
  assert.equal(todayAction({ ...overdueDebt, customer_tier: "competitor" }, schedule()), null);
  assert.equal(todayAction({ requires_visit: false, overdue: true }, schedule({ planned_today: true })), null);
  assert.equal(todayAction({}, schedule({ no_visit: true, planned_today: true })), null);
  assert.equal(todayAction(null, null), null);
});
