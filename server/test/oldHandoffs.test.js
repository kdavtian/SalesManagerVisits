// Which payments the Excel's lines cover (money/oldHandoffs.js): each line proves ONE payment.
import test from "node:test";
import assert from "node:assert/strict";
import { coveredByLines } from "../src/money/oldHandoffs.js";

const pay = (id, day, key_day = null, group = "10153|50000") => ({ id, group, day, key_day });
const line = (day, n = 1, group = "10153|50000") => ({ group, day, n });
const covered = (p, l) => [...coveredByLines(p, l)].sort((a, b) => a - b);

test("two equal payments and one Excel line: one is covered, not both", () => {
  assert.deepEqual(covered([pay(1, "2026-11-06"), pay(2, "2026-11-09")], [line("2026-11-07")]), [1]);
  assert.deepEqual(covered([pay(1, "2026-11-06"), pay(2, "2026-11-09")], [line("2026-11-07"), line("2026-11-10")]), [1, 2]);
  assert.deepEqual(covered([pay(1, "2026-11-06"), pay(2, "2026-11-06")], [line("2026-11-06", 2)]), [1, 2]);
});
test("a payment already matched to its line keeps it; other customers, amounts and days too far apart prove nothing", () => {
  assert.deepEqual(covered([pay(1, "2026-11-06"), pay(2, "2026-11-09", "2026-11-07")], [line("2026-11-07")]), [2]);
  assert.deepEqual(covered([pay(1, "2026-11-06")], [line("2026-11-12")]), []);
  assert.deepEqual(covered([pay(1, "2026-11-06")], [line("2026-11-06", 1, "10153|40000"), line("2026-11-06", 1, "10246|50000")]), []);
});
test("the pairing finds a line for everybody when there is one", () => {
  assert.deepEqual(covered([pay(1, "2026-11-01"), pay(2, "2026-11-08")], [line("2026-11-05"), line("2026-11-12")]), [1, 2]);
});
