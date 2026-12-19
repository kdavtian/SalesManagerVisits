// Overhead items measured from the cash ledger (plan step B5; server/src/products/overheadMeasure.js): the maths on a small ledger built by
// hand, with every expected value worked out by hand below. The window, the commission taken out of payroll (from Payroll, or at the
// cost model's rates), the 25 % rule, frozen items, items that are not mapped, and "not enough data". All figures are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { CHANGE_LIMIT, addMonths, commissionByMonth, decideItems, measureOverhead, rejectedKey, relativeChange, windowFor } from "../src/products/overheadMeasure.js";
import { defaultCostModel, setChannelCommissionKinds } from "../../client/public/js/costModel.js";

test("window: the 12 full calendar months before today's month", () => {
  assert.deepEqual(windowFor("2027-01-01"), {
    from: "2026-01-01",
    to: "2026-12-31",
    months: ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"],
  });
  const march = windowFor("2026-03-17");
  assert.equal(march.from, "2025-03-01");
  assert.equal(march.to, "2026-02-28", "February's last day");
  assert.equal(windowFor("2028-03-01").to, "2028-02-29", "a leap year");
  assert.equal(march.months.length, 12);
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2026-01", -1), "2025-12");
});

const W = windowFor("2027-01-01");
const each = (v) => Object.fromEntries(W.months.map((m) => [m, v]));

test("commission per month: the app's Payroll where it holds one, else the model's rates on the month's sales by direction", () => {
  setChannelCommissionKinds({}); // the built-in rule: SM = director + rep, KF / CAS none, any other = director only
  const model = defaultCostModel(); // commDirector 2 %, commRep 2 %
  const payroll = Object.fromEntries(W.months.slice(0, 6).map((m) => [m, 100000]));
  const salesByChannel = each([
    { channel: "SM YVN", amd: 6000000 }, // 4 % = 240,000
    { channel: "CVO", amd: 3000000 }, //   2 % =  60,000
    { channel: "KF", amd: 1000000 }, //    0 % =       0
  ]);
  const c = commissionByMonth(W.months, { payroll, salesByChannel, model });
  assert.deepEqual(c["2026-01"], { source: "payroll", amd: 100000 });
  assert.deepEqual(c["2026-06"], { source: "payroll", amd: 100000 });
  assert.deepEqual(c["2026-07"], { source: "rates", amd: 300000 });
  assert.deepEqual(c["2026-12"], { source: "rates", amd: 300000 });
  // a Payroll month with no commission (0) is still the app's record: not replaced by the rates
  assert.deepEqual(commissionByMonth(["2026-01"], { payroll: { "2026-01": 0 }, salesByChannel, model })["2026-01"], { source: "payroll", amd: 0 });
  // no Payroll at all: every month at the rates; a line without a direction takes the dearest case (director + rep)
  const none = commissionByMonth(["2026-03"], { payroll: {}, salesByChannel: { "2026-03": [{ channel: "", amd: 1000000 }] }, model });
  assert.deepEqual(none["2026-03"], { source: "rates", amd: 40000 });
});

// The hand-built ledger: every month 10,000,000 AMD of sales and 3,000 litres (120,000,000 AMD and 36,000 L in the 12 months).
const RULES = new Map([
  ["payroll", { categories: ["salary"], subtract_commission: true, frozen: false }],
  ["payroll_tax", { categories: [], subtract_commission: false, frozen: false }],
  ["office", { categories: ["office", "other"], subtract_commission: false, frozen: false }],
  ["marketing", { categories: ["marketing"], subtract_commission: false, frozen: false }],
  ["finance", { categories: ["interest"], subtract_commission: false, frozen: false }],
  ["fuel", { categories: ["fuel"], subtract_commission: false, frozen: false }],
  ["maintenance", { categories: ["maintenance"], subtract_commission: false, frozen: true }],
]);
const RESOLVED = new Map([
  ["payroll", [{ name: "salary", id: 1 }]],
  ["office", [{ name: "office", id: 2 }, { name: "other", id: 3 }]],
  ["marketing", [{ name: "marketing", id: 4 }]],
  ["finance", [{ name: "interest", id: null }]], // not in this ledger
  ["fuel", [{ name: "fuel", id: 5 }]],
  ["maintenance", [{ name: "maintenance", id: 6 }]],
]);
const SPEND = {
  payroll: each(1200000), //   14,400,000
  office: each(400000), //      4,800,000 (office + other together)
  marketing: each(100000), //   1,200,000
  fuel: each(90000), //         1,080,000
  maintenance: each(20000), //    240,000
};
// commission: Jan-Jun 100,000 from Payroll, Jul-Dec 300,000 at the rates = 600,000 + 1,800,000 = 2,400,000
const COMMISSION = Object.fromEntries(W.months.map((m, i) => [m, i < 6 ? { source: "payroll", amd: 100000 } : { source: "rates", amd: 300000 }]));
const input = (over = {}) => ({
  months: W.months,
  items: defaultCostModel().items,
  rules: RULES,
  resolved: RESOLVED,
  spend: SPEND,
  sales: each(10000000),
  liters: each(3000),
  ledgerMonths: W.months,
  commission: COMMISSION,
  ...over,
});

test("measurement: spend / sales x 100 for % items, spend / litres for per-litre items, payroll without the commissions paid", () => {
  const r = measureOverhead(input());
  assert.equal(r.enough, true);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.totals, { sales_amd: 120000000, liters: 36000, months_with_sales: 12, months_with_ledger: 12 });
  // payroll: (14,400,000 - 2,400,000) / 120,000,000 x 100 = 10 %
  assert.equal(r.items.payroll.spend_amd, 14400000);
  assert.equal(r.items.payroll.commission_amd, 2400000);
  assert.deepEqual(r.items.payroll.commission_months, { payroll: 6, rates: 6 });
  assert.equal(r.items.payroll.net_amd, 12000000);
  assert.equal(r.items.payroll.value, 10);
  // office + other: 4,800,000 / 120,000,000 x 100 = 4 %; no commission line on an item that does not subtract it
  assert.equal(r.items.office.value, 4);
  assert.equal(r.items.office.commission_amd, undefined);
  // marketing: 1,200,000 / 120,000,000 x 100 = 1 %
  assert.equal(r.items.marketing.value, 1);
  // fuel: 1,080,000 / 36,000 L = 30 AMD per litre; maintenance 240,000 / 36,000 = 6.666... -> 6.67
  assert.equal(r.items.fuel.value, 30);
  assert.equal(r.items.fuel.base, 36000);
  assert.equal(r.items.maintenance.value, 6.67);
  // a category the ledger does not have: not measured
  assert.equal(r.items.finance.problem, "no_category");
  assert.equal(r.items.finance.value, null);
  // items without categories are not measured at all
  assert.equal(r.items.payroll_tax, undefined);
  assert.equal(r.items.ecology_fee, undefined);
  assert.equal(r.items.vehicle_dep, undefined);
});

test("the 25 % rule: within 25 % applies, more waits for a confirmation; exactly 25 % applies; frozen and manual items never change", () => {
  assert.equal(CHANGE_LIMIT, 0.25);
  assert.equal(relativeChange(4, 5), 0.25);
  assert.equal(relativeChange(4, 3), 0.25);
  assert.ok(relativeChange(4, 5.01) > 0.25);
  assert.equal(relativeChange(0, 0), 0);
  assert.equal(relativeChange(0, 1), Infinity);

  const measurement = measureOverhead(input());
  const items = defaultCostModel().items; // payroll 8.22, office 4.61, marketing 2.46, fuel 34.26, maintenance 6.57 ...
  const d = decideItems({ items, rules: RULES, measurement });
  // payroll 8.22 -> 10: +21.7 %   office 4.61 -> 4: -13.2 %   fuel 34.26 -> 30: -12.4 %
  assert.equal(d.payroll.action, "apply");
  assert.equal(d.payroll.measured, 10);
  assert.equal(d.office.action, "apply");
  assert.equal(d.fuel.action, "apply");
  // marketing 2.46 -> 1: -59.3 %: waits
  assert.equal(d.marketing.action, "pending");
  assert.equal(d.marketing.change, 0.5935);
  // maintenance is frozen: measured (6.67) and shown, never changed
  assert.deepEqual(d.maintenance, { action: "frozen", current: 6.57, measured: 6.67 });
  assert.equal(d.finance.action, "no_category");
  for (const id of ["payroll_tax", "ecology_fee", "vehicle_dep"]) assert.equal(d[id].action, "manual");

  // the boundary through decideItems: current 8 -> measured 10 is exactly +25 %: applies; current 7.99 -> 10 is +25.2 %: waits
  const at = (value) => decideItems({ items: items.map((i) => (i.id === "payroll" ? { ...i, value } : i)), rules: RULES, measurement }).payroll.action;
  assert.equal(at(8), "apply");
  assert.equal(at(7.99), "pending");
  assert.equal(at(10), "unchanged");
  assert.equal(at(0), "pending", "from 0 to anything waits");
});

test("not enough data: a month without a ledger row or without sales, or no litres, applies nothing (frozen stays frozen)", () => {
  const items = defaultCostModel().items;
  const short = measureOverhead(input({ ledgerMonths: W.months.slice(1) }));
  assert.equal(short.enough, false);
  assert.deepEqual(short.reasons, ["ledger_months"]);
  assert.equal(short.totals.months_with_ledger, 11);
  const d = decideItems({ items, rules: RULES, measurement: short });
  for (const id of ["payroll", "office", "marketing", "fuel"]) assert.equal(d[id].action, "not_enough_data", id);
  assert.equal(d.maintenance.action, "frozen");
  assert.equal(d.payroll_tax.action, "manual");

  const noSalesMonth = measureOverhead(input({ sales: { ...each(10000000), "2026-04": 0 } }));
  assert.deepEqual(noSalesMonth.reasons, ["sales_months"]);
  const nothing = measureOverhead(input({ sales: {}, liters: {} }));
  assert.equal(nothing.enough, false);
  assert.deepEqual(nothing.reasons, ["sales_months", "no_sales", "no_liters"]);
  assert.equal(nothing.items.payroll.problem, "no_base");
});

test("commissions larger than the salaries: not measured (never a negative cost)", () => {
  const r = measureOverhead(input({ spend: { ...SPEND, payroll: each(100000) } }));
  assert.equal(r.items.payroll.net_amd, 1200000 - 2400000);
  assert.equal(r.items.payroll.problem, "negative");
  assert.equal(r.items.payroll.value, null);
  assert.equal(decideItems({ items: defaultCostModel().items, rules: RULES, measurement: r }).payroll.action, "problem");
});

test("dollar rows without a rate: the item waits for a person even within 25 %; the count is kept on the item", () => {
  const items = defaultCostModel().items;
  const measurement = measureOverhead(input({ fxMissing: { office: 3 } }));
  assert.equal(measurement.items.office.fx_missing_rows, 3);
  assert.equal(measurement.items.payroll.fx_missing_rows, 0);
  const d = decideItems({ items, rules: RULES, measurement });
  // office 4.61 -> 4 is -13.2 %: would apply; 3 dollar rows have no rate: waits, and says why
  assert.equal(d.office.action, "pending");
  assert.equal(d.office.why, "fx_missing");
  assert.equal(d.payroll.action, "apply", "an item without such rows is not touched");
  // more than 25 % anyway: pending, no extra reason
  assert.equal(decideItems({ items, rules: RULES, measurement: measureOverhead(input({ fxMissing: { marketing: 1 } })) }).marketing.why, undefined);
});

test("a value rejected for this window is neither proposed nor applied again; another value is", () => {
  const items = defaultCostModel().items;
  const measurement = measureOverhead(input());
  assert.equal(rejectedKey("marketing", 1), "marketing|1");
  assert.equal(rejectedKey("fuel", 30.004), "fuel|30");
  const d = decideItems({ items, rules: RULES, measurement, rejected: new Set([rejectedKey("marketing", 1), rejectedKey("payroll", 10), rejectedKey("office", 3.9)]) });
  assert.equal(d.marketing.action, "rejected", "the proposal 2.46 -> 1 was rejected: not proposed again");
  assert.equal(d.payroll.action, "rejected", "the same value is not applied either");
  assert.equal(d.office.action, "apply", "another value (4, not 3.9) is decided as usual");
});
