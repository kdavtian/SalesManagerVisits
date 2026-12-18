// The product-by-product purchase cards' rules (client/public/js/shared/purchaseFamily.js; owner 2026-12-10): sizes of one product are
// one family, its numbers are in pieces and litres, the days left are counted in litres, the landing cost is the catalogue's model at the
// price typed; and the closed months of the sales-by-month data (server/src/products/salesByMonth.js).
import test from "node:test";
import assert from "node:assert/strict";
import { groupFamilies, familyFigures, pieceLandingAmd, lineFigures, salesPer, nameWithoutSize } from "../../client/public/js/shared/purchaseFamily.js";
import { landingCost, COST_RATES_DEFAULT } from "../../client/public/js/costModel.js";
import { closedMonths } from "../src/products/salesByMonth.js";

const line = (o) => ({ group: "Castrol Ltd", brand: "Castrol", stock_now: 0, coming: 0, daily_raw: 0, order: 0, after_receiving: 0, stock_at_arrival: 0, sold_12m: 0, bought_12m: 0, months_qty: [0, 0, 0, 0, 0, 0], ...o });

test("sizes of one product are one family, smallest first; another product or supplier is another family", () => {
  const fams = groupFamilies([
    line({ product_id: 3, name: "Edge 5W-30 208L", unit: "208L", liters_per_piece: 208 }),
    line({ product_id: 1, name: "Edge 5W-30 1L", unit: "1L", liters_per_piece: 1 }),
    line({ product_id: 4, name: "Magnatec 10W-40 4L", unit: "4L", liters_per_piece: 4 }),
    line({ product_id: 2, name: "EDGE 5w-30 4 L", unit: "4 L", liters_per_piece: 4 }),
    line({ product_id: 5, name: "Edge 5W-30 1L", unit: "1L", liters_per_piece: 1, group: "Other supplier" }),
  ]);
  assert.deepEqual(fams.map((f) => [f.name, f.lines.map((l) => l.product_id)]), [["Edge 5W-30", [1, 2, 3]], ["Magnatec 10W-40", [4]], ["Edge 5W-30", [5]]]);
  assert.equal(nameWithoutSize("Oil filter W712", "pcs"), "Oil filter W712");
});

test("all suppliers together: the sizes of one product join whatever supplier each comes from", () => {
  const list = [
    line({ product_id: 1, name: "Edge 5W-30 1L", unit: "1L", liters_per_piece: 1, group: "North" }),
    line({ product_id: 2, name: "Edge 5W-30 208L", unit: "208L", liters_per_piece: 208, group: "South" }),
    line({ product_id: 3, name: "Magnatec 10W-40 4L", unit: "4L", liters_per_piece: 4, group: "South" }),
  ];
  assert.equal(groupFamilies(list).length, 3, "apart: one family per supplier");
  const fams = groupFamilies(list, { across: true });
  assert.deepEqual(fams.map((f) => [f.name, f.lines.map((l) => l.product_id)]), [["Edge 5W-30", [1, 2]], ["Magnatec 10W-40", [3]]]);
});

test("family numbers: pieces and litres, days left in litres, months added, order money and landing cost", () => {
  const landing = { rate: 400, rates: {} };
  const small = line({ product_id: 1, name: "Edge 5W-30 1L", unit: "1L", liters_per_piece: 1, kg_per_piece: 0.9, stock_now: 100, daily_raw: 2, order: 60, after_receiving: 120, cost_usd: 5, sold_12m: 700, bought_12m: 720, months_qty: [50, 60, 70, 60, 50, 70] });
  const drum = line({ product_id: 2, name: "Edge 5W-30 208L", unit: "208L", liters_per_piece: 208, kg_per_piece: 180, stock_now: 1, daily_raw: 0.05, order: 0, stock_at_arrival: 0, cost_usd: 900, sold_12m: 18, bought_12m: 20, months_qty: [1, 2, 1, 2, 1, 2] });
  const f = familyFigures({ lines: [small, drum] }, landing);
  assert.equal(f.stockPcs, 101);
  assert.equal(f.stockLiters, 308);
  assert.equal(f.soldLiters, 700 + 18 * 208);
  assert.equal(f.boughtPcs, 740);
  // 308 L on the shelf, 2 + 0.05 x 208 = 12.4 L sold a day
  assert.ok(Math.abs(f.daysNow - 308 / 12.4) < 1e-9);
  // after receiving: the ordered size has 120, the drum (not ordered) what is left of it on the arrival day
  assert.equal(f.afterLiters, 120);
  assert.deepEqual(f.months[0], { pcs: 51, liters: 50 + 208 });
  assert.equal(f.usd, 300);
  const piece = landingCost({ brand: "Castrol", size: 1, items: 1, packKg: 0.9, packCostUsd: 5 }, { ...COST_RATES_DEFAULT, rate: 400 }).amd;
  assert.ok(Math.abs(f.landingAmd - piece * 60) < 1e-6);
  assert.ok(piece > 5 * 400, "landing is more than the supplier price: customs, freight and taxes are in it");
  assert.equal(f.unpriced, 0);
  assert.equal(lineFigures(drum, landing).landingAmd, pieceLandingAmd(drum, 900, landing) * 0);
});

test("no price: no landing cost, counted; no weight and no litres (a filter): an estimate, not 'none'; the owner's rates change the result", () => {
  // owner, 2026-12-18 (plan step B2): items without litres need no litres field -- before, a filter with a price had NO landing cost
  const filter = line({ product_id: 9, name: "Oil filter", unit: "pcs", brand: "Mann", order: 10, cost_usd: 3 });
  const filterLanding = pieceLandingAmd(filter, 3, { rate: 400, rates: {} });
  assert.equal(filterLanding, landingCost({ brand: "Mann", size: 0, items: 1, packKg: 0, packCostUsd: 3 }, { ...COST_RATES_DEFAULT, rate: 400 }).amd);
  assert.ok(filterLanding > 3 * 400, "the price with customs, ecology and import VAT; no freight or excise without a weight");
  assert.equal(lineFigures(filter, { rate: 400, rates: {} }).landingEstimated, true);
  assert.equal(pieceLandingAmd(filter, null, { rate: 400, rates: {} }), null);
  const oil = line({ product_id: 1, name: "GTX 4L", unit: "4L", liters_per_piece: 4, kg_per_piece: 3.5, order: 4 });
  assert.equal(pieceLandingAmd(oil, null, { rate: 400, rates: {} }), null);
  const f = familyFigures({ lines: [oil] }, { rate: 400, rates: {} });
  assert.equal(f.unpriced, 1);
  assert.equal(f.noLanding, 1);
  const base = pieceLandingAmd(oil, 12, { rate: 400, rates: {} });
  const dearer = pieceLandingAmd(oil, 12, { rate: 400, rates: { customs: COST_RATES_DEFAULT.customs + 10 } });
  assert.ok(dearer > base);
  assert.equal(salesPer(2, "day"), 2);
  assert.equal(salesPer(2, "year"), 730);
  assert.ok(Math.abs(salesPer(2, "month") - 60.83) < 0.01);
});

test("closed months: the six whole months before today's month, across a year's end", () => {
  assert.deepEqual(closedMonths("2026-12-10"), ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
  assert.deepEqual(closedMonths("2027-02-01"), ["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]);
});
