// The company's days-of-stock model (src/products/demandModel.js): weighted weekly demand, outlier damping, Croston for lumpy sales,
// safety stock and reorder point, free stock after open orders.
import test from "node:test";
import assert from "node:assert/strict";
import { computeDemandForecast, winsorize, bucketWeeks, MODEL } from "../src/products/demandModel.js";

const today = "2026-11-03";
const steady = (n) => Array(MODEL.weeks).fill(n); // n pieces every week
const base = { today, lastSaleDate: "2026-11-01", createdAt: "2025-01-01" };

test("steady sales: 14 a week = 2 a day; days left = free stock / daily demand", () => {
  const f = computeDemandForecast({ ...base, weeklyQty: steady(14), stockQty: 200 });
  assert.equal(f.method, "ewma");
  assert.ok(Math.abs(f.dailyDemand - 2) < 1e-9);
  assert.ok(Math.abs(f.daysOfStock - 100) < 1e-6);
  assert.equal(f.safetyStock, 0, "no variability, no safety stock");
  assert.equal(f.reorderPoint, 90); // 2/day x 45 days
  assert.equal(f.status, "ok");
  assert.equal(f.variability, "X");
});

test("reserved stock is not free to sell", () => {
  const f = computeDemandForecast({ ...base, weeklyQty: steady(14), stockQty: 200, reservedQty: 150 });
  assert.equal(f.freeStock, 50);
  assert.ok(Math.abs(f.daysOfStock - 25) < 1e-6);
  assert.equal(f.status, "critical", "50 free is under the reorder point of 90");
});

test("recent weeks count more: a product that doubled lately is forecast above its flat average", () => {
  const rising = [...Array(6).fill(28), ...Array(20).fill(14)]; // newest 6 weeks double
  const f = computeDemandForecast({ ...base, weeklyQty: rising, stockQty: 500 });
  const flatAvg = (6 * 28 + 20 * 14) / 26 / 7;
  assert.ok(f.dailyDemand > flatAvg, `${f.dailyDemand} > ${flatAvg}`);
  assert.equal(f.trend, "up");
});

test("one huge one-off week is damped, a lasting change is not", () => {
  const spike = steady(10);
  spike[3] = 400;
  const damped = winsorize(spike);
  assert.ok(Math.max(...damped) < 40, `the 400 spike is capped, got ${Math.max(...damped)}`);
  const f = computeDemandForecast({ ...base, weeklyQty: spike, stockQty: 1000 });
  assert.ok(f.dailyDemand < 10 / 7 + 0.6, "the spike does not make it a bestseller");
  const shift = [...Array(13).fill(40), ...Array(13).fill(10)]; // half the series at a new level
  const g = computeDemandForecast({ ...base, weeklyQty: shift, stockQty: 1000 });
  assert.ok(g.dailyDemand > 10 / 7 + 0.5, "a real level change moves it");
});

test("lumpy sales use Croston (a sale every ~5 weeks), not an average that swings", () => {
  const lumpy = Array(MODEL.weeks).fill(0);
  [1, 6, 11, 16, 21].forEach((w) => (lumpy[w] = 20));
  const f = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 100 });
  assert.equal(f.method, "croston");
  assert.equal(f.variability, "Z");
  const weekly = f.dailyDemand * 7;
  assert.ok(weekly > 2.5 && weekly < 5, `about 20 per 5 weeks, got ${weekly}`);
});

test("variable sales get a safety stock; the reorder point is demand x lead time + safety stock", () => {
  const wavy = Array.from({ length: MODEL.weeks }, (_, i) => (i % 2 ? 4 : 24));
  const f = computeDemandForecast({ ...base, weeklyQty: wavy, stockQty: 400 });
  assert.ok(f.safetyStock > 0);
  assert.equal(f.reorderPoint, Math.ceil(f.dailyDemand * MODEL.leadTimeDays + f.safetyStock - 1e-9));
});

test("statuses: unknown, out, new, dead, slow", () => {
  assert.equal(computeDemandForecast({ ...base, weeklyQty: [], stockQty: null }).status, "unknown");
  assert.equal(computeDemandForecast({ ...base, weeklyQty: steady(5), stockQty: 0 }).status, "out");
  assert.equal(computeDemandForecast({ today, lastSaleDate: null, createdAt: "2026-10-20", weeklyQty: [], stockQty: 10 }).status, "new");
  assert.equal(computeDemandForecast({ today, lastSaleDate: null, createdAt: "2025-01-01", weeklyQty: [], stockQty: 10 }).status, "dead");
  assert.equal(computeDemandForecast({ today, lastSaleDate: "2026-01-01", createdAt: "2025-01-01", weeklyQty: [], stockQty: 10 }).status, "dead");
  // sold within 180 days but nothing in the 26 weeks window with data: slow
  assert.equal(computeDemandForecast({ today, lastSaleDate: "2026-06-01", createdAt: "2025-01-01", weeklyQty: [], stockQty: 10 }).status, "slow");
});

test("bucketWeeks groups rows per product and ignores weeks outside the window", () => {
  const m = bucketWeeks([{ product_id: "A", wk: 0, qty: 3 }, { product_id: "A", wk: 0, qty: 2 }, { product_id: "A", wk: 25, qty: 1 }, { product_id: "A", wk: 26, qty: 9 }, { product_id: "B", wk: 1, qty: 4 }]);
  assert.equal(m.get("A")[0], 5);
  assert.equal(m.get("A")[25], 1);
  assert.equal(m.get("A").length, MODEL.weeks);
  assert.equal(m.get("B")[1], 4);
});

test("one lump order is a one-off, not daily demand; a product that only just started selling is not averaged with empty weeks", () => {
  const lump = Array(MODEL.weeks).fill(0);
  lump[0] = 60; // one 60-piece order this week
  const f = computeDemandForecast({ ...base, weeklyQty: lump, stockQty: 100 });
  assert.ok(f.dailyDemand * 7 < 10, `60 pieces once is far less than 60 a week, got ${f.dailyDemand * 7} a week`);
  const fresh = Array(MODEL.weeks).fill(0);
  for (let w = 0; w < 13; w++) fresh[w] = 15; // sells 15 a week for 13 weeks, nothing before
  const g = computeDemandForecast({ ...base, weeklyQty: fresh, stockQty: 100 });
  assert.ok(Math.abs(g.dailyDemand - 15 / 7) < 0.05, `about 2.14 a day, got ${g.dailyDemand}`);
});

// Owner, 2026-11-03: lead time and service level are admin settings (products/demandSettings.js).
test("the lead time moves the reorder point; the service level moves the safety stock", () => {
  const lumpy = [30, 0, 10, 40, 5, 20, 35, 0, 15, 25, 5, 30, 10, 0, 20, 40, 10, 5, 25, 15, 30, 0, 10, 20, 35, 5];
  const a = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 500 });
  const longer = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 500, leadTimeDays: 90 });
  assert.ok(longer.reorderPoint > a.reorderPoint, "a longer lead time needs a higher reorder point");
  const surer = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 500, serviceZ: 2.33 });
  assert.ok(surer.safetyStock > a.safetyStock, "a higher service level needs more safety stock");
  const same = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 500, leadTimeDays: 45, serviceZ: 1.65 });
  assert.deepEqual(same, a, "the defaults are the model's own 45 days and z = 1.65");
});

// Review 2026-11-23: an out-of-stock product keeps its demand (To order sizes the purchase from it), dead / never sold stays without one.
test("out of stock still carries its demand; a dead or never-sold one does not", () => {
  const f = computeDemandForecast({ ...base, weeklyQty: steady(14), stockQty: 0 });
  assert.equal(f.status, "out");
  assert.ok(Math.abs(f.dailyDemand - 2) < 1e-9, "2 a day from the history");
  assert.equal(f.daysOfStock, 0);
  assert.equal(f.freeStock, 0);
  assert.equal(computeDemandForecast({ today, lastSaleDate: "2026-01-01", createdAt: "2025-01-01", weeklyQty: [], stockQty: 0 }).dailyDemand, 0);
  assert.equal(computeDemandForecast({ today, lastSaleDate: null, createdAt: "2025-01-01", weeklyQty: [], stockQty: 0 }).dailyDemand, null);
});

// ---- Out-of-stock weeks are not weeks of no demand (owner, 2026-12-10; demandModel.js rule 8)
const { stockoutMask, bucketStockoutWeeks } = await import("../src/products/demandModel.js");

test("stock-outs: sold 10 a week, out for 6 weeks, back now: demand stays about 10 a week (was about 6)", () => {
  const weekly = steady(10);
  for (let w = 1; w <= 6; w++) weekly[w] = 0; // newest week sells again, the 6 before it were empty shelves
  const known = Array(MODEL.weeks).fill(null);
  for (let w = 1; w <= 6; w++) known[w] = true;
  const before = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 100 });
  const after = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 100, stockoutWeeks: known });
  assert.ok(before.dailyDemand * 7 < 7.5, `without the history the empty weeks read as no demand: ${before.dailyDemand * 7}`);
  assert.ok(Math.abs(after.dailyDemand * 7 - 10) < 1e-9, `with it: ${after.dailyDemand * 7}`);
  assert.equal(after.stockoutWeeks, 6);
  assert.equal(after.stockoutGuessed, 0);
  assert.equal(after.trend, "flat", "the trend does not read the empty weeks as falling sales");
  assert.equal(before.stockoutWeeks, 0);
});

test("stock-outs: out now with no sale since (no history): the trailing weeks are estimated as out of stock, at most 8", () => {
  const weekly = steady(10);
  for (let w = 0; w < 5; w++) weekly[w] = 0;
  const f = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 0 });
  assert.equal(f.status, "out");
  assert.ok(Math.abs(f.dailyDemand * 7 - 10) < 1e-9, `${f.dailyDemand * 7}`);
  assert.equal(f.stockoutWeeks, 5);
  assert.equal(f.stockoutGuessed, 5);
  // the same history with stock on the shelf is NOT guessed: the zero weeks are real
  const inStock = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 50 });
  assert.equal(inStock.stockoutWeeks, 0);
  assert.ok(inStock.dailyDemand * 7 < 7);
  // stock that is only "on the way": the caller says the shelf is empty now
  const coming = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 60, outNow: true });
  assert.equal(coming.stockoutWeeks, 5);
  // 12 trailing weeks without a sale: only the newest 8 are taken, the 4 before them stay weeks of no demand
  const long = steady(10);
  for (let w = 0; w < 12; w++) long[w] = 0;
  const g = computeDemandForecast({ ...base, weeklyQty: long, stockQty: 0 });
  assert.equal(g.stockoutWeeks, 8);
  assert.ok(g.dailyDemand * 7 < 10 && g.dailyDemand * 7 > 0);
});

test("stock-outs: a week the history knows was in stock is never guessed, and ends the run", () => {
  const weekly = steady(10);
  for (let w = 0; w < 5; w++) weekly[w] = 0;
  const known = Array(MODEL.weeks).fill(null);
  known[2] = false; // recorded: stock was on the shelf that week, and nothing sold
  const { mask, guessed } = stockoutMask(weekly, known, true);
  assert.deepEqual(mask.slice(0, 6), [false, false, false, false, false, false], "weeks 3-4 did not sell either: not 2 selling weeks before the run");
  assert.equal(guessed, 0);
});

test("stock-outs: a dead product still reads dead, a slow one slow, a new one new", () => {
  const known = Array(MODEL.weeks).fill(true);
  assert.equal(computeDemandForecast({ ...base, weeklyQty: [], stockQty: 30, lastSaleDate: "2026-01-01", stockoutWeeks: known }).status, "dead");
  assert.equal(computeDemandForecast({ ...base, weeklyQty: [], stockQty: 30, lastSaleDate: null, stockoutWeeks: known }).status, "dead");
  assert.equal(computeDemandForecast({ ...base, weeklyQty: [], stockQty: 30, lastSaleDate: "2026-06-01", stockoutWeeks: known }).status, "slow");
  assert.equal(computeDemandForecast({ ...base, weeklyQty: [], stockQty: 30, lastSaleDate: null, createdAt: "2026-10-20" }).status, "new");
  // out of stock with one old sale: not 2 selling weeks before the run, so nothing is guessed and one sale is not a steady demand
  const one = Array(MODEL.weeks).fill(0);
  one[9] = 12;
  const f = computeDemandForecast({ ...base, weeklyQty: one, stockQty: 0, lastSaleDate: "2026-09-01" });
  assert.equal(f.stockoutWeeks, 0);
  assert.equal(f.method, "croston");
});

test("stock-outs: an intermittent product in stock is unaffected, with or without an (in stock) history", () => {
  const lumpy = Array(MODEL.weeks).fill(0);
  for (let w = 2; w < MODEL.weeks; w += 4) lumpy[w] = 12;
  const plain = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 80 });
  const withHistory = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 80, stockoutWeeks: Array(MODEL.weeks).fill(false) });
  assert.equal(plain.method, "croston");
  assert.deepEqual(withHistory, plain);
  // and out of stock now: its 2 newest empty weeks are its normal gap (it sold in 1 of the 4 weeks before), not guessed
  const out = computeDemandForecast({ ...base, weeklyQty: lumpy, stockQty: 0 });
  assert.equal(out.stockoutWeeks, 0);
  assert.ok(Math.abs(out.dailyDemand - plain.dailyDemand) < 1e-12);
});

test("stock-outs: never too little data -- fewer than 4 usable weeks, or none with a sale, leaves nothing out", () => {
  const weekly = steady(10);
  const known = Array(MODEL.weeks).fill(true);
  known[0] = known[1] = known[2] = false; // only 3 weeks in stock
  const f = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 100, stockoutWeeks: known });
  assert.equal(f.stockoutWeeks, 0);
  assert.ok(Math.abs(f.dailyDemand * 7 - 10) < 1e-9);
  // a week that sold little because it was out of stock on most days is left out too (its sales are cut-off demand)
  const cut = steady(10);
  cut[1] = 2;
  const k2 = Array(MODEL.weeks).fill(false);
  k2[1] = true;
  const g = computeDemandForecast({ ...base, weeklyQty: cut, stockQty: 100, stockoutWeeks: k2 });
  assert.equal(g.stockoutWeeks, 1);
  assert.ok(Math.abs(g.dailyDemand * 7 - 10) < 1e-9);
});

test("stock-outs: the recorded history says out of stock from 4 empty days of a week; under 4 recorded days it does not know", () => {
  const m = bucketStockoutWeeks([
    { product_id: "P", wk: 0, days: 7, out_days: 4 },
    { product_id: "P", wk: 1, days: 7, out_days: 3 },
    { product_id: "P", wk: 2, days: 3, out_days: 3 },
    { product_id: "P", wk: 3, days: 5, out_days: 5 },
    { product_id: "P", wk: 26, days: 7, out_days: 7 },
  ]).get("P");
  assert.deepEqual(m.slice(0, 5), [true, false, null, true, null]);
});

test("stock-outs: a best seller that empties the shelf in its strong weeks is never forecast LOWER (review 2026-12-10)", () => {
  const weekly = Array.from({ length: MODEL.weeks }, (_, i) => (i % 2 ? 30 : 5));
  const known = weekly.map((x) => x === 30); // out of stock (sold out) exactly in the strong weeks
  const plain = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 100 });
  const f = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 100, stockoutWeeks: known });
  assert.equal(f.stockoutWeeks, 0, "the strong weeks stay: customers wanted at least that much");
  assert.ok(Math.abs(f.dailyDemand - plain.dailyDemand) < 1e-12);
});

test("stock-outs: the trend uses the weeks that remain; under 4 weeks to compare with it stays flat", () => {
  const weekly = steady(10);
  const known = Array(MODEL.weeks).fill(false);
  for (let w = 1; w <= 20; w++) { weekly[w] = 0; known[w] = true; } // 6 usable weeks, all 10
  const f = computeDemandForecast({ ...base, weeklyQty: weekly, stockQty: 100, stockoutWeeks: known });
  assert.equal(f.stockoutWeeks, 20);
  assert.equal(f.trend, "flat", "2 earlier weeks are not a trend (it read 'up': the 8-week average was divided by 8)");
  // 9 usable weeks: 4 recent at 10 against 5 earlier at 20 = falling
  const fall = steady(20);
  const k2 = Array(MODEL.weeks).fill(false);
  for (let w = 0; w < 4; w++) fall[w] = 10;
  for (let w = 9; w < MODEL.weeks; w++) { fall[w] = 0; k2[w] = true; }
  assert.equal(computeDemandForecast({ ...base, weeklyQty: fall, stockQty: 100, stockoutWeeks: k2 }).trend, "down");
});
