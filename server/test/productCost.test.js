// The product page's Cost card, pure parts (plan step B3; server/src/products/productCost.js, productCostLog.js): the breakdown is the
// SAME landing maths as the stored figure (its parts add up to it), the source and the reasons, the "stale" rule, the net cost parts, and
// the history's change detection. Made-up numbers.
import test from "node:test";
import assert from "node:assert/strict";
import { costBreakdownOf, landingParts, COST_SOURCES, LANDING_PARTS } from "../src/products/productCost.js";
import { costInputChanges, COST_INPUT_FIELDS } from "../src/products/productCostLog.js";
import { decideLanding, exactPack, estimatePack } from "../src/products/landingCalc.js";
import { displayNetCost, shownNetCost } from "../src/orders/discountPolicy.js";
import { defaultCostModel } from "../../client/public/js/costModel.js";

const RATE = 366;
const settings = (enabled = true) => ({ enabled, rate: RATE, rates: {} });
const model = defaultCostModel();
const sumParts = (b) => b.parts.reduce((s, p) => s + p.amd, 0);
// a row as applyLandingCosts leaves it: the stored figure is what decideLanding gives
const stored = (row, s = settings()) => {
  const d = decideLanding(row, s);
  return { ...row, landing_cost_amd: d.amount, landing_source: d.source };
};
const OIL = { id: 1, brand: "Castrol", unit: "4L", pack_cost_usd: 40, items_per_pack: 4, pack_netto_kg: 14, size_l: 4, erp_product_id: null, silver_price_amd: 12000, net_cost_amd: null };

test("calculated: the parts are landingCost's of the exact pack and add up to the stored figure", () => {
  const row = stored(OIL);
  const card = costBreakdownOf(row, settings(), model);
  assert.equal(card.source, "calculated");
  assert.equal(card.landing_amd, Math.round(row.landing_cost_amd * 100) / 100);
  assert.deepEqual(card.breakdown.parts.map((p) => p.part), LANDING_PARTS);
  // whole AMD on screen: the parts add up to the landing cost shown above them, exactly
  assert.equal(card.landing_whole_amd, Math.round(row.landing_cost_amd));
  assert.equal(sumParts(card.breakdown), card.landing_whole_amd);
  assert.equal(card.breakdown.amd, card.landing_whole_amd);
  assert.ok(card.breakdown.parts.every((p) => Number.isInteger(p.amd) && Math.abs(p.amd - p.amd_exact) < 1));
  assert.deepEqual(card.breakdown, landingParts(exactPack(row), RATE, {}, { total: card.landing_whole_amd }));
  assert.equal(card.stale, false);
  assert.deepEqual(card.estimated_reasons, []);
  assert.equal(card.usd_rate, RATE);
});

test("estimated: the estimate's pack, with the reasons; without litres no freight, excise or clearance", () => {
  const noKg = stored({ ...OIL, pack_netto_kg: null, items_per_pack: null });
  const card = costBreakdownOf(noKg, settings(), model);
  assert.equal(card.source, "estimated");
  assert.deepEqual(card.estimated_reasons, ["no_items_per_pack", "weight_from_litres"]);
  assert.deepEqual(card.breakdown, landingParts(estimatePack(noKg), RATE, {}, { total: card.landing_whole_amd }));
  assert.equal(sumParts(card.breakdown), card.landing_whole_amd);
  const cap = stored({ ...OIL, size_l: null, unit: "pcs", pack_netto_kg: null, items_per_pack: null });
  const capCard = costBreakdownOf(cap, settings(), model);
  assert.deepEqual(capCard.estimated_reasons, ["no_items_per_pack", "no_weight_no_freight"]);
  for (const part of ["tLegal", "tReal", "excise", "handling"]) assert.equal(capCard.breakdown.parts.find((p) => p.part === part).amd, 0, part);
  assert.ok(capCard.notes.includes("no_litres_no_clearance"));
});

test("Excel's figure: shown as it is, the app's calculation beside it for comparison only, with why", () => {
  const noLitres = stored({ ...OIL, erp_product_id: "X1", size_l: null, landing_workbook_amd: 5000 });
  const card = costBreakdownOf(noLitres, settings(), model);
  assert.equal(card.source, "excel");
  assert.equal(card.landing_amd, 5000);
  assert.equal(card.breakdown, null);
  assert.equal(card.comparison.reason, "no_litres");
  assert.deepEqual({ ...card.comparison, reason: undefined, outlier_share: undefined }, { ...landingParts(exactPack(noLitres), RATE, {}), reason: undefined, outlier_share: undefined });
  const outlier = stored({ ...OIL, erp_product_id: "X2", landing_workbook_amd: 100 });
  assert.equal(costBreakdownOf(outlier, settings(), model).comparison.reason, "outlier");
  // no pack figures: nothing to compare
  const bare = stored({ ...OIL, erp_product_id: "X3", pack_cost_usd: null, landing_workbook_amd: 5000 });
  assert.equal(costBreakdownOf(bare, settings(), model).comparison, null);
});

test("none: no landing cost, the reason said; 'purchases' is a known source already (plan step C2)", () => {
  const card = costBreakdownOf(stored({ ...OIL, pack_cost_usd: null }), settings(), model);
  assert.equal(card.source, "none");
  assert.equal(card.landing_amd, null);
  assert.deepEqual(card.estimated_reasons, ["no_purchase_price"]);
  assert.equal(card.net.basis, "none");
  assert.ok(COST_SOURCES.includes("purchases"));
  // a product from the Excel gets no estimate: the card names what is missing, with no "1 is used"
  const excel = costBreakdownOf(stored({ ...OIL, erp_product_id: "X9", items_per_pack: null, pack_netto_kg: null }), settings(), model);
  assert.deepEqual([excel.source, excel.estimated_reasons], ["none", ["missing_items_per_pack", "missing_pack_weight"]]);
});

test("stale: a stored figure that is not what the rules give today is said, with the figure the rules give", () => {
  const row = { ...stored(OIL), landing_cost_amd: 1 };
  const card = costBreakdownOf(row, settings(), model);
  assert.equal(card.stale, true);
  assert.equal(card.landing_amd, 1, "the card shows the stored figure every check uses");
  assert.equal(card.recalculated_amd, Math.round(decideLanding(row, settings()).amount * 100) / 100);
  // a source that differs is stale too; half a dram is not
  assert.equal(costBreakdownOf({ ...stored(OIL), landing_source: "estimated" }, settings(), model).stale, true);
  assert.equal(costBreakdownOf({ ...stored(OIL), landing_cost_amd: stored(OIL).landing_cost_amd + 0.3 }, settings(), model).stale, false);
  // a preview never is: it shows what a save would store
  assert.equal(costBreakdownOf(row, settings(), model, { preview: true }).stale, false);
  assert.equal(costBreakdownOf(row, settings(), model, { preview: true }).landing_amd, card.recalculated_amd);
});

test("net cost: the number the lists show, with parts that add up to it", () => {
  const row = stored(OIL);
  const { net } = costBreakdownOf(row, settings(), model);
  assert.equal(net.basis, "model");
  assert.equal(net.price_kind, "silver");
  assert.equal(net.net, shownNetCost(row, model));
  assert.ok(Math.abs(net.net_exact - displayNetCost(row, model)) < 0.01);
  // whole AMD that add up to the shown net cost exactly
  assert.equal(net.landing, Math.round(row.landing_cost_amd));
  assert.equal(net.landing + net.commission + net.overhead + net.vat_tax + net.ptax, net.net);
  assert.equal(net.overhead_items.reduce((s, i) => s + i.amount, 0), net.overhead);
  assert.equal(net.net_margin_pct, Math.round(((12000 - net.net) / 12000) * 1000) / 10);
  // Excel's net cost alone is no cost (plan step C5, owner 2026-12-21): unknown, no number, no margin
  const flat = costBreakdownOf({ ...OIL, pack_cost_usd: null, net_cost_amd: 7000, landing_cost_amd: null, landing_source: null }, settings(), model).net;
  assert.deepEqual([flat.basis, flat.net, flat.net_margin_pct], ["none", null, null]);
  // no selling price at all: the landing cost, no parts (the card says "no selling price")
  const unpriced = costBreakdownOf({ ...row, silver_price_amd: null, bronze_price_amd: null, unit_price_amd: null }, settings(), model).net;
  assert.deepEqual([unpriced.basis, unpriced.net, unpriced.commission], ["model", Math.round(row.landing_cost_amd), undefined]);
});

test("history: only the cost inputs that really changed (12 = 12.0000; nothing known before = nothing said)", () => {
  assert.deepEqual(costInputChanges({ pack_cost_usd: "40.0000", items_per_pack: 4, pack_netto_kg: null, size_l: 4 }, { pack_cost_usd: 40, items_per_pack: 6, pack_netto_kg: 14, size_l: 4 }), [
    { field: "items_per_pack", old: 4, new: 6 },
    { field: "pack_netto_kg", old: null, new: 14 },
  ]);
  assert.deepEqual(costInputChanges(undefined, OIL), []);
  assert.deepEqual(costInputChanges({}, OIL).map((c) => c.field), COST_INPUT_FIELDS);
});

test("Excel's stored figure that today's rules would calculate: the comparison says 'stale', not 'outlier'", () => {
  const row = { ...OIL, erp_product_id: "X4" };
  // a workbook figure close to the calculation (no outlier): today's rules calculate the product, but Excel's figure is still stored
  const near = decideLanding({ ...row, landing_workbook_amd: null, erp_product_id: null }, { ...settings(), rate: 377.5 }).amount;
  const old = { ...row, landing_workbook_amd: near, landing_cost_amd: near, landing_source: "workbook" };
  assert.equal(decideLanding(old, settings()).source, "calculated");
  const card = costBreakdownOf(old, settings(), model);
  assert.deepEqual([card.source, card.stale, card.comparison.reason], ["excel", true, "stale"]);
});

test("whole AMD: on a grid of 2,000 packs the parts on screen add up to the totals on screen, always (landing and net cost)", () => {
  let seed = 20261218;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const models = [model, { ...model, vatMode: "workbook" }];
  for (let i = 0; i < 2000; i += 1) {
    const appMade = rnd() < 0.7;
    const row = {
      id: i,
      brand: pick(["Castrol", "Royal Purple", "Lotos", "Other brand", null]),
      unit: pick(["1L", "4L", "pcs", "208L"]),
      pack_cost_usd: Math.round((1 + rnd() * 400) * 1e4) / 1e4,
      items_per_pack: rnd() < 0.15 ? null : 1 + Math.floor(rnd() * 24),
      pack_netto_kg: rnd() < 0.15 ? null : Math.round((0.2 + rnd() * 200) * 1e4) / 1e4,
      size_l: rnd() < 0.2 ? null : pick([0.5, 1, 4, 5, 20, 208]),
      erp_product_id: appMade ? null : `G${i}`,
      landing_workbook_amd: appMade ? null : Math.round(rnd() * 90000 * 1e3) / 1e3,
      silver_price_amd: rnd() < 0.3 ? null : Math.round(rnd() * 120000),
      bronze_price_amd: Math.round(rnd() * 120000),
      unit_price_amd: Math.round(rnd() * 120000),
      net_cost_amd: rnd() < 0.3 ? Math.round(rnd() * 90000 * 1e4) / 1e4 : null,
    };
    const s = { ...settings(), rate: pick([366, 377.5, 401.25]) };
    const m = pick(models);
    const card = costBreakdownOf(stored(row, s), s, m);
    for (const b of [card.breakdown, card.comparison].filter(Boolean)) {
      assert.equal(sumParts(b), b.amd, `row ${i}: landing parts ${sumParts(b)} vs ${b.amd}`);
      assert.ok(b.parts.every((p) => Number.isInteger(p.amd)), `row ${i}`);
    }
    if (card.breakdown && !card.stale) assert.equal(card.breakdown.amd, card.landing_whole_amd, `row ${i}: parts total vs the landing cost shown`);
    const n = card.net;
    assert.equal(n.net, shownNetCost(stored(row, s), m), `row ${i}: the card's net cost is the lists' one`);
    if (n.commission != null) {
      assert.equal(n.landing + n.commission + n.overhead_items.reduce((a, x) => a + x.amount, 0) + n.vat_tax + n.ptax, n.net, `row ${i}: net parts`);
      assert.equal(n.landing, card.landing_whole_amd, `row ${i}: the net's landing line is the landing cost shown`);
    }
  }
});

test("the card's net cost IS shownNetCost: raw stored figures at the .495-.5 edges and workbook figures with more than 2 decimals", () => {
  const edges = [0.494, 0.4949, 0.495, 0.4951, 0.4999, 0.5, 0.5001, 0.505, 0.995, 0.12345, 0.98765];
  let checked = 0;
  for (const base of [999, 4321, 12000, 77777]) {
    for (const e of edges) {
      for (const price of [0, 1, 5000.5, 15000, 99999]) {
        for (const m of [model, { ...model, vatMode: "workbook" }]) {
          // a stored landing cost with any number of decimals (the model basis)
          const modelRow = { ...OIL, landing_cost_amd: base + e, landing_source: "workbook", erp_product_id: "E1", landing_workbook_amd: base + e, silver_price_amd: price, bronze_price_amd: price, unit_price_amd: price };
          assert.equal(costBreakdownOf(modelRow, settings(), m).net.net, shownNetCost(modelRow, m), `${base + e} at ${price}`);
          // Excel's flat net cost with more than 2 decimals (no landing cost)
          const flatRow = { ...modelRow, pack_cost_usd: null, landing_cost_amd: null, landing_workbook_amd: null, net_cost_amd: base + e };
          assert.equal(costBreakdownOf(flatRow, settings(), m).net.net, shownNetCost(flatRow, m), `flat ${base + e} at ${price}`);
          checked += 2;
        }
      }
    }
  }
  assert.equal(checked, 4 * edges.length * 5 * 2 * 2);
});
