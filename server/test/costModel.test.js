import test from "node:test";
import assert from "node:assert/strict";
import { landingCost, netCost, priceForNetMargin, litersOfUnit, productLiters, commissionPct, brandKey, normalizeCostModel, costModelChanges, costModelPatch, applyTrial, trialAfterEdit, pruneTrial, defaultCostModel, COST_MODEL_FIELDS, COST_RATES_DEFAULT, DEFAULT_COST_ITEMS } from "../../client/public/js/costModel.js";
import { displayNetCost, shownNetCost } from "../src/orders/discountPolicy.js";
import { createRevalidatingCache } from "../../client/public/js/costModelCache.js";

// The owner's defaults since 1.359.0 are the market USD rate (366) and the VAT-payer method; the workbook's own numbers
// (rate 377.5, "VAT tax" on the margin) are reproduced by passing WB.
const WB = { ...COST_RATES_DEFAULT, rate: 377.5, vatMode: "workbook" };

test("defaults: market rate 366 and the VAT-payer method (owner, 2026-10-18)", () => {
  assert.equal(COST_RATES_DEFAULT.rate, 366);
  assert.equal(COST_RATES_DEFAULT.vatMode, "payer");
  assert.equal(netCost({ landing: 14033, price: 31000, liters: 4 }).mode, "payer");
});

// Workbook 2.1.0 rows (Castrol, per ITEM): the defaults reproduce its Landing Cost AMD.
test("landing cost reproduces the workbook (Edge Professional EC 0w20: 1 L = 3,862, 4 L = 14,033)", () => {
  assert.equal(Math.round(landingCost({ brand: "Castrol", size: 1, items: 12, packKg: 10.08, packCostUsd: 74.52 }, WB).amd), 3862);
  assert.equal(Math.round(landingCost({ brand: "Castrol", size: 4, items: 4, packKg: 13.48, packCostUsd: 87.56 }, WB).amd), 14033);
});

test("an empty pack gives zero, never NaN", () => {
  const l = landingCost({ brand: "Other", size: 0, items: 0, packKg: 0, packCostUsd: 0 });
  assert.equal(l.amd, 0);
});

test("net cost = landing + commission + overhead items + 20 % VAT tax + 18 % profit tax, per pack", () => {
  const n = netCost({ landing: 14033, price: 31000, liters: 4 }, WB);
  const margin = 31000 - 14033;
  assert.equal(n.commissionPct, 4); // no channel = dearest case: director 2 % + rep 2 %
  assert.ok(Math.abs(n.commission - 1240) < 0.01);
  assert.ok(Math.abs(n.vatTax - 0.2 * margin) < 0.01);
  assert.ok(Math.abs(n.ptax - 0.18 * (margin - 0.2 * margin)) < 0.01);
  // overhead: 17.49 % of the price plus 49.9 AMD per litre (the cash-ledger items replace the old flat 790 AMD/L)
  const pct = DEFAULT_COST_ITEMS.filter((i) => i.kind === "pct").reduce((a, i) => a + i.value, 0);
  const perL = DEFAULT_COST_ITEMS.filter((i) => i.kind === "liter").reduce((a, i) => a + i.value, 0);
  assert.ok(Math.abs(pct - 17.49) < 0.001);
  assert.ok(Math.abs(perL - 49.9) < 0.001);
  assert.ok(Math.abs(n.overhead - (31000 * 0.1749 + 4 * 49.9)) < 0.01);
  assert.ok(Math.abs(n.net - (14033 + n.commission + n.overhead + n.vatTax + n.ptax)) < 0.01);
  assert.ok(n.netMargin > 0.12 && n.netMargin < 0.16, String(n.netMargin));
});

test("commission by channel: SM 4 %, CVO/PCO/OEM 2 %, KF and CAS 0 %, no channel = 4 %", () => {
  assert.equal(commissionPct("SM YVN"), 4);
  assert.equal(commissionPct("SM Shirak"), 4);
  assert.equal(commissionPct("SM CAS"), 4); // a sales manager's channel, not the CAS garages
  assert.equal(commissionPct("CVO"), 2);
  assert.equal(commissionPct("PCO"), 2);
  assert.equal(commissionPct("OEM"), 2);
  assert.equal(commissionPct("KF"), 0);
  assert.equal(commissionPct("CAS"), 0);
  assert.equal(commissionPct(null), 4);
  const sm = netCost({ landing: 14033, price: 31000, liters: 4 }, WB, { channel: "SM YVN" });
  const cas = netCost({ landing: 14033, price: 31000, liters: 4 }, WB, { channel: "CAS" });
  assert.ok(Math.abs(sm.net - cas.net - 1240) < 0.01);
});

test("freight and legal transport are per factory: Royal and Lotos differ from Castrol, Orlen = Lotos", () => {
  const pack = { size: 1, items: 12, packKg: 10.2, packCostUsd: 40 };
  const castrol = landingCost({ brand: "Castrol", ...pack });
  const royal = landingCost({ brand: "Royal", ...pack });
  const lotos = landingCost({ brand: "Lotos", ...pack });
  const orlen = landingCost({ brand: "Orlen", ...pack });
  assert.ok(royal.tReal > castrol.tReal && lotos.tReal > castrol.tReal);
  assert.ok(Math.abs(royal.tReal / (10.2 / 12) - 0.4) < 1e-9);
  assert.ok(Math.abs(lotos.tReal / (10.2 / 12) - 0.325) < 1e-9);
  assert.equal(orlen.amd, lotos.amd);
  assert.equal(brandKey("royal"), "Royal");
  assert.equal(brandKey("Mobil"), "Other");
});

test("without the overhead items the net cost is lower by exactly those items", () => {
  const a = netCost({ landing: 14033, price: 31000, liters: 4 }, WB);
  const b = netCost({ landing: 14033, price: 31000, liters: 4 }, WB, { withFixed: false });
  assert.ok(Math.abs(a.net - b.net - a.overhead) < 0.01);
  assert.equal(b.overhead, 0);
});

test("a custom per-pack and per-litre cost is added to the net cost; a switched-off item is not", () => {
  const items = [
    ...DEFAULT_COST_ITEMS.map((i) => ({ ...i, on: false })),
    { id: "c1", label: "Warehouse rent", kind: "liter", value: 20, on: true, custom: true },
    { id: "c2", label: "Pallet", kind: "pack", value: 500, on: true, custom: true },
  ];
  const n = netCost({ landing: 10000, price: 20000, liters: 4 }, { ...COST_RATES_DEFAULT, items }, { channel: "KF" });
  assert.equal(n.overhead, 4 * 20 + 500);
  assert.equal(n.items.length, 2);
});

test("VAT-payer method: import VAT is credited, profit tax is on the real profit", () => {
  const rates = { ...COST_RATES_DEFAULT, vatMode: "payer" };
  const n = netCost({ landing: 14033, price: 31000, liters: 4 }, rates, { vatIn: 2000, channel: "SM YVN" });
  const revenueEx = 31000 / 1.2;
  assert.ok(Math.abs(n.vatTax - (31000 - revenueEx - 2000)) < 0.01); // VAT to the state after the credit
  const profitBeforeTax = revenueEx - (14033 - 2000) - n.commission - n.overhead;
  assert.ok(Math.abs(n.ptax - 0.18 * profitBeforeTax) < 0.01);
  assert.ok(Math.abs(n.net - (14033 + n.commission + n.overhead + n.vatTax + n.ptax)) < 0.01);
  // with a loss there is no profit tax
  const loss = netCost({ landing: 14033, price: 15000, liters: 4 }, rates, { vatIn: 2000 });
  assert.equal(loss.ptax, 0);
  // the payer method is kinder than the workbook's double counting of VAT
  const wb = netCost({ landing: 14033, price: 31000, liters: 4 }, WB, { channel: "SM YVN" });
  assert.ok(n.net < wb.net);
});

test("price for a target net margin round-trips (both methods, every channel kind, above and below landing cost)", () => {
  for (const vatMode of ["workbook", "payer"]) {
    for (const channel of [null, "CVO", "KF"]) {
      for (const [landing, liters, target] of [[14033, 4, 10], [14033, 4, 0], [3862, 1, 25], [8000, 1, -5], [500, 0.5, 30]]) {
        const rates = { ...COST_RATES_DEFAULT, vatMode };
        const p = priceForNetMargin({ landing, liters }, target, rates, { channel });
        assert.ok(p > 0, `${vatMode} ${channel} ${landing}/${target}`);
        const back = netCost({ landing, price: p, liters }, rates, { channel }).netMargin * 100;
        assert.ok(Math.abs(back - target) < 0.01, `${vatMode} ${channel} ${landing} ${target} -> ${p} -> ${back}`);
      }
    }
  }
});

test("an impossible target gives null", () => {
  assert.equal(priceForNetMargin({ landing: 1000, liters: 1 }, 95), null);
});

test("stored values are merged into a complete model; unknown keys and broken items are ignored", () => {
  const merged = normalizeCostModel({ rate: 366, tCastrol: 9, mgr: 9, fixedPerL: 1, vatMode: "payer", items: [{ id: "office", value: 5, on: false }, { id: "x1", label: "Parking", kind: "pack", value: 100, custom: true, on: true }, { id: "bad", label: "z", kind: "nope", value: 1, custom: true }] });
  assert.equal(merged.rate, 366);
  assert.equal(merged.tLegalCastrol, COST_RATES_DEFAULT.tLegalCastrol);
  assert.equal(merged.vatMode, "payer");
  assert.equal(merged.items.find((i) => i.id === "office").value, 5);
  assert.equal(merged.items.find((i) => i.id === "office").on, false);
  assert.equal(merged.items.find((i) => i.id === "payroll").value, 8.22);
  assert.equal(merged.items.filter((i) => i.custom).length, 1);
  assert.equal(normalizeCostModel(null).rate, 366);
  assert.equal(normalizeCostModel(null).vatMode, "payer");
  // nothing stored = exactly the built-in model, and every rate has a range
  assert.deepEqual(normalizeCostModel({}), defaultCostModel());
  assert.deepEqual(Object.keys(COST_MODEL_FIELDS).sort(), Object.keys(COST_RATES_DEFAULT).filter((k) => k !== "vatMode").sort());
  for (const [key, [min, max]] of Object.entries(COST_MODEL_FIELDS)) assert.ok(COST_RATES_DEFAULT[key] >= min && COST_RATES_DEFAULT[key] <= max, key);
  // a value that is not a number never replaces a rate
  assert.equal(normalizeCostModel({ customs: "abc", eco: null, vat: true, ptax: "" }).customs, 5);
  assert.equal(normalizeCostModel({ vat: true }).vat, 20);
});

test("what differs between two models: rates, the method, overhead items by id; the patch carries only that", () => {
  const company = defaultCostModel();
  assert.deepEqual(costModelChanges(company, defaultCostModel()), []);
  const trial = { ...company, customs: 10, vatMode: "workbook", items: [...company.items.map((i) => (i.id === "office" ? { ...i, value: 5 } : i)), { id: "c1", label: "Parking", kind: "pack", value: 100, on: true, custom: true }] };
  const changes = costModelChanges(company, trial);
  assert.deepEqual(changes.map((c) => c.key), ["customs", "vatMode", "items.office", "items.c1"]);
  assert.deepEqual(changes[0], { key: "customs", old: 5, new: 10 });
  assert.equal(changes[2].old.value, 4.61);
  assert.equal(changes[2].new.value, 5);
  assert.equal(changes[3].old, null);
  const patch = costModelPatch(company, trial);
  assert.deepEqual(Object.keys(patch).sort(), ["customs", "items", "vatMode"]);
  assert.equal(patch.items.length, 10);
  // a rate typed again as it is shown (6 decimals) is no change
  assert.deepEqual(costModelChanges(company, { ...company, tLegalCastrol: 0.216272 }), []);
});

test("litersOfUnit counts only a number followed by a litre marker; productLiters prefers the size field", () => {
  const table = [
    ["4L", 4], ["4 L", 4], ["4l", 4], ["0.5L", 0.5], ["0,5L", 0.5], ["0,5 l", 0.5], ["208 L", 208], ["208L drum", 208], ["20 ltr", 20], ["1 litre", 1],
    ["5 litres", 5], ["1 liter", 1], ["60 liters", 60], ["4 լ", 4], ["4լ", 4], ["1 լիտր", 1], ["4 л", 4], ["500 ml", 0.5], ["250 մլ", 0.25],
    ["4x1L", 4], ["12 × 0,5 L", 6], ["12x500ml", 6],
    // no litre marker: nothing about litres (before B2 parseFloat read the leading number: "12 pcs" was a 12-litre pack)
    ["pcs", 0], ["12 pcs", 0], ["1 pc", 0], ["5 kg", 0], ["0.4kg", 0], ["set", 0], ["2 sets", 0], ["1 lb", 0], ["10 lbs", 0], ["box", 0], ["L", 0], ["4", 0],
    ["2 x 4", 0], ["0L", 0], ["հատ", 0], ["12 հատ", 0], ["шт", 0], ["", 0], [null, 0], [undefined, 0],
  ];
  for (const [unit, liters] of table) assert.equal(litersOfUnit(unit), liters, JSON.stringify(unit));
  assert.equal(productLiters({ unit: "pcs", size_l: 4 }), 4);
  assert.equal(productLiters({ unit: "4L", size_l: "1.00" }), 1, "the size field wins (a numeric comes back as text)");
  assert.equal(productLiters({ unit: "4L", size_l: null }), 4);
  assert.equal(productLiters({ unit: "4L", size_l: 0 }), 4);
  assert.equal(productLiters({ unit: "pcs" }), 0);
  assert.equal(productLiters(null), 0);
});
test("litersOfUnit reads 4L, 0.5L, 208 L", () => {
  assert.equal(litersOfUnit("4L"), 4);
  assert.equal(litersOfUnit("0.5L"), 0.5);
  assert.equal(litersOfUnit("208 L"), 208);
  assert.equal(litersOfUnit("pcs"), 0);
});

test("the net cost shown for a product is per pack at the silver price (workbook value is not used)", () => {
  const row = { landing_cost_amd: 14033, net_cost_amd: 28170, unit: "4L", silver_price_amd: 31000, bronze_price_amd: 35000 };
  assert.ok(Math.abs(displayNetCost(row, COST_RATES_DEFAULT) - netCost({ landing: 14033, price: 31000, liters: 4 }).net) < 0.01);
  // no silver -> bronze; no landing -> unknown, the workbook value is not used either (plan step C5)
  assert.ok(Math.abs(displayNetCost({ ...row, silver_price_amd: null }, COST_RATES_DEFAULT) - netCost({ landing: 14033, price: 35000, liters: 4 }).net) < 0.01);
  assert.equal(displayNetCost({ net_cost_amd: 800, unit: "1L", silver_price_amd: 900 }, COST_RATES_DEFAULT), 0);
  assert.equal(shownNetCost({ net_cost_amd: 800, unit: "1L", silver_price_amd: 900 }, COST_RATES_DEFAULT), null);
});

// ---- trial values: the set of values the person changed, never a snapshot (plan step B1, review 2026-12-17) ----------------------------
test("a trial is only what the person changed: after somebody else's save it is laid over THEIR values and the save sends only the own change", () => {
  const start = defaultCostModel();
  // B types a USD rate of 370
  let trial = trialAfterEdit(start, {}, { ...start, rate: 370 });
  assert.deepEqual(trial, { rate: 370 });
  // A saved customs 5 -> 7 meanwhile; B's screen reads the company values again
  const company = normalizeCostModel({ customs: 7 });
  trial = pruneTrial(company, trial);
  const shown = applyTrial(company, trial);
  assert.equal(shown.customs, 7, "the other person's value shows");
  assert.equal(shown.rate, 370, "the own trial is kept");
  assert.deepEqual(costModelPatch(company, shown), { rate: 370 }, "the save cannot put customs back to 5");
  assert.deepEqual(costModelChanges(company, shown).map((c) => c.key), ["rate"]);
  // the other person saved the very value B was trying: nothing is left to save
  const same = normalizeCostModel({ customs: 7, rate: 370 });
  assert.deepEqual(pruneTrial(same, trial), {});
  assert.deepEqual(costModelPatch(same, applyTrial(same, trial)), {});
});

test("a number typed before the company values arrive (slow network) does not turn the built-in values into the trial", () => {
  // the calculator opened on the built-in values; the editor types one number before the first answer
  const builtIn = defaultCostModel();
  const trial = trialAfterEdit(builtIn, {}, { ...builtIn, commRep: 3 });
  assert.deepEqual(trial, { commRep: 3 });
  // the company values arrive: many differ from the built-in ones
  const company = normalizeCostModel({
    rate: 372.5, customs: 7, excise: 700, vatMode: "workbook",
    items: [{ id: "office", value: 9, on: false }, { id: "c1", label: "Insurance", kind: "pack", value: 120 }],
  });
  const shown = applyTrial(company, pruneTrial(company, trial));
  assert.deepEqual(costModelChanges(company, shown), [{ key: "commRep", old: 2, new: 3 }]);
  assert.deepEqual(costModelPatch(company, shown), { commRep: 3 }, "a save would change one value, not reset the company to the built-in ones");
  assert.equal(shown.rate, 372.5);
  assert.equal(shown.vatMode, "workbook");
  assert.equal(shown.items.find((i) => i.id === "c1").value, 120);
});

test("trial values: one edit after another, an edit back to the company value, overhead items by id, the method", () => {
  const company = normalizeCostModel({ items: [{ id: "c1", label: "Insurance", kind: "pack", value: 120 }] });
  let trial = {};
  const edit = (change) => {
    trial = trialAfterEdit(company, trial, change(applyTrial(company, trial)));
    return applyTrial(company, trial);
  };
  edit((r) => ({ ...r, customs: 6 }));
  edit((r) => ({ ...r, vatMode: "workbook" }));
  let shown = edit((r) => ({ ...r, items: r.items.map((i) => (i.id === "office" ? { ...i, value: 5 } : i)) }));
  assert.deepEqual(Object.keys(trial).sort(), ["customs", "items.office", "vatMode"]);
  assert.equal(shown.items.find((i) => i.id === "office").value, 5);
  // typed back to the company's number: no longer a trial value
  edit((r) => ({ ...r, customs: 5 }));
  assert.deepEqual(Object.keys(trial).sort(), ["items.office", "vatMode"]);
  // an own item added, the company's own item removed and one switched off
  shown = edit((r) => ({ ...r, items: [...r.items.filter((i) => i.id !== "c1"), { id: "c2", label: "Rent", kind: "pct", value: 1.5, on: true, custom: true }] }));
  assert.equal(shown.items.some((i) => i.id === "c1"), false);
  assert.equal(shown.items.find((i) => i.id === "c2").value, 1.5);
  assert.equal(trial["items.c1"], null);
  shown = edit((r) => ({ ...r, items: r.items.map((i) => (i.id === "fuel" ? { ...i, on: false } : i)) }));
  assert.equal(shown.items.find((i) => i.id === "fuel").on, false);
  // somebody else changed another item and a rate: both show under the trial, and the patch's item list keeps their item value
  const later = normalizeCostModel({ eco: 3, items: [{ id: "c1", label: "Insurance", kind: "pack", value: 120 }, { id: "marketing", value: 4 }] });
  const after = applyTrial(later, pruneTrial(later, trial));
  assert.equal(after.eco, 3);
  assert.equal(after.items.find((i) => i.id === "marketing").value, 4);
  assert.equal(after.items.find((i) => i.id === "office").value, 5);
  const patch = costModelPatch(later, after);
  assert.deepEqual(Object.keys(patch).sort(), ["items", "vatMode"]);
  assert.equal(patch.items.find((i) => i.id === "marketing").value, 4);
  // names every object has are not rates
  assert.deepEqual(costModelChanges(company, applyTrial(company, { constructor: 5, toString: 1, __proto__: 2 })), []);
  // nothing tried = the company values themselves
  assert.deepEqual(applyTrial(company, {}), company);
  assert.deepEqual(applyTrial(company, null), company);
});

test("one hand-computed pack: landing cost and net cost (both methods) match numbers worked out on paper", () => {
  // made-up round rates so every step can be checked by hand
  const rates = { ...defaultCostModel(), rate: 400, tLegalRoyal: 0.5, tRealRoyal: 0.25, eco: 2, customs: 5, excise: 800, vat: 20, handling: 0.02, otherUsd: 0.1, commDirector: 2, commRep: 2, ptax: 18, vatTax: 20,
    items: [{ id: "a", label: "A", kind: "pct", value: 5, on: true, custom: true }, { id: "b", label: "B", kind: "liter", value: 10, on: true, custom: true }] };
  // a pack of 4 bottles of 5 L, 16 kg, 40 USD: per bottle 4 kg and 10 USD.
  //   declared freight 4 x 0.5 = 2; paid freight 4 x 0.25 = 1; ecology 2 % of 12 = 0.24; customs 5 % of 12 = 0.6; excise 4 x 800 / 400 = 8;
  //   import VAT 20 % of (10 + 2 + 0.6 + 8) = 4.12; clearance 5 x 0.02 = 0.1; other 0.1  ->  26.16 USD = 10,464 AMD
  const l = landingCost({ brand: "Royal", size: 5, items: 4, packKg: 16, packCostUsd: 40 }, rates);
  assert.ok(Math.abs(l.usd - 26.16) < 1e-9);
  assert.ok(Math.abs(l.amd - 10464) < 1e-6);
  assert.ok(Math.abs(l.vat - 4.12) < 1e-9);
  // sold at 18,000 with no channel (4 % commission = 720), overhead 5 % of the price = 900 + 10 AMD x 5 L = 50:
  //   VAT payer: VAT to the state 18,000 - 15,000 - import VAT 1,648 = 1,352; profit tax 18 % of (15,000 - 8,816 - 720 - 950) = 812.52
  //   -> 10,464 + 720 + 950 + 1,352 + 812.52 = 14,298.52
  const payer = netCost({ landing: 10464, price: 18000, liters: 5 }, { ...rates, vatMode: "payer" }, { vatIn: 1648 });
  assert.ok(Math.abs(payer.net - 14298.52) < 1e-6, String(payer.net));
  //   workbook: margin 7,536; "VAT tax" 20 % = 1,507.2; profit tax 18 % of 6,028.8 = 1,085.184 -> 14,726.384
  const workbook = netCost({ landing: 10464, price: 18000, liters: 5 }, { ...rates, vatMode: "workbook" });
  assert.ok(Math.abs(workbook.net - 14726.384) < 1e-6, String(workbook.net));
});

// ---- how the phone keeps the company values fresh (costModelCache.js) ------------------------------------------------------------------
test("the company values are read again when a screen opens: one request at a time, not more often than every 15 s, a change is announced", async () => {
  let clock = 1_000_000;
  let server = { version: 1, customs: 5 };
  let calls = 0;
  let offline = false;
  const announced = [];
  const gates = [];
  let gated = false;
  const cache = createRevalidatingCache({
    now: () => clock,
    onChange: (v) => announced.push(v.version),
    async fetch() {
      calls += 1;
      const answer = { ...server };
      if (gated) await new Promise((resolve) => gates.push(resolve));
      return { value: answer, offline };
    },
  });
  assert.equal(cache.value, null);
  // first open: one request, even when three screens ask at once
  gated = true;
  const three = [cache.load(), cache.load(), cache.load({ fresh: true })];
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  gates.shift()();
  gated = false;
  assert.deepEqual((await Promise.all(three)).map((v) => v.version), [1, 1, 1]);
  assert.deepEqual(announced, [], "the first answer is not a change");
  // opened again within 15 s: the copy answers, no request
  clock += 14_000;
  assert.equal((await cache.load()).version, 1);
  assert.equal(calls, 1);
  // another device saved; a screen opened after 15 s reads again and the open screens are told
  server = { version: 2, customs: 7 };
  clock += 2_000;
  assert.equal((await cache.load()).customs, 7);
  assert.equal(calls, 2);
  assert.deepEqual(announced, [2]);
  // nothing changed on the server: read again, nobody is told
  clock += 16_000;
  await cache.load();
  assert.equal(calls, 3);
  assert.deepEqual(announced, [2]);
  // "fresh" asks in any case (the Cost model editor, the reload after a refused save)
  await cache.load({ fresh: true });
  assert.equal(calls, 4);
  // an answer from the offline copy is used but stays stale: the very next open asks again, however soon
  offline = true;
  await cache.load({ fresh: true });
  assert.equal(calls, 5);
  assert.equal(cache.stale, true);
  offline = false;
  server = { version: 3, customs: 8 };
  assert.equal((await cache.load()).version, 3);
  assert.equal(calls, 6);
  assert.equal(cache.stale, false);
  assert.deepEqual(announced, [2, 3]);
  // a setting changed on this phone marks the copy stale; the answer of an own save is the current value at once
  cache.markStale();
  await cache.load();
  assert.equal(calls, 7);
  cache.set({ version: 4, customs: 9 });
  assert.equal((await cache.load()).version, 4);
  assert.equal(calls, 7);
  // a failed request leaves the copy as it was and the next open tries again
  const failing = createRevalidatingCache({ now: () => clock, fetch: async () => { throw new Error("no network"); } });
  await assert.rejects(failing.load(), /no network/);
  await assert.rejects(failing.load(), /no network/);
  assert.equal(failing.value, null);
});
