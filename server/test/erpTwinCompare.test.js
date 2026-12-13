import test from "node:test";
import assert from "node:assert/strict";
import { compareErpOrder, isCloseMatch, compareCandidates, bestCloseMatch } from "../src/orders/erpTwinCompare.js";

const items = (o) => Object.entries(o).map(([pid, qty]) => ({ pid, qty }));

test("12 % case: 3 units off over 25 Excel units, total 0.4 % off", () => {
  const c = compareErpOrder(items({ a: 10, b: 10, c: 8 }), items({ a: 10, b: 10, c: 5 }), 339700, 338200);
  assert.deepEqual([c.products_same, c.products_total, c.qty_diff_pct, c.total_diff_pct], [3, 3, 12, 0.4]);
  assert.equal(isCloseMatch(c), true);
});

test("identical is 0; a tiny difference shows as 1, never 0", () => {
  assert.equal(compareErpOrder(items({ a: 5 }), items({ a: 5 }), 100, 100).qty_diff_pct, 0);
  const tiny = compareErpOrder(items({ a: 1000 }), items({ a: 1001 }), 100, 100);
  assert.equal(tiny.qty_diff_pct, 1);
  assert.equal(isCloseMatch(compareErpOrder(items({ a: 5 }), items({ a: 5 }), 1, 1)), false, "identical is a twin, not a close match");
});

test("unknown Excel quantity: no quantity difference; a line without a code matches nothing", () => {
  const u = compareErpOrder(items({ a: 5, b: 2 }), [{ pid: "a", qty: null }, { pid: "a", qty: 5 }, { pid: "b", qty: 2 }], 1, 1);
  assert.deepEqual([u.products_same, u.products_total, u.qty_diff_pct, isCloseMatch(u)], [2, 2, null, false]);
  const n = compareErpOrder([{ pid: null, qty: 5 }, { pid: "a", qty: 5 }], items({ a: 5 }), 1, 1);
  assert.deepEqual([n.products_same, n.products_total, n.qty_diff_pct, isCloseMatch(n)], [1, 2, 100, false]);
  assert.equal(compareErpOrder(items({ a: 5 }), [], 1, 0).total_diff_pct, null);
});

test("15 % shown is close, 16 % is not; quantities 0 or below are ignored", () => {
  assert.equal(isCloseMatch(compareErpOrder(items({ a: 23 }), items({ a: 20 }), 1, 1)), true); // 15 %
  assert.equal(isCloseMatch(compareErpOrder(items({ a: 116 }), items({ a: 100 }), 1, 1)), false); // 16 %
  assert.equal(compareErpOrder(items({ a: 5, b: 0 }), items({ a: 5 }), 1, 1).products_total, 1);
});

test("total: the same only within 1 AMD; a small gap shows at least 0.1 %", () => {
  assert.equal(compareErpOrder([], [], 1000400, 1000000).total_diff_pct, 0.1);
  assert.equal(compareErpOrder([], [], 1000001, 1000000).total_diff_pct, 0);
  assert.equal(compareErpOrder([], [], 339700, 338200).total_diff_pct, 0.4);
});

test("list order and the closest match", () => {
  const row = (id, o) => ({ erp_order_id: id, suggest: false, in_window: true, matches: false, products_same: 3, qty_diff_pct: 5, qty_diff_raw: 5, days_apart: 0, diff_amd: 0, close: false, ...o });
  const rows = [
    row("out", { in_window: false, products_same: 9 }),
    row("fewer", { products_same: 2 }),
    row("later", { days_apart: 3 }),
    row("nearer", { qty_diff_pct: 2 }),
    row("unknown", { qty_diff_pct: null }),
    row("twin", { matches: true, products_same: 1 }),
  ];
  assert.deepEqual([...rows].sort(compareCandidates).map((r) => r.erp_order_id), ["twin", "nearer", "later", "unknown", "fewer", "out"]);
  const close = [row("c-out", { close: true, in_window: false, qty_diff_raw: 1 }), row("c-12", { close: true, qty_diff_raw: 12 }), row("c-4far", { close: true, qty_diff_raw: 4, days_apart: 5 }), row("c-4", { close: true, qty_diff_raw: 4, days_apart: 1 })];
  assert.equal(bestCloseMatch(close).erp_order_id, "c-4");
  assert.equal(bestCloseMatch([row("x")]), null);
  assert.equal(bestCloseMatch([row("only-out", { close: true, in_window: false })]), null, "out of the window: badge only");
  assert.equal(bestCloseMatch([row("taken", { close: true, taken: true })]), null, "claimed by another app order");
});
