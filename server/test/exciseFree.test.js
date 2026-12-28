// No excise on antifreeze and coolants (owner, 2026-12-28): the cost model, the recalculation at start, and the excise typed on a purchase.
import test from "node:test";
import assert from "node:assert/strict";
import { isExciseFree, landingCost, COST_RATES_DEFAULT } from "../../client/public/js/costModel.js";
import { calculatedLandingAmd, decideLanding } from "../src/products/landingCalc.js";
import { allocatePurchaseCosts } from "../src/products/purchaseCostAllocation.js";
import { pieceLandingAmd } from "../../client/public/js/shared/purchaseFamily.js";

const RED5 = { name: "Antifreeze Coolant Red", family: "Antifreeze", brand: "Royal", size_l: 5, items_per_pack: 4, pack_netto_kg: 16.45, pack_cost_usd: 13.6 };

test("which products are excise free", () => {
  for (const p of [{ family: "Antifreeze", name: "X" }, { family: "antifreeze " }, { name: "Royal Coolant Blue" }, { name: "Castrol Radicool SF" }, { name: "Հակասառիչ կարմիր" }, { name: "CAR RADIATOR COOLANT CONCENTRATE", family: "Other" }]) assert.ok(isExciseFree(p), JSON.stringify(p));
  for (const p of [{ name: "75w90 GL5", family: "Transmission" }, { name: "Dot4", family: "Brake fluid" }, { name: "Castrol ON EV Coolant", family: "ON" }, { name: "ON EV Thermal coolant" }, { name: "e-Thermal Coolant", family: "EV fluids" }, { name: "EV-Coolant W5" }, {}, null]) assert.ok(!isExciseFree(p), JSON.stringify(p));
});

test("antifreeze costs exactly its excise and the VAT on it less; oil is unchanged", () => {
  const with_ = landingCost({ brand: "Royal", size: 5, items: 4, packKg: 16.45, packCostUsd: 13.6 }, { ...COST_RATES_DEFAULT, rate: 365 });
  const without = calculatedLandingAmd(RED5, 365);
  assert.ok(Math.abs(with_.amd - without - (16.45 / 4) * COST_RATES_DEFAULT.excise * (1 + COST_RATES_DEFAULT.vat / 100)) < 0.02);
  assert.equal(calculatedLandingAmd({ ...RED5, name: "10w40", family: "Engine Oil" }, 365), Math.round(with_.amd * 100) / 100);
  // the purchase suggestions' cost of a piece is the same
  assert.ok(Math.abs(pieceLandingAmd({ name: RED5.name, brand: "Royal", kg_per_piece: 16.45 / 4, liters_per_piece: 5 }, 3.4, { rate: 365 }) - without) < 0.01);
});

test("the Excel's old cost, which had the excise, does not win over the calculation because of it", () => {
  const settings = { enabled: true, rate: 365, rates: null };
  const workbook = landingCost({ brand: "Royal", size: 5, items: 4, packKg: 16.45, packCostUsd: 13.6 }, { ...COST_RATES_DEFAULT, rate: 377.5 }).amd;
  const d = decideLanding({ ...RED5, landing_workbook_amd: workbook, erp_product_id: "X" }, settings);
  const right = { amount: calculatedLandingAmd(RED5, 365), source: "calculated" };
  assert.deepEqual(d, right);
  // the Excel corrected to no excise as well: still the app's own calculation
  assert.deepEqual(decideLanding({ ...RED5, landing_workbook_amd: right.amount, erp_product_id: "X" }, settings), right);
  assert.equal(decideLanding({ ...RED5, landing_workbook_amd: 15000, erp_product_id: "X" }, settings).source, "workbook", "a real gap is still an outlier");
});

test("the excise typed on a purchase goes to the oils only, to the last dram; other costs to every line", () => {
  const lines = [{ id: 1, qty: 10, cost_usd: 5, weight_kg: 100 }, { id: 2, qty: 10, cost_usd: 3, weight_kg: 100, no_excise: true }, { id: 3, qty: 5, cost_usd: 5, weight_kg: 50 }];
  const costs = [{ id: "e", kind: "excise", amount: 100001, currency: "AMD", distribution: "weight" }, { id: "f", kind: "freight", amount: 1000, currency: "AMD", distribution: "weight" }];
  const r = allocatePurchaseCosts({ lines, usdRate: 365, costs });
  assert.deepEqual(r.lines.map((l) => l.shares.e ?? 0), [66667, 0, 33334]);
  assert.deepEqual(r.lines.map((l) => l.shares.f), [400, 400, 200]);
  // a purchase of antifreeze alone with an excise typed: the money is never lost
  const only = allocatePurchaseCosts({ lines: [lines[1]], usdRate: 365, costs: [costs[0]] });
  assert.equal(only.lines[0].shares.e, 100001);
});
