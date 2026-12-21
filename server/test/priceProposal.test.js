// The rules of a price proposal shared by the phone and the server (client/public/js/shared/priceProposal.js; plan step B6): Bronze /
// Silver / Gold from today's ratios, rounded to whole AMD; the input check; the comparison and "below net cost"; the phone's net cost is
// the server's (orders/discountPolicy.js netCostAtPrice). Supersede and the decisions are tested on Postgres (integration/priceProposals).
import test from "node:test";
import assert from "node:assert/strict";
import { analyseProposal, changedPrices, cleanProposalPrices, pricesSeenOf, proposalNetCost, samePriceShown, tierDefaults, withPricesSeen } from "../../client/public/js/shared/priceProposal.js";
import { guardPriceEdit } from "../src/products/productPriceWriter.js";
import { kindShownToApp } from "../src/system/requests/rules.js";
import { hasNetCost, netCostAtPrice } from "../src/orders/discountPolicy.js";
import { defaultCostModel } from "../../client/public/js/costModel.js";

const product = { unit_price_amd: 10000, bronze_price_amd: 9800, silver_price_amd: 9500, gold_price_amd: 9000, retail_price_amd: 12000 };

test("tier defaults keep today's ratio to the base price, rounded to whole AMD", () => {
  assert.deepEqual(tierDefaults(product, 11000), { bronze_price_amd: 10780, silver_price_amd: 10450, gold_price_amd: 9900 });
  // 9,500 / 10,000 x 10,333 = 9,816.35 -> 9,816; 9,800 / 10,000 x 10,333 = 10,126.34 -> 10,126; 9,000 x 1.0333 = 9,299.7 -> 9,300
  assert.deepEqual(tierDefaults(product, 10333), { bronze_price_amd: 10126, silver_price_amd: 9816, gold_price_amd: 9300 });
  // workbook decimals in today's prices: the ratio uses them, the result is whole
  assert.deepEqual(tierDefaults({ unit_price_amd: 6363.6364, silver_price_amd: 6045.4545 }, 7000), { bronze_price_amd: null, silver_price_amd: 6650, gold_price_amd: null });
  // a tier the product has no price for stays empty; no base price today = nothing to scale
  assert.deepEqual(tierDefaults({ ...product, gold_price_amd: null }, 11000).gold_price_amd, null);
  assert.deepEqual(tierDefaults({ ...product, unit_price_amd: 0 }, 11000), { bronze_price_amd: null, silver_price_amd: null, gold_price_amd: null });
  assert.deepEqual(tierDefaults(product, ""), { bronze_price_amd: null, silver_price_amd: null, gold_price_amd: null });
});

test("the input: base required, whole AMD above 0 within the price limit, the others may be empty; number texts accepted", () => {
  assert.deepEqual(cleanProposalPrices({ unit_price_amd: "12 500", silver_price_amd: "11999,6", gold_price_amd: "" }), {
    prices: { unit_price_amd: 12500, bronze_price_amd: null, silver_price_amd: 12000, gold_price_amd: null, retail_price_amd: null },
    errors: {},
  });
  assert.deepEqual(cleanProposalPrices({}).errors, { unit_price_amd: "required" });
  assert.deepEqual(cleanProposalPrices({ unit_price_amd: 0 }).errors, { unit_price_amd: "range" });
  assert.deepEqual(cleanProposalPrices({ unit_price_amd: 0.4 }).errors, { unit_price_amd: "range" }, "rounds to 0");
  assert.deepEqual(cleanProposalPrices({ unit_price_amd: 100000001 }).errors, { unit_price_amd: "range" });
  assert.deepEqual(cleanProposalPrices({ unit_price_amd: 5, retail_price_amd: "4L" }).errors, { retail_price_amd: "number" });
  assert.deepEqual(cleanProposalPrices({ unit_price_amd: 5, gold_price_amd: -1 }).errors, { gold_price_amd: "range" });
  assert.deepEqual(cleanProposalPrices({ unit_price_amd: true }).errors, { unit_price_amd: "number" });
});

test("only what changes is sent and approved; the base price always", () => {
  assert.deepEqual(changedPrices(product, { unit_price_amd: 10000, bronze_price_amd: 9800, silver_price_amd: 9600, gold_price_amd: null, retail_price_amd: null }), { unit_price_amd: 10000, silver_price_amd: 9600 });
  // a workbook price shown rounded is the same price
  assert.deepEqual(changedPrices({ unit_price_amd: 6363.6364 }, { unit_price_amd: 6364 }), { unit_price_amd: 6364 });
  assert.deepEqual(changedPrices({ unit_price_amd: 5000, gold_price_amd: null }, { unit_price_amd: 5000, gold_price_amd: 4000 }), { unit_price_amd: 5000, gold_price_amd: 4000 });
});

test("the comparison: old -> new, margins on landing and net cost, below net cost only where it is", () => {
  const net = (price) => price * 0.5 + 4000; // made-up: net cost grows with the price (commission, taxes)
  const a = analyseProposal({ ...product, landing_cost_amd: 5000 }, { unit_price_amd: 11000, bronze_price_amd: 7800, silver_price_amd: null, retail_price_amd: 13000 }, net);
  assert.deepEqual(a.rows.map((r) => [r.field, r.old, r.new, r.changed]), [
    ["unit_price_amd", 10000, 11000, true], ["bronze_price_amd", 9800, 7800, true], ["silver_price_amd", 9500, 9500, false], ["gold_price_amd", 9000, 9000, false], ["retail_price_amd", 12000, 13000, true],
  ]);
  const unit = a.rows[0];
  assert.equal(unit.net_cost, 9500);
  assert.ok(Math.abs(unit.landing_margin - 6000 / 11000) < 1e-9);
  assert.ok(Math.abs(unit.landing_markup - 6000 / 5000) < 1e-9);
  assert.ok(Math.abs(unit.net_margin - 1500 / 11000) < 1e-9);
  assert.ok(Math.abs(unit.net_markup - 1500 / 9500) < 1e-9);
  assert.equal(unit.below_net_cost, false);
  // 7,800 against 7,900: below; the approver must confirm it
  assert.deepEqual([a.rows[1].net_cost, a.rows[1].below_net_cost], [7900, true]);
  assert.equal(a.any_below_net_cost, true);
  assert.equal(a.no_cost_data, false);
  // an UNCHANGED price below its net cost is shown red but needs no confirmation
  const b = analyseProposal({ unit_price_amd: 10000, gold_price_amd: 7000 }, { unit_price_amd: 12000 }, net);
  assert.deepEqual([b.rows.find((r) => r.field === "gold_price_amd").below_net_cost, b.any_below_net_cost], [true, false]);
  // exactly at the net cost is not below (whole AMD compared)
  assert.equal(analyseProposal({ unit_price_amd: 1 }, { unit_price_amd: 8000 }, () => 7999.6).rows[0].below_net_cost, false);
  // no cost data: never "below", said so
  const c = analyseProposal({ unit_price_amd: 100 }, { unit_price_amd: 50 }, () => null);
  assert.deepEqual([c.any_below_net_cost, c.no_cost_data, c.rows[0].net_margin, c.rows[0].landing_margin], [false, true, null, null]);
  // a tier with no price today and none proposed is not listed; retail appears only when it exists or is typed
  assert.deepEqual(analyseProposal({ unit_price_amd: 100 }, { unit_price_amd: 120 }, () => null).rows.map((r) => r.field), ["unit_price_amd"]);
});

test("the phone's net cost is the server's (discountPolicy netCostAtPrice), for every cost basis (C5: model or none)", () => {
  const rates = defaultCostModel();
  const cases = [
    { landing_cost_amd: 4000, net_cost_amd: null, size_l: 4, unit: "4L" }, // model, litres
    { landing_cost_amd: 4000, net_cost_amd: 5500, size_l: null, unit: "1 pcs" }, // model (Excel's number plays no part), no litres
  ];
  for (const p of cases) {
    for (const price of [3000, 4500, 9999, 123456]) {
      const phone = proposalNetCost(p, price, rates);
      assert.ok(Math.abs(phone - netCostAtPrice(p, price, null, rates)) < 1e-9, `${JSON.stringify(p)} at ${price}`);
    }
  }
  // none: unknown on the phone (the server's 0 means "unknown" there: hasNetCost is false)
  assert.equal(proposalNetCost({ landing_cost_amd: null }, 5000, rates), null);
  // Excel's net cost alone is unknown too since C5 (owner 2026-12-21), on both sides, whatever an older row still carries
  const excelOnly = { landing_cost_amd: null, net_cost_amd: 5500, excel_net_cost_amd: 5500, unit: "4L" };
  assert.equal(proposalNetCost(excelOnly, 5000, rates), null);
  assert.equal(hasNetCost(excelOnly), false);
  assert.equal(netCostAtPrice(excelOnly, 5000, null, rates), 0);
});

test("a product edit with prices: stale forms refused, an older app's derived price dropped only where the app set the prices", () => {
  const appSet = { ...product, unit_price_amd: "11000.0000", bronze_price_amd: "10780.0000", prices_from_excel: false };
  const seen = pricesSeenOf(appSet);
  assert.deepEqual(seen, { unit: 11000, bronze: 10780, silver: 9500, gold: 9000, retail: 12000 });
  assert.deepEqual(guardPriceEdit(appSet, { name: "x" }), { drop: [] }, "no price: nothing to check");
  assert.deepEqual(guardPriceEdit(appSet, { silver_price_amd: 9600, prices_seen: seen }), { drop: [] });
  assert.deepEqual(guardPriceEdit(appSet, { silver_price_amd: 9600, prices_seen: { ...seen, gold: 9001 } }), { conflict: true });
  assert.deepEqual(guardPriceEdit(appSet, { silver_price_amd: 9600, prices_seen: { ...seen, unit: 11000.004 } }), { drop: [] }, "0.005 tolerance");
  // the 1.679.0 admin sheet (Bronze = the standard field) and full card (base = the Bronze field)
  assert.deepEqual(guardPriceEdit(appSet, { unit_price_amd: 11000, bronze_price_amd: 11000 }), { drop: ["bronze_price_amd"] });
  assert.deepEqual(guardPriceEdit(appSet, { unit_price_amd: 11500, bronze_price_amd: 11500 }), { drop: ["bronze_price_amd"] });
  assert.deepEqual(guardPriceEdit(appSet, { unit_price_amd: 10780, bronze_price_amd: 10780 }), { drop: ["unit_price_amd"] });
  assert.deepEqual(guardPriceEdit(appSet, { unit_price_amd: 10780 }), { drop: ["unit_price_amd"] });
  // a product following Excel, or one whose base and Bronze are the same: as before
  assert.deepEqual(guardPriceEdit({ ...appSet, prices_from_excel: true }, { unit_price_amd: 11000, bronze_price_amd: 11000 }), { drop: [] });
  assert.deepEqual(guardPriceEdit({ ...appSet, bronze_price_amd: 11000 }, { unit_price_amd: 11500, bronze_price_amd: 11500 }), { drop: [] });
  // the phone's side: what is shown is whole AMD; prices_seen goes with any price
  assert.equal(samePriceShown(6364, "6363.6364"), true);
  assert.equal(samePriceShown(null, null), true);
  assert.equal(samePriceShown(null, 5), false);
  assert.deepEqual(withPricesSeen(appSet, { name: "x" }), { name: "x" });
  assert.deepEqual(withPricesSeen(appSet, { gold_price_amd: 1 }).prices_seen, seen);
});

test("price proposals are kept from apps older than 1.680.0 (they cannot show them); no or an unreadable version: shown", () => {
  assert.equal(kindShownToApp("price_proposal", "1.679.0"), false);
  assert.equal(kindShownToApp("price_proposal", "1.680.0"), true);
  assert.equal(kindShownToApp("price_proposal", "1.700.2"), true);
  assert.equal(kindShownToApp("price_proposal", undefined), true);
  assert.equal(kindShownToApp("price_proposal", "dev"), true);
  assert.equal(kindShownToApp("discount", "1.500.0"), true);
});
