// "With goods on the way" (owner, 2026-12-10): days_with_coming = (free stock + coming) / daily, only when something is coming. Display
// only: the order of a line never depends on it.
import test from "node:test";
import assert from "node:assert/strict";
import { purchaseLine } from "../../client/public/js/shared/purchaseSuggestion.js";

const base = { stockNow: 40, wanted: 0, daily: 2, leadTimeDays: 45, coverDays: 45, safetyStock: 0, stepPieces: 60 };

test("days_with_coming: free stock + goods on the way over the sales a day; null when nothing is coming or nothing sells", () => {
  const a = purchaseLine({ ...base, comingLots: [{ qty: 60, inDays: 10 }, { qty: 20, inDays: null }] });
  assert.equal(a.days_now, 20);
  assert.equal(a.days_with_coming, 60, "(40 + 80) / 2");
  assert.equal(purchaseLine({ ...base }).days_with_coming, null);
  assert.equal(purchaseLine({ ...base, coming: 30 }).days_with_coming, 35);
  assert.equal(purchaseLine({ ...base, daily: 0, coming: 30 }).days_with_coming, null);
  assert.equal(purchaseLine({ ...base, stockNow: -5, coming: 25 }).days_with_coming, 10, "pieces owed come off the goods on the way");
});

test("days_with_coming changes no order quantity: every other number of the line is what it was", () => {
  const line = purchaseLine({ ...base, comingLots: [{ qty: 60, inDays: 10 }] });
  const { days_with_coming, ...rest } = line;
  assert.equal(days_with_coming, 50);
  assert.deepEqual(Object.keys(rest).sort(), ["after_receiving", "backlog", "base_need", "cover_need", "days_after_receiving", "days_now", "lost_before_arrival", "lost_days", "need", "order", "rounding", "runs_out_before_arrival", "safety_used", "stock_at_arrival", "suggested", "too_much", "wished"]);
  // 40 + 60 on day 10 - 90 sold in 45 days = 10 left on arrival; 2 a day x 45 cover days - 10 = 80 -> 2 steps of 60
  assert.equal(rest.suggested, 120);
  assert.equal(purchaseLine({ ...base, coming: 60 }).need, purchaseLine({ ...base, comingLots: [{ qty: 60, inDays: null }] }).need);
});
