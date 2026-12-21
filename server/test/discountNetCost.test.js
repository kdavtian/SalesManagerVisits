import test from "node:test";
import assert from "node:assert/strict";
import { netCostAtPrice as netCostWithRates, costBasis, hasNetCost, shownNetCost, displayNetCost } from "../src/orders/discountPolicy.js";
import { COST_RATES_DEFAULT, netCost, litersOfUnit } from "../../client/public/js/costModel.js";

// The rates are the company cost model, always passed in (plan step B1); these checks use the built-in values.
const netCostAtPrice = (product, price, channel = null) => netCostWithRates(product, price, channel, COST_RATES_DEFAULT);

// Workbook 2.1.0, Edge Professional EC 0w20 4 L: landing 14,033 AMD per pack, silver 31,000, gold 24,000.
// The workbook says net 28,170 (it mixes the per-litre landing cost into a per-pack price); per pack it is ~24,550.
const pack = { landing_cost_amd: 14033, net_cost_amd: 28170, unit: "4L" };

test("net cost at the silver price is computed per pack, not per litre", () => {
  const c = netCostAtPrice(pack, 31000);
  assert.ok(c > 24900 && c < 25300, String(c)); // VAT-payer method (default since 1.359.0): landing + 4 % commission + 17.5 % overhead + 50/L vehicles + VAT after the import-VAT credit + profit tax
  assert.ok(c < 31000, "a silver sale is not below cost");
});
test("a lower selling price (gold) gives a lower net cost", () => {
  assert.ok(netCostAtPrice(pack, 24000) < netCostAtPrice(pack, 31000));
});
test("1 L products: the measured overhead is higher than the old flat 790 AMD/L on a dear litre", () => {
  // landing 3,862, silver 8,700: the workbook's net 6,704 carried a flat 790 AMD/L; overhead is now 17.5 % of the price + 50/L
  const c = netCostAtPrice({ landing_cost_amd: 3862, net_cost_amd: 6704, unit: "1L" }, 8700);
  assert.ok(c > 6900 && c < 7100, String(c)); // still above the workbook's 6,704
});
test("without a landing cost the net cost is unknown, Excel's number or not (C5); with one the net cost is computed, litres or not", () => {
  // plan step C5 (owner, 2026-12-21: "no need it"): Excel's flat 800 is no longer used; 0 = unknown (hasNetCost false)
  assert.equal(netCostAtPrice({ net_cost_amd: 800 }, 900), 0);
  assert.equal(hasNetCost({ net_cost_amd: 800 }), false);
  // Owner, 2026-12-18 (plan step B2, decision D2): items without litres need no litres. Until then a product with a landing cost and no
  // litres in its unit used Excel's flat 800; it now gets the computed number like every other product (0 litres: no per-litre overhead).
  assert.equal(netCostAtPrice({ landing_cost_amd: 500, net_cost_amd: 800 }, 900), netCost({ landing: 500, price: 900, liters: 0 }, COST_RATES_DEFAULT).net);
  assert.equal(netCostAtPrice({ landing_cost_amd: 500, net_cost_amd: 800, unit: "pcs" }, 900), netCostAtPrice({ landing_cost_amd: 500, net_cost_amd: null, unit: "12 pcs" }, 900));
});
test("below landing cost there is no profit tax (VAT-payer method: only the VAT balance after the import-VAT credit)", () => {
  const c = netCostAtPrice({ landing_cost_amd: 1000, net_cost_amd: 1500, unit: "1L" }, 900);
  // landing + 4 % commission + 17.49 % of the price + 49.9 AMD per litre + (VAT in the price 150 - import VAT 160)
  assert.equal(Math.round(c), Math.round(1000 + 0.04 * 900 + 0.1749 * 900 + 49.9 + (900 - 900 / 1.2 - 160)));
});
test("the floor follows the customer's own channel: SM 4 %, CVO 2 %, CAS 0 % commission (owner, 2026-10-18)", () => {
  const sm = netCostAtPrice(pack, 31000, "SM YVN");
  const cvo = netCostAtPrice(pack, 31000, "CVO");
  const cas = netCostAtPrice(pack, 31000, "CAS");
  assert.ok(sm > cvo && cvo > cas);
  assert.equal(Math.round(netCostAtPrice(pack, 31000)), Math.round(sm)); // no channel = the dearest case
});

test("the company cost model must be passed in: no silent fall-back to the built-in values", () => {
  assert.throws(() => netCostWithRates(pack, 31000), /company cost model/);
  // the company's own numbers decide: a dearer commission raises the floor
  const dearer = netCostWithRates(pack, 31000, "SM YVN", { ...COST_RATES_DEFAULT, commRep: 5 });
  assert.equal(Math.round(dearer - netCostAtPrice(pack, 31000, "SM YVN")), Math.round(31000 * 0.03 * (1 - 0.18)));
});

// ---- plan step B2: the net cost basis no longer needs Excel's net cost -----------------------------------------------------------------
test("costBasis: model with a landing cost (litres or not), none without one -- an Excel net cost alone is none too (C5)", () => {
  assert.equal(costBasis({ landing_cost_amd: 14033, net_cost_amd: 28170, unit: "4L" }), "model");
  assert.equal(costBasis({ landing_cost_amd: 14033, net_cost_amd: null, unit: "4L" }), "model", "no Excel net cost: still costable");
  assert.equal(costBasis({ landing_cost_amd: 500, net_cost_amd: 800, unit: "pcs" }), "model", "no litres needed (and Excel filling a net cost in later moves nothing)");
  assert.equal(costBasis({ landing_cost_amd: null, net_cost_amd: 800, unit: "4L" }), "none", "C5: Excel's net cost is not a basis any more");
  assert.equal(shownNetCost({ landing_cost_amd: null, net_cost_amd: 800, unit: "4L", silver_price_amd: 5000 }, COST_RATES_DEFAULT), null);
  assert.equal(costBasis({ landing_cost_amd: 500, net_cost_amd: null, unit: "pcs" }), "model");
  // a stored net cost of exactly 0 is "no cost data" too: shown as nothing (null), not as 0 (review point R4)
  for (const p of [{}, { unit: "4L" }, { landing_cost_amd: null, net_cost_amd: 28170, unit: "4L" }, { landing_cost_amd: 0, net_cost_amd: 0, unit: "4L" }, { landing_cost_amd: null, net_cost_amd: 0, size_l: 4 }, { landing_cost_amd: null, net_cost_amd: null }, { landing_cost_amd: "", net_cost_amd: "" }]) {
    assert.equal(costBasis(p), "none");
    assert.equal(hasNetCost(p), false);
    assert.equal(netCostAtPrice(p, 5000), 0);
    assert.equal(shownNetCost({ ...p, silver_price_amd: 5000 }, COST_RATES_DEFAULT), null);
  }
});

test("a product with a landing cost and no Excel net cost gets the SAME computed net cost as one that has an Excel number", () => {
  for (const [price, channel] of [[31000, null], [24000, "CVO"], [13000, "CAS"], [9000, "SM YVN"]]) {
    assert.equal(netCostAtPrice({ landing_cost_amd: 14033, net_cost_amd: null, unit: "4L" }, price, channel), netCostAtPrice(pack, price, channel));
  }
  // no litres in the unit (a filter): the model at 0 litres -- the per-litre overhead items add nothing, everything else counts
  const filter = netCostAtPrice({ landing_cost_amd: 2000, net_cost_amd: null, unit: "pcs" }, 4000, "CAS");
  assert.equal(filter, netCost({ landing: 2000, price: 4000, liters: 0 }, COST_RATES_DEFAULT, { channel: "CAS" }).net);
  assert.ok(filter > 2000 && filter < 4000, String(filter));
  // given away: what the pack cost us
  assert.equal(netCostAtPrice({ landing_cost_amd: 14033, net_cost_amd: null, unit: "4L" }, 0), 14033);
  assert.equal(shownNetCost({ landing_cost_amd: 14033, net_cost_amd: null, unit: "4L", silver_price_amd: 31000 }, COST_RATES_DEFAULT), Math.round(netCostAtPrice(pack, 31000)));
});

test("litres come from the product's size field when it has one, else from the unit text", () => {
  const at = (product) => netCostAtPrice({ landing_cost_amd: 14033, net_cost_amd: 28170, ...product }, 31000);
  assert.equal(at({ unit: "pcs", size_l: 4 }), at({ unit: "4L" }));
  assert.equal(at({ unit: "pcs", size_l: "4.00" }), at({ unit: "4L" }), "as the database returns a numeric");
  assert.equal(at({ unit: "4L", size_l: null }), at({ unit: "4L" }));
  assert.equal(at({ unit: "4L", size_l: 0 }), at({ unit: "4L" }));
  assert.equal(at({ unit: "12 pcs" }), at({ unit: "pcs" }), "a count is not litres");
  assert.ok(at({ unit: "pcs" }) < at({ unit: "4L" }), "no litres: no per-litre overhead");
});

// The rule exactly as it stood before B2 (discountPolicy.js and costModel.js litersOfUnit at 1.674.0), kept here only to prove nothing
// moved for a product that has an Excel net cost and litres: the same number, the same "checked or not", the same "below net cost"
// verdict; and to state exactly what moved for the ones without litres (owner decision D2, 2026-12-18).
const litersBefore = (unit) => {
  const n = parseFloat(String(unit ?? "").replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : 0;
};
function before(product, price, channel) {
  const checked = Number(product.net_cost_amd) > 0;
  const flat = Number(product.net_cost_amd) || 0;
  const landing = Number(product.landing_cost_amd) || 0;
  const liters = litersBefore(product.unit);
  const p = Number(price) || 0;
  const cost = !(landing > 0) || !(liters > 0) || !(p > 0) ? flat : netCost({ landing, price: p, liters }, COST_RATES_DEFAULT, { channel: channel ?? null }).net;
  return { checked, cost, below: checked && price < cost - 0.5, shown: product.net_cost_amd != null };
}
const after = (product, price, channel) => {
  const checked = hasNetCost(product);
  const cost = netCostAtPrice(product, price, channel);
  return { checked, cost, below: checked && price < cost - 0.5 };
};
const GRID = {
  net: [1, 800, 6704, 28170, "28170", 250000.5],
  landing: [null, 0, "", 500, 3862, 14033, "14033", 190000],
  unit: [null, "", "pcs", "1L", "4L", "0,5L", "208 L", "20L"],
  price: [0, 1, 499, 800, 3900, 8700, 14033, 24000, 28170, 31000, 400000, "24000"],
  channel: [null, "", "SM YVN", "CVO", "PCO", "OEM", "KF", "CAS", "cas"],
};

// The rule as it stood from B2 to C5 (1.675.0 - 1.685.0): a landing cost -> the model; else Excel's flat number; given away -> Excel's
// number when there is one, else the landing cost.
function beforeC5(product, price, channel) {
  const flat = Number(product.net_cost_amd) || 0;
  const landing = Number(product.landing_cost_amd) || 0;
  const checked = landing > 0 || flat > 0;
  const p = Number(price) || 0;
  const liters = litersOfUnit(product.unit);
  const cost = !(landing > 0) ? flat : !(p > 0) ? (flat > 0 ? flat : landing) : netCost({ landing, price: p, liters }, COST_RATES_DEFAULT, { channel: channel ?? null }).net;
  return { checked, cost, below: checked && price < cost - 0.5 };
}

test("regression grid (C5): a product WITH a landing cost keeps its exact net cost and verdict at every price above 0 and channel (and, with litres, the pre-B2 number too); one with only an Excel net cost becomes unknown; given away costs the landing cost", () => {
  let cases = 0;
  let belowCases = 0;
  let nowUnknown = 0;
  for (const net_cost_amd of GRID.net) for (const landing_cost_amd of GRID.landing) for (const unit of GRID.unit) {
    const product = { net_cost_amd, landing_cost_amd, unit };
    const landed = Number(landing_cost_amd) > 0;
    for (const price of GRID.price) for (const channel of GRID.channel) {
      const key = JSON.stringify({ product, price, channel });
      const was = beforeC5(product, Number(price), channel);
      const now = after(product, Number(price), channel);
      assert.equal(was.checked, true);
      if (!landed) {
        // the intended change (owner, 2026-12-21): Excel's flat number is gone, the cost is unknown and the line is not checked
        assert.deepEqual([now.checked, now.cost, now.below], [false, 0, false], key);
        nowUnknown += 1;
      } else if (!(Number(price) > 0)) {
        assert.equal(now.cost, Number(landing_cost_amd), key); // was Excel's flat number
      } else {
        assert.equal(now.cost, was.cost, key);
        assert.equal(now.below, was.below, key);
        // with litres in the unit: the very number of the rule before B2 too
        if (litersBefore(unit) > 0) assert.equal(now.cost, before(product, Number(price), channel).cost, key);
      }
      cases += 1;
      if (now.below) belowCases += 1;
    }
    // the number the lists show (at the Silver price)
    const row = { ...product, silver_price_amd: 31000 };
    assert.equal(shownNetCost(row, COST_RATES_DEFAULT), landed ? Math.round(displayNetCost(row, COST_RATES_DEFAULT)) : null);
  }
  assert.equal(cases, 6 * 8 * 8 * 12 * 9);
  // 6 net costs x 3 landing costs that are not a cost (null, 0, "") x 8 units x 12 prices x 9 channels
  assert.equal(nowUnknown, 6 * 3 * 8 * 12 * 9);
  assert.ok(belowCases > 1000 && belowCases < cases - 1000, `both verdicts are really in the grid (${belowCases} of ${cases})`);
});

test("without an Excel net cost: nothing was checked before; now a landing cost is enough, and only 'no cost at all' stays unchecked", () => {
  let nowChecked = 0;
  let unknown = 0;
  for (const net_cost_amd of [null, 0, ""]) for (const landing_cost_amd of GRID.landing) for (const unit of GRID.unit) {
    const product = { net_cost_amd, landing_cost_amd, unit };
    const costable = Number(landing_cost_amd) > 0;
    for (const price of GRID.price) for (const channel of GRID.channel) {
      assert.equal(before(product, Number(price), channel).checked, false);
      const now = after(product, Number(price), channel);
      assert.equal(now.checked, costable, JSON.stringify(product));
      if (costable) {
        nowChecked += 1;
        assert.ok(now.cost > 0, "a real cost");
        // with litres: the very number a product WITH an Excel net cost gets
        if (Number(price) > 0) assert.equal(now.cost, after({ ...product, net_cost_amd: 99999 }, Number(price), channel).cost);
        if (litersOfUnit(unit) > 0 && Number(price) > 0) assert.equal(now.cost, before({ ...product, net_cost_amd: 99999 }, Number(price), channel).cost);
      } else {
        unknown += 1;
        assert.equal(now.cost, 0);
        assert.equal(now.below, false);
      }
    }
  }
  assert.ok(nowChecked > 0 && unknown > 0);
});
