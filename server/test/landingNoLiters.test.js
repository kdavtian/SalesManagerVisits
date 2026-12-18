// Landing cost without litres (plan step B2, owner 2026-12-18: "those items shouldn't require the litres field" -- filters, merch and
// other items without litres). The landing cost is never missing only because the litres are; and no landing cost that existed before
// changes: proven against the rule exactly as it stood at 1.674.0, over a grid of product rows. Made-up numbers.
import test from "node:test";
import assert from "node:assert/strict";
import { calculatedLandingAmd, estimatedLandingAmd, decideLanding, OUTLIER_SHARE, KG_PER_LITER_ESTIMATE } from "../src/products/landingCalc.js";
import { COST_RATES_DEFAULT, landingCost } from "../../client/public/js/costModel.js";

const RATE = 366;
const settings = (enabled = true) => ({ enabled, rate: RATE, rates: {} });
const amdOf = (pack) => Math.round(landingCost(pack, { ...COST_RATES_DEFAULT, rate: RATE }).amd * 100) / 100;

test("exact pack figures without litres: calculated (no per-litre clearance); with litres: as always", () => {
  const filter = { brand: "Other", pack_cost_usd: 60, items_per_pack: 12, pack_netto_kg: 3.6, size_l: null };
  assert.equal(calculatedLandingAmd(filter, RATE), amdOf({ brand: "Other", size: 0, items: 12, packKg: 3.6, packCostUsd: 60 }));
  const oil = { ...filter, brand: "Castrol", size_l: 1 };
  assert.equal(calculatedLandingAmd(oil, RATE), amdOf({ brand: "Castrol", size: 1, items: 12, packKg: 3.6, packCostUsd: 60 }));
  assert.ok(calculatedLandingAmd(oil, RATE) > calculatedLandingAmd({ ...oil, size_l: null }, RATE), "litres add the clearance per litre");
  for (const missing of ["pack_cost_usd", "items_per_pack", "pack_netto_kg"]) assert.equal(calculatedLandingAmd({ ...oil, [missing]: null }, RATE), null, missing);
});

test("an estimate needs only the purchase price: one item a pack, weight from the litres or none at all", () => {
  // merch: a price and nothing else -> the price with customs, ecology and import VAT; no freight, excise or clearance
  const cap = estimatedLandingAmd({ brand: "Castrol", pack_cost_usd: 5 }, RATE);
  assert.equal(cap, amdOf({ brand: "Castrol", size: 0, items: 1, packKg: 0, packCostUsd: 5 }));
  const r = COST_RATES_DEFAULT;
  assert.ok(Math.abs(cap - 5 * RATE * (1 + r.eco / 100 + r.customs / 100 + ((1 + r.customs / 100) * r.vat) / 100)) < 0.01, String(cap));
  // a box of 10 filters, no weight
  assert.equal(estimatedLandingAmd({ brand: "Other", pack_cost_usd: 30, items_per_pack: 10 }, RATE), amdOf({ brand: "Other", size: 0, items: 10, packKg: 0, packCostUsd: 30 }));
  // litres known, weight not: ~0.9 kg a litre, as before
  assert.equal(estimatedLandingAmd({ brand: "Castrol", pack_cost_usd: 20, size_l: 4 }, RATE), amdOf({ brand: "Castrol", size: 4, items: 1, packKg: 4 * KG_PER_LITER_ESTIMATE, packCostUsd: 20 }));
  // no purchase price: nothing to estimate from
  assert.equal(estimatedLandingAmd({ brand: "Castrol", size_l: 4, items_per_pack: 4, pack_netto_kg: 14 }, RATE), null);
  assert.equal(estimatedLandingAmd({ brand: "Castrol", pack_cost_usd: 0 }, RATE), null);
});

// ---- the decision as it stood before litres became optional (landingCalc.js applyLandingCosts at 1.674.0) ----
const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
function calculatedBefore(row, rate, rates = null) {
  const packCostUsd = positive(row.pack_cost_usd);
  const items = positive(row.items_per_pack);
  const packKg = positive(row.pack_netto_kg);
  const size = positive(row.size_l);
  if (!packCostUsd || !items || !packKg || !size) return null;
  const { amd } = landingCost({ brand: row.brand, size, items, packKg, packCostUsd }, { ...COST_RATES_DEFAULT, ...(rates ?? {}), rate });
  return Number.isFinite(amd) && amd > 0 ? Math.round(amd * 100) / 100 : null;
}
function estimatedBefore(row, rate, rates = null) {
  const size = positive(row.size_l);
  if (!positive(row.pack_cost_usd) || !size) return null;
  const items = positive(row.items_per_pack) ?? 1;
  const packKg = positive(row.pack_netto_kg) ?? Math.round(size * items * KG_PER_LITER_ESTIMATE * 1000) / 1000;
  return calculatedBefore({ ...row, items_per_pack: items, pack_netto_kg: packKg }, rate, rates);
}
function decideBefore(row, s) {
  const workbook = positive(row.landing_workbook_amd);
  const appMade = row.erp_product_id == null;
  const calc = s.enabled ? calculatedBefore(row, s.rate, s.rates) : null;
  const likeWorkbook = calc && workbook ? calculatedBefore(row, 377.5) : null;
  const outlier = likeWorkbook && workbook && Math.abs(likeWorkbook / workbook - 1) > OUTLIER_SHARE;
  if (calc && !outlier) return { amount: calc, source: "calculated" };
  if (!workbook && appMade && s.enabled && estimatedBefore(row, s.rate, s.rates)) return { amount: estimatedBefore(row, s.rate, s.rates), source: "estimated" };
  if (!workbook && appMade && !s.enabled) return { amount: row.landing_cost_amd ?? null, source: row.landing_source ?? null };
  return { amount: workbook, source: workbook ? "workbook" : null };
}

test("grid: every landing cost that existed keeps its amount and source; no product with the workbook's figure moves; only 'none' becomes a number", () => {
  const G = {
    brand: ["Castrol", "Royal", "Mann"],
    pack_cost_usd: [null, 0, 60, "60"],
    items_per_pack: [null, 1, 12],
    pack_netto_kg: [null, 3.6, 10.8],
    size_l: [null, 0, 1, 4, "0.5"],
    landing_workbook_amd: [null, 0, 2450, 2900, 99999], // near the model, and far from it (an outlier)
    erp_product_id: [null, "E-1"],
    enabled: [true, false],
    current: [[null, null], [4321, "estimated"]],
  };
  let cases = 0;
  let same = 0;
  let filled = 0;
  let excelFilled = 0;
  for (const brand of G.brand) for (const pack_cost_usd of G.pack_cost_usd) for (const items_per_pack of G.items_per_pack) for (const pack_netto_kg of G.pack_netto_kg)
    for (const size_l of G.size_l) for (const landing_workbook_amd of G.landing_workbook_amd) for (const erp_product_id of G.erp_product_id)
      for (const enabled of G.enabled) for (const [landing_cost_amd, landing_source] of G.current) {
        const row = { brand, pack_cost_usd, items_per_pack, pack_netto_kg, size_l, landing_workbook_amd, erp_product_id, landing_cost_amd, landing_source };
        const was = decideBefore(row, settings(enabled));
        const now = decideLanding(row, settings(enabled));
        cases += 1;
        const label = JSON.stringify(row);
        if (was.amount !== null || positive(size_l) || positive(landing_workbook_amd) || !enabled || !positive(pack_cost_usd)) {
          // a landing cost existed, or the product has litres, or the workbook's figure, or the calculation is off, or there is no
          // purchase price: nothing moves
          assert.deepEqual(now, was, label);
          same += 1;
        } else {
          // the only rows that move: no litres, no workbook figure, a purchase price, calculation on -- they had NO landing cost
          assert.equal(was.amount, null, label);
          const exact = positive(items_per_pack) && positive(pack_netto_kg);
          if (exact) {
            assert.deepEqual(now, { amount: calculatedLandingAmd(row, RATE), source: "calculated" }, label);
          } else if (erp_product_id == null) {
            assert.deepEqual(now, { amount: estimatedLandingAmd(row, RATE), source: "estimated" }, label);
          } else {
            // an Excel product without its pack figures still gets no estimate (a box price is not one piece's cost)
            assert.deepEqual(now, was, label);
            same += 1;
            continue;
          }
          assert.ok(now.amount > 0, label);
          filled += 1;
          if (erp_product_id != null) excelFilled += 1;
        }
      }
  assert.equal(cases, 3 * 4 * 3 * 3 * 5 * 5 * 2 * 2 * 2);
  assert.equal(same + filled, cases);
  assert.ok(filled > 0 && excelFilled > 0 && excelFilled < filled, `${filled} rows gain a landing cost, ${excelFilled} of them Excel products with exact pack figures and no workbook figure`);
});
