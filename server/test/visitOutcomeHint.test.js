// The check-in's outcome hints (client/public/js/visitOutcomeHint.js, owner 2026-12-13): which "Visit outcome" tiles fit today's plan.
import test from "node:test";
import assert from "node:assert/strict";
import { outcomeHints } from "../../client/public/js/visitOutcomeHint.js";

const overdueDebt = { debt_summary: { overdue_amd: 250000, oldest_due_days: 30 } };

test("overdue debt highlights Payment received", () => {
  assert.deepEqual(outcomeHints(overdueDebt), { payment_collected: "debt_overdue" });
});

test("debt not yet due, a data error or a never-chased direction is no payment hint", () => {
  assert.deepEqual(outcomeHints({ debt_summary: { overdue_amd: 0, oldest_due_days: -5 } }), {});
  assert.deepEqual(outcomeHints({ ...overdueDebt, erp_aging_bucket: "Data error - review" }), {});
  assert.deepEqual(outcomeHints({ ...overdueDebt, debt_mode: "none" }), {});
  // a "call" direction still pays at a visit when the rep is there
  assert.deepEqual(outcomeHints({ ...overdueDebt, debt_mode: "call" }), { payment_collected: "debt_overdue" });
});

test("a packed order / today's delivery highlights Products delivered", () => {
  assert.deepEqual(outcomeHints({ delivery_due: true }), { customer_unavailable: "delivery_due" });
  assert.deepEqual(outcomeHints({ delivery_due: false }), {});
  assert.deepEqual(outcomeHints({}), {}); // an older server sends no delivery_due
});

test("the reorder rhythm highlights Order placed, due or late", () => {
  assert.deepEqual(outcomeHints({ reorder_state: "due" }), { order_placed: "order_due" });
  assert.deepEqual(outcomeHints({ reorder_state: "late" }), { order_placed: "order_late" });
  assert.deepEqual(outcomeHints({ reorder_state: null }), {});
});

test("several plans at once: every fitting tile, nothing pre-selected", () => {
  assert.deepEqual(outcomeHints({ ...overdueDebt, delivery_due: true, reorder_state: "late" }), {
    payment_collected: "debt_overdue",
    customer_unavailable: "delivery_due",
    order_placed: "order_late",
  });
});

test("no hints for the office check-in, a closed customer, a competitor or nothing loaded", () => {
  const busy = { ...overdueDebt, delivery_due: true, reorder_state: "due" };
  assert.deepEqual(outcomeHints({ ...busy, checkin_for_all: true }), {});
  assert.deepEqual(outcomeHints({ ...busy, closed_at: "2026-12-01T00:00:00Z" }), {});
  assert.deepEqual(outcomeHints({ ...busy, customer_tier: "competitor" }), {});
  assert.deepEqual(outcomeHints(null), {});
});
