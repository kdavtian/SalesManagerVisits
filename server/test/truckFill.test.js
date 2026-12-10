// Fill the truck (owner, 2026-12-10, idea 3): the weight of a piece (Excel Pack Netto kg / Items per Pack, else litres x 0.9), how full a
// truck an order makes, and the fill that adds whole steps to the products that run out first until the truck is full.
import test from "node:test";
import assert from "node:assert/strict";
import { pieceKg, truckLoad, fillTruck } from "../src/products/purchaseSuggestion.js";

test("pieceKg: the Excel weight per piece, else litres x 0.9 (estimated), else none", () => {
  assert.deepEqual(pieceKg({ pack_netto_kg: 10.8, items_per_pack: 12, unit: "1L" }), { kg: 0.9, estimated: false });
  assert.deepEqual(pieceKg({ pack_netto_kg: "17.6", items_per_pack: "4", size_l: 4 }), { kg: 4.4, estimated: false });
  const est = pieceKg({ pack_netto_kg: null, items_per_pack: 12, unit: "4 L" });
  assert.equal(est.estimated, true);
  assert.ok(Math.abs(est.kg - 3.6) < 1e-9);
  assert.deepEqual(pieceKg({ pack_netto_kg: 5, items_per_pack: 0, size_l: 208 }).estimated, true, "no items per pack: estimated");
  assert.deepEqual(pieceKg({ name: "Banner" }), { kg: null, estimated: false });
});

test("truckLoad: percent of the last truck, trucks, room, pallets, the hint under the threshold", () => {
  const a = truckLoad(6200, { capacityKg: 20000, palletKg: 800, hintBelowPct: 80 });
  assert.deepEqual([a.trucks, a.pct, a.roomKg, a.pallets, a.hint], [1, 31, 13800, 8, true]);
  const b = truckLoad(17000, { capacityKg: 20000, palletKg: 800, hintBelowPct: 80 });
  assert.deepEqual([b.pct, b.hint], [85, false]);
  const c = truckLoad(26000, { capacityKg: 20000, palletKg: 0 });
  assert.deepEqual([c.trucks, c.pct, c.roomKg, c.pallets, c.hint], [2, 30, 14000, null, true]);
  const full = truckLoad(40000, { capacityKg: 20000 });
  assert.deepEqual([full.trucks, full.pct, full.roomKg, full.hint], [2, 100, 0, false], "exactly two full trucks");
  assert.equal(truckLoad(0, { capacityKg: 20000 }).hint, false, "nothing ordered: no hint");
  assert.equal(truckLoad(500, { capacityKg: 0 }).pct, null, "no capacity: no truck numbers");
});

test("fillTruck: steps to the product that runs out first, never too much, never over the truck", () => {
  // A: 1 L bottles, 0.9 kg, step 60, 10 a day, lasts 6 days after receiving; B: 4 L, 3.6 kg, step 20, 2 a day, lasts 40 days
  const lines = [
    { id: 1, order: 60, step: 60, kg: 0.9, daily: 10, afterPieces: 60 },
    { id: 2, order: 20, step: 20, kg: 3.6, daily: 2, afterPieces: 80 },
    { id: 3, order: 0, step: 5, kg: 18, daily: 0, afterPieces: 0 }, // does not sell: never filled
    { id: 4, order: 0, step: 1, kg: 0, daily: 5, afterPieces: 0 }, // no weight: never filled
  ];
  const r = fillTruck(lines, { capacityKg: 1000, coverDays: 45 });
  assert.ok(r.kg <= 1000 + 1e-9, `within the truck: ${r.kg}`);
  assert.ok(1000 - r.kg < 54, `full to the last step that fits: ${r.kg}`);
  assert.ok(r.added.get(1) > 0, "the fast seller gets steps");
  assert.equal(r.added.has(3), false);
  assert.equal(r.added.has(4), false);
  for (const l of lines) assert.equal((r.orders.get(l.id) - l.order) % l.step, 0, "whole steps only");
  // B lasts 40 days: one more step of 20 = 50 days; A gets steps first until it lasts longer than B
  assert.ok((r.orders.get(1) - 60 + 60) / 10 >= 40, "A was filled before B got anything");
});

test("fillTruck: a product is never pushed past 2 x the cover days; nothing fits -> nothing added", () => {
  const r = fillTruck([{ id: 1, order: 60, step: 60, kg: 0.9, daily: 1, afterPieces: 60 }], { capacityKg: 20000, coverDays: 45 });
  assert.equal(r.orders.get(1), 60, "one more step = 120 days > 90: too much");
  assert.equal(r.added.size, 0);
  const big = fillTruck([{ id: 1, order: 1, step: 1, kg: 190, daily: 1, afterPieces: 0 }], { capacityKg: 300, coverDays: 45 });
  assert.equal(big.added.size, 0, "a 190 kg drum does not fit the 110 kg left");
  const none = fillTruck([{ id: 1, order: 0, step: 60, kg: 0.9, daily: 2, afterPieces: 0 }], { capacityKg: 0, coverDays: 45 });
  assert.equal(none.added.size, 0, "no capacity: no fill");
});

test("truckLoad: the hint follows the rounded percent shown; fillTruck counts the weight of rows it may not fill", () => {
  assert.equal(truckLoad(15920, { capacityKg: 20000, hintBelowPct: 80 }).hint, false, "79.6 % shows as 80 %: no hint at 80");
  const r = fillTruck([{ id: 1, order: 0, step: 1, kg: 100, daily: 10, afterPieces: 0 }], { capacityKg: 1000, coverDays: 45, otherKg: 700 });
  assert.equal(r.orders.get(1), 3, "only 300 kg left beside the 700 kg of hidden rows");
});
