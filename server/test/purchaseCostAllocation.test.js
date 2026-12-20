// Plan step C1 (owner 2026-12-20): the extra costs of a purchase shared over its lines. The hard rule: the shares of every cost add up to
// its typed total in whole AMD, to the last dram (largest-remainder rounding). Made-up invoices only.
import test from "node:test";
import assert from "node:assert/strict";
import {
  allocatePurchaseCosts, cleanPurchaseCost, costAmd, lineWeight, parseCostAmount, parseCount, splitByLargestRemainder, DEFAULT_DISTRIBUTION, PURCHASE_COST_KINDS,
} from "../src/products/purchaseCostAllocation.js";

const sumShares = (res, costId) => res.lines.reduce((a, l) => a + l.shares[costId], 0);

test("largest remainder: whole drams that add up exactly; leftovers to the largest remainders", () => {
  assert.deepEqual(splitByLargestRemainder(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(splitByLargestRemainder(10, [1, 2, 3, 4]), [1, 2, 3, 4]);
  assert.deepEqual(splitByLargestRemainder(7, [1, 1]), [4, 3], "a tie goes to the earlier line");
  assert.deepEqual(splitByLargestRemainder(5, [1, 3]), [1, 4], "1.25 / 3.75: the .75 gets the dram");
  assert.deepEqual(splitByLargestRemainder(0, [5, 5]), [0, 0]);
  assert.deepEqual(splitByLargestRemainder(1, [1, 1, 1]), [1, 0, 0]);
  assert.deepEqual(splitByLargestRemainder(99, [0, 0]), [0, 0], "no basis: nothing (the caller falls back)");
});

test("every distribution rule: weight, value, qty, litres", () => {
  const lines = [
    { id: 1, qty: 10, cost_usd: 20, weight_kg: 36, liters: 40 },
    { id: 2, qty: 2, cost_usd: 900, weight_kg: 380, liters: 416 },
  ];
  const costs = [
    { id: "w", kind: "freight", amount: 100000, currency: "AMD", distribution: "weight" },
    { id: "v", kind: "customs_duty", amount: 100000, currency: "AMD", distribution: "value" },
    { id: "q", kind: "other", amount: 120000, currency: "AMD", distribution: "qty" },
    { id: "l", kind: "other", amount: 45600, currency: "AMD", distribution: "liters" },
  ];
  const r = allocatePurchaseCosts({ lines, usdRate: 400, costs });
  // weight 36 : 380 -> 8,654 / 91,346 (8653.8 rounds up, 91346.1 down)
  assert.deepEqual(r.lines.map((l) => l.shares.w), [8654, 91346]);
  // value 200 : 1800 USD -> 10 % / 90 %
  assert.deepEqual(r.lines.map((l) => l.shares.v), [10000, 90000]);
  // qty 10 : 2
  assert.deepEqual(r.lines.map((l) => l.shares.q), [100000, 20000]);
  // litres 40 : 416
  assert.deepEqual(r.lines.map((l) => l.shares.l), [4000, 41600]);
  for (const c of costs) assert.equal(sumShares(r, c.id), costAmd(c));
  // supplier price + shares = landed; per unit = landed / qty
  const [a, b] = r.lines;
  assert.equal(a.supplier_unit_amd, 8000);
  assert.equal(a.supplier_amd, 80000);
  assert.equal(a.extra_amd, 8654 + 10000 + 100000 + 4000);
  assert.equal(a.landed_amd, 80000 + a.extra_amd);
  assert.equal(a.landed_unit_amd, Math.round((a.landed_amd / 10) * 100) / 100);
  assert.equal(b.parts.other, 20000 + 41600, "parts add up the shares of one kind");
  assert.equal(r.totals.extra_amd, 365600);
  assert.equal(r.totals.landed_amd, r.totals.supplier_amd + r.totals.extra_amd);
  assert.equal(r.costs.every((c) => c.fallback === null), true);
});

test("a zero basis falls back to value and says so; value zero falls back to quantity", () => {
  const lines = [
    { id: 1, qty: 1, cost_usd: 100, weight_kg: null },
    { id: 2, qty: 3, cost_usd: 100, weight_kg: null },
  ];
  const r = allocatePurchaseCosts({ lines, usdRate: 385, costs: [{ id: 1, kind: "freight", amount: 1001, currency: "AMD", distribution: "weight" }] });
  assert.equal(r.costs[0].fallback, "weight");
  assert.equal(r.costs[0].used, "value");
  assert.deepEqual(r.lines.map((l) => l.shares[1]), [250, 751]);
  assert.equal(r.weight_unknown_lines, 2);
  const free = allocatePurchaseCosts({ lines: lines.map((l) => ({ ...l, cost_usd: 0 })), usdRate: 385, costs: [{ id: 1, kind: "broker", amount: 400, currency: "AMD", distribution: "value" }] });
  assert.equal(free.costs[0].used, "qty");
  assert.deepEqual(free.lines.map((l) => l.shares[1]), [100, 300]);
});

test("some lines without weight (review 2026-12-20): the cost is split weighed / unweighed by value first, never left on the weighed lines", () => {
  // 10 pcs weighing 100 kg in all ($50 each) and 1,000 pcs with no weight ($5 each): values 500 : 5,000 USD
  const r = allocatePurchaseCosts({
    lines: [{ id: 1, qty: 10, cost_usd: 50, weight_kg: 100 }, { id: 2, qty: 1000, cost_usd: 5, weight_kg: null }],
    usdRate: 400,
    costs: [{ id: 1, kind: "freight", amount: 100000, currency: "AMD", distribution: "weight" }],
  });
  assert.deepEqual(r.lines.map((l) => l.shares[1]), [9091, 90909], "1/11 and 10/11 of 100,000");
  assert.equal(sumShares(r, 1), 100000);
  assert.equal(r.costs[0].partial_fallback, 1);
  assert.equal(r.costs[0].used, "weight");
  assert.equal(r.costs[0].fallback, null);
  // inside the weighed group it is still by weight
  const three = allocatePurchaseCosts({
    lines: [{ id: 1, qty: 1, cost_usd: 100, weight_kg: 10 }, { id: 2, qty: 1, cost_usd: 100, weight_kg: 30 }, { id: 3, qty: 1, cost_usd: 200, weight_kg: null }],
    usdRate: 400,
    costs: [{ id: 1, kind: "excise", amount: 1001, currency: "AMD" }],
  });
  // weighed group value 200 of 400 -> 500.5; by weight 1:3 -> 125.125 / 375.375; unweighed 500.5 -> 125 / 375 / 501 after the leftover dram
  assert.deepEqual(three.lines.map((l) => l.shares[1]), [125, 375, 501]);
  assert.equal(three.costs[0].partial_fallback, 1);
  // a by-value cost on the same invoice is not marked
  const v = allocatePurchaseCosts({ lines: [{ id: 1, qty: 1, cost_usd: 1, weight_kg: 1 }, { id: 2, qty: 1, cost_usd: 1 }], usdRate: 1, costs: [{ id: 1, kind: "broker", amount: 10, currency: "AMD" }] });
  assert.equal(v.costs[0].partial_fallback, 0);
});

test("cost amounts are read as money (review 2026-12-20: \"150,000\" AMD was saved as 150)", () => {
  assert.equal(parseCostAmount("150,000"), 150000);
  assert.equal(parseCostAmount("1 500"), 1500);
  assert.equal(parseCostAmount("1\u00a0500"), 1500);
  assert.equal(parseCostAmount("15,24"), 15.24);
  assert.equal(parseCostAmount("1,234,567"), 1234567);
  assert.equal(parseCostAmount("1,500.50"), 1500.5);
  assert.equal(parseCostAmount("1.500,50"), 1500.5);
  assert.equal(parseCostAmount("0,5"), 0.5);
  assert.equal(parseCostAmount("12.75"), 12.75);
  assert.equal(parseCostAmount(""), null);
  assert.ok(Number.isNaN(parseCostAmount("abc")));
  assert.ok(Number.isNaN(parseCostAmount("1,2,3")));
  assert.equal(cleanPurchaseCost({ kind: "unloading", amount: "150,000", currency: "AMD" }).cost.amount, 150000, "the server reads a typed text the same way");
});

test("piece counts and kg read thousands like money (1.682.0: \"1,500\" pieces was read as 1.5); the USD price keeps its own reading", async () => {
  assert.equal(parseCount("1,500"), 1500);
  assert.equal(parseCount("12,000"), 12000);
  assert.equal(parseCount("1 500"), 1500);
  assert.equal(parseCount("1,234,567"), 1234567);
  assert.equal(parseCount("1,500.5"), 1500.5);
  assert.equal(parseCount("12,5"), 12.5, "a comma with one or two digits is still the decimal mark (kg)");
  assert.equal(parseCount("0,25"), 0.25);
  assert.equal(parseCount("1,5000"), 1.5, "four digits after the comma: a decimal, not thousands");
  assert.equal(parseCount("380"), 380);
  // a thousands group never follows a leading 0 (review of 1.682.0: "0,250" kg was read as 250 kg)
  assert.equal(parseCount("0,500"), 0.5);
  assert.equal(parseCount("0,250"), 0.25);
  assert.equal(parseCount("0,5"), 0.5);
  assert.equal(parseCount("10,000.5"), 10000.5);
  assert.equal(parseCount("-1,500"), -1500);
  assert.ok(Number.isNaN(parseCount("0 500")), "a space after a leading 0 is not a thousands group");
  assert.ok(Number.isNaN(parseCount("15 24")));
  assert.ok(Number.isNaN(parseCount("0,500.5")));
  assert.ok(Number.isNaN(parseCount("1.5,2")));
  assert.equal(parseCostAmount("0,500"), 0.5, "the same rule for a typed cost");
  assert.equal(parseCostAmount("1 500,50"), 1500.5);
  assert.equal(parseCount(" "), null);
  assert.equal(parseCount(42), 42);
  assert.ok(Number.isNaN(parseCount("12 kg")));
  assert.ok(Number.isNaN(parseCount("1,2,3")));
  // the price and the rate (purchaseNumbers.js parseAmount) are untouched: there "15,24" and "1,500" are decimals as before
  const { parseAmount } = await import("../../client/public/js/purchaseNumbers.js");
  assert.equal(parseAmount("15,24"), 15.24);
  assert.equal(parseAmount("1,500"), 1.5);
});

test("values that round to nothing are refused, never saved as 0; the AMD total is 1 .. 10 trillion", () => {
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 0.004 }).error, "pcost_err_amount");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 0.005, currency: "USD", rate: 400 }).cost.amount, 0.01);
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 10, currency: "USD", rate: 0.00004 }).error, "pcost_err_rate");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 0.01, currency: "USD", rate: 1 }).error, "pcost_err_amd", "0.01 USD at 1 = 0 dr");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 0.4, currency: "AMD" }).error, "pcost_err_amd");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 1e11, currency: "USD", rate: 400 }).error, "pcost_err_amd");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 1e12, currency: "AMD" }).cost.amount, 1e12);
});

test("one line takes the whole cost; a zero-cost line still gets its weight share", () => {
  const one = allocatePurchaseCosts({ lines: [{ id: 9, qty: 7, cost_usd: 3.33, weight_kg: 5 }], usdRate: 390.5, costs: [{ id: 1, kind: "bank_fee", amount: 12345.67, currency: "AMD" }] });
  assert.equal(one.lines[0].shares[1], 12346, "typed 12,345.67 AMD = 12,346 whole");
  assert.equal(one.costs[0].distribution, undefined);
  assert.equal(one.costs[0].used, "value", "no rule on the row: the kind's default");
  const gift = allocatePurchaseCosts({
    lines: [{ id: 1, qty: 10, cost_usd: 0, weight_kg: 10 }, { id: 2, qty: 10, cost_usd: 5, weight_kg: 30 }],
    usdRate: 400,
    costs: [{ id: 1, kind: "freight", amount: 4000, currency: "AMD", distribution: "weight" }, { id: 2, kind: "customs_duty", amount: 999, currency: "AMD", distribution: "value" }],
  });
  assert.deepEqual(gift.lines.map((l) => l.shares[1]), [1000, 3000]);
  assert.deepEqual(gift.lines.map((l) => l.shares[2]), [0, 999], "a free line has no customs value");
  assert.equal(gift.lines[0].landed_unit_amd, 100);
});

test("foreign-currency costs: amount x rate, rounded to the dram, then shared exactly", () => {
  const r = allocatePurchaseCosts({
    lines: [{ id: 1, qty: 3, cost_usd: 1, weight_kg: 1 }, { id: 2, qty: 3, cost_usd: 1, weight_kg: 1 }, { id: 3, qty: 3, cost_usd: 1, weight_kg: 1 }],
    usdRate: 387.25,
    costs: [
      { id: "u", kind: "freight", amount: 1234.56, currency: "USD", rate: 386.4, distribution: "weight" },
      { id: "e", kind: "certificates", amount: 99.99, currency: "EUR", rate: 421.1234, distribution: "value" },
    ],
  });
  assert.equal(r.costs[0].amount_amd, Math.round(1234.56 * 386.4));
  assert.equal(r.costs[1].amount_amd, Math.round(99.99 * 421.1234));
  assert.equal(sumShares(r, "u"), r.costs[0].amount_amd);
  assert.equal(sumShares(r, "e"), r.costs[1].amount_amd);
  assert.ok(Math.max(...r.lines.map((l) => l.shares.u)) - Math.min(...r.lines.map((l) => l.shares.u)) <= 1, "equal lines differ by at most one dram");
});

test("import VAT is its own part; the company switch takes it in or out of the landed cost", () => {
  const input = {
    lines: [{ id: 1, qty: 4, cost_usd: 10, weight_kg: 8 }],
    usdRate: 400,
    costs: [{ id: 1, kind: "import_vat", amount: 3200, currency: "AMD" }, { id: 2, kind: "freight", amount: 800, currency: "AMD" }],
  };
  const on = allocatePurchaseCosts({ ...input, includeImportVat: true });
  assert.equal(on.lines[0].parts.import_vat, 3200);
  assert.equal(on.lines[0].landed_unit_amd, (16000 + 3200 + 800) / 4);
  assert.equal(on.include_import_vat, true);
  const off = allocatePurchaseCosts({ ...input, includeImportVat: false });
  assert.equal(off.lines[0].parts.import_vat, 3200, "still shown as its own part");
  assert.equal(off.lines[0].excluded_amd, 3200);
  assert.equal(off.lines[0].landed_unit_amd, (16000 + 800) / 4);
  assert.equal(off.totals.excluded_amd, 3200);
  assert.equal(off.totals.extra_amd, 800);
});

test("no USD rate yet (an Ordered purchase): shares still exact, no AMD price", () => {
  const r = allocatePurchaseCosts({ lines: [{ id: 1, qty: 1, cost_usd: 10 }, { id: 2, qty: 1, cost_usd: 30 }], usdRate: null, costs: [{ id: 1, kind: "broker", amount: 1000, currency: "AMD" }] });
  assert.deepEqual(r.lines.map((l) => l.shares[1]), [250, 750]);
  assert.equal(r.lines[0].landed_unit_amd, null);
  assert.equal(r.totals.landed_amd, null);
});

test("line weight: typed, from the product's box, estimated from litres, unknown", () => {
  assert.deepEqual(lineWeight({ qty: 10, weight_kg: 37.5 }, { pack_netto_kg: 16, items_per_pack: 4 }), { kg: 37.5, source: "line" });
  assert.deepEqual(lineWeight({ qty: 10 }, { pack_netto_kg: 16, items_per_pack: 4, size_l: 4 }), { kg: 40, source: "product" });
  assert.deepEqual(lineWeight({ qty: 10, size_l: 4 }, { unit: "4L" }), { kg: 36, source: "estimate" });
  assert.deepEqual(lineWeight({ qty: 2, size_l: null }, { unit: "208L" }), { kg: 374.4, source: "estimate" });
  assert.deepEqual(lineWeight({ qty: 5 }, { unit: "pcs" }), { kg: null, source: null });
  assert.deepEqual(lineWeight({ qty: 5, size_l: 1 }, null), { kg: 4.5, source: "estimate" }, "a line without a product: its own litres");
});

test("cleaning a typed cost: defaults by kind, rate required off AMD, limits", () => {
  for (const k of PURCHASE_COST_KINDS) assert.ok(DEFAULT_DISTRIBUTION[k], `${k} has a default rule`);
  assert.equal(DEFAULT_DISTRIBUTION.freight, "weight");
  assert.equal(DEFAULT_DISTRIBUTION.excise, "weight");
  assert.equal(DEFAULT_DISTRIBUTION.customs_duty, "value");
  assert.equal(DEFAULT_DISTRIBUTION.import_vat, "value");
  assert.equal(DEFAULT_DISTRIBUTION.broker, "value");
  assert.deepEqual(cleanPurchaseCost({ kind: "freight", amount: "1500", currency: "AMD", rate: 400 }).cost, { kind: "freight", amount: 1500, currency: "AMD", rate: null, distribution: "weight", note: null });
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 10, currency: "USD" }).error, "pcost_err_rate");
  assert.equal(cleanPurchaseCost({ kind: "nope", amount: 10 }).error, "pcost_err_kind");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 0 }).error, "pcost_err_amount");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: -5 }).error, "pcost_err_amount");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: "abc" }).error, "pcost_err_amount");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 5, currency: "RUB", rate: 4 }).error, "pcost_err_currency");
  assert.equal(cleanPurchaseCost({ kind: "freight", amount: 5, distribution: "volume" }).error, "pcost_err_distribution");
  assert.equal(cleanPurchaseCost({ kind: "other", amount: 5, distribution: "liters", note: "  x  " }).cost.note, "x");
  // an edit: only the amount sent, the rest from the stored row
  const base = { kind: "excise", amount: 100, currency: "USD", rate: 390, distribution: "weight", note: "n" };
  assert.deepEqual(cleanPurchaseCost({ amount: 200 }, { base }).cost, { ...base, amount: 200 });
  assert.equal(cleanPurchaseCost({ currency: "AMD" }, { base }).cost.rate, null, "to AMD drops the rate");
});

test("property: random invoices, every cost's shares add up to its AMD total, every share >= 0", () => {
  let seed = 20261220;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const kinds = PURCHASE_COST_KINDS;
  const rules = ["weight", "value", "qty", "liters", undefined];
  for (let run = 0; run < 500; run += 1) {
    const n = 1 + Math.floor(rnd() * 12);
    const lines = Array.from({ length: n }, (_, i) => ({
      id: i + 1,
      qty: 1 + Math.floor(rnd() * 500),
      cost_usd: rnd() < 0.1 ? 0 : Math.round(rnd() * 100000) / 100,
      weight_kg: rnd() < 0.3 ? null : Math.round(rnd() * 5000) / 10,
      liters: rnd() < 0.2 ? 0 : Math.round(rnd() * 2000) / 10,
    }));
    const costs = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, i) => {
      const currency = ["AMD", "USD", "EUR"][Math.floor(rnd() * 3)];
      return { id: i + 1, kind: kinds[Math.floor(rnd() * kinds.length)], amount: Math.round(rnd() * 1e8) / 100 + 0.01, currency, rate: currency === "AMD" ? null : 300 + rnd() * 200, distribution: rules[Math.floor(rnd() * rules.length)] };
    });
    const r = allocatePurchaseCosts({ lines, usdRate: rnd() < 0.1 ? null : 350 + rnd() * 60, costs, includeImportVat: rnd() < 0.5 });
    const unweighed = lines.filter((l) => !(l.weight_kg > 0)).length;
    for (const c of r.costs) {
      assert.equal(sumShares(r, c.id), c.amount_amd, `run ${run}: cost ${c.id} (${c.used}) shares add up`);
      assert.equal(c.partial_fallback, c.used === "weight" && unweighed < lines.length ? unweighed : 0, `run ${run}: partial_fallback counts the unweighed lines`);
      // an unweighed line with value never gets 0 of a by-weight cost big enough to share
      if (c.partial_fallback && c.amount_amd >= 1e6) for (const [i, l] of lines.entries()) if (!(l.weight_kg > 0) && l.qty * l.cost_usd > 1) assert.ok(r.lines[i].shares[c.id] > 0, `run ${run}: unweighed line ${i} shares`);
      for (const l of r.lines) assert.ok(Number.isInteger(l.shares[c.id]) && l.shares[c.id] >= 0, `run ${run}: a whole, non-negative share`);
    }
    assert.equal(r.totals.extra_amd + r.totals.excluded_amd, r.costs.reduce((a, c) => a + c.amount_amd, 0), `run ${run}: totals`);
  }
});
