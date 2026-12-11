// ERP sync payload transforms (server/src/erp/erpTransform.js) -- what the
// bot's JSON push gets validated/normalized into before the bulk insert.
// See docs/erp-sync-contract.md for the wire format these mirror.
import test from "node:test";
import assert from "node:assert/strict";
import {
  isPlainObject,
  isFiniteOrNull,
  isPlainArray,
  normalizeErpText,
  normalizeErpUnitKey,
  transformErpCustomers,
  transformErpOrderLines,
  transformErpCashflowLines,
  transformErpSalesPerformance,
  transformErpProducts,
  transformErpBrandVolume,
} from "../src/erp/erpTransform.js";

// --- helpers ---------------------------------------------------------------

test("isPlainObject: true for plain objects, false for arrays/null/primitives", () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject("x"), false);
  assert.equal(isPlainObject(5), false);
});

test("isFiniteOrNull: passes through finite numbers, nulls everything else", () => {
  assert.equal(isFiniteOrNull(5), 5);
  assert.equal(isFiniteOrNull(0), 0);
  assert.equal(isFiniteOrNull(NaN), null);
  assert.equal(isFiniteOrNull(Infinity), null);
  assert.equal(isFiniteOrNull(undefined), null);
  assert.equal(isFiniteOrNull("5"), null, "a numeric string is not itself finite-typed");
});

test("isPlainArray: passes arrays through, defaults anything else to []", () => {
  assert.deepEqual(isPlainArray([1, 2]), [1, 2]);
  assert.deepEqual(isPlainArray(undefined), []);
  assert.deepEqual(isPlainArray(null), []);
  assert.deepEqual(isPlainArray({}), []);
});

// --- transformErpCustomers ---------------------------------------------------

test("transformErpCustomers: a well-formed entry maps every field", () => {
  const result = transformErpCustomers([
    {
      erp_customer_id: 12345,
      customer_name: "Acme Garage",
      assigned_sales_rep: "SM YVN",
      debt_amd: 150000,
      balance0_amd: 90000,
      last_payment_date: "2026-08-20",
      days_since_payment: 12,
      aging_bucket: "0-30",
      recent_orders: [{ id: 1 }],
    },
  ]);
  assert.deepEqual(result.erpIds, ["12345"], "erp_customer_id is coerced to string");
  assert.deepEqual(result.names, ["Acme Garage"]);
  assert.deepEqual(result.reps, ["SM YVN"]);
  assert.deepEqual(result.debts, [150000]);
  assert.deepEqual(result.balance0s, [90000]);
  assert.deepEqual(result.lastPayments, ["2026-08-20"]);
  assert.deepEqual(result.daysSince, [12]);
  assert.deepEqual(result.agingBuckets, ["0-30"]);
  assert.deepEqual(result.recentOrders, [JSON.stringify([{ id: 1 }])]);
});

test("transformErpCustomers: an entry without erp_customer_id is dropped entirely", () => {
  const result = transformErpCustomers([{ customer_name: "No ID" }, { erp_customer_id: "1", customer_name: "Has ID" }]);
  assert.equal(result.erpIds.length, 1);
  assert.equal(result.names[0], "Has ID");
});

test("transformErpCustomers: recent_orders is capped at 10 entries", () => {
  const orders = Array.from({ length: 15 }, (_, i) => ({ id: i }));
  const result = transformErpCustomers([{ erp_customer_id: "1", recent_orders: orders }]);
  assert.equal(JSON.parse(result.recentOrders[0]).length, 10);
});

test("transformErpCustomers: region/subregion are only collected when at least one is set", () => {
  const result = transformErpCustomers([
    { erp_customer_id: "1", region: "Yerevan" },
    { erp_customer_id: "2" },
    { erp_customer_id: "3", subregion: "Kentron" },
  ]);
  assert.deepEqual(result.regionErpIds, ["1", "3"]);
  assert.deepEqual(result.regions, ["Yerevan", null]);
  assert.deepEqual(result.subregions, [null, "Kentron"]);
});

test("transformErpCustomers: missing optional fields become null, not undefined/omitted", () => {
  const result = transformErpCustomers([{ erp_customer_id: "1" }]);
  assert.equal(result.names[0], null);
  assert.equal(result.reps[0], null);
  assert.equal(result.debts[0], null);
  assert.equal(result.balance0s[0], null);
  assert.equal(result.lastPayments[0], null);
  assert.equal(result.daysSince[0], null);
  assert.equal(result.agingBuckets[0], null);
  assert.deepEqual(JSON.parse(result.recentOrders[0]), []);
});

test("transformErpCustomers: a non-array input produces empty output rather than throwing", () => {
  const result = transformErpCustomers(undefined);
  assert.deepEqual(result.erpIds, []);
});

// --- transformErpOrderLines --------------------------------------------------

test("transformErpOrderLines: all three required fields present maps the line", () => {
  const result = transformErpOrderLines([
    { erp_customer_id: "1", order_id: "ORD-1", date: "2026-09-01", product_id: "P1", brand: "Castrol", product: "Edge 5W30", size_l: "4", qty: 4, unit_price_amd: 12000, revenue_amd: 48000 },
  ]);
  assert.deepEqual(result.lineErpIds, ["1"]);
  assert.deepEqual(result.lineOrderIds, ["ORD-1"]);
  assert.deepEqual(result.lineQtys, [4]);
  assert.deepEqual(result.lineRevenues, [48000]);
});

test("transformErpOrderLines: missing erp_customer_id, order_id, or date each drop the line", () => {
  const result = transformErpOrderLines([
    { order_id: "ORD-1", date: "2026-09-01" },
    { erp_customer_id: "1", date: "2026-09-01" },
    { erp_customer_id: "1", order_id: "ORD-1" },
    { erp_customer_id: "1", order_id: "ORD-1", date: "2026-09-01" },
  ]);
  assert.equal(result.lineErpIds.length, 1, "only the fully-populated line survives");
});

test("transformErpOrderLines: discount_amd is optional -- a finite value (either sign) passes through, an omitted one is null", () => {
  const result = transformErpOrderLines([
    { erp_customer_id: "1", order_id: "ORD-1", date: "2026-09-01", discount_amd: 2000 },
    { erp_customer_id: "1", order_id: "ORD-2", date: "2026-09-01", discount_amd: -1500 },
    { erp_customer_id: "1", order_id: "ORD-3", date: "2026-09-01" },
  ]);
  assert.deepEqual(result.lineDiscounts, [2000, -1500, null]);
});

// --- transformErpCashflowLines ------------------------------------------------

test("transformErpCashflowLines: a well-formed entry maps every field, sign preserved", () => {
  const result = transformErpCashflowLines([
    { erp_customer_id: "1", date: "2026-09-01", amount_amd: 48000 },
    { erp_customer_id: "1", date: "2026-09-05", amount_amd: -1500 },
  ]);
  assert.deepEqual(result.cashErpIds, ["1", "1"]);
  assert.deepEqual(result.cashDates, ["2026-09-01", "2026-09-05"]);
  assert.deepEqual(result.cashAmounts, [48000, -1500], "a negative (refund) amount passes through unchanged, not filtered out");
});

test("transformErpCashflowLines: missing erp_customer_id or date drops the line", () => {
  const result = transformErpCashflowLines([
    { date: "2026-09-01", amount_amd: 100 },
    { erp_customer_id: "1", amount_amd: 100 },
    { erp_customer_id: "1", date: "2026-09-01", amount_amd: 100 },
  ]);
  assert.equal(result.cashErpIds.length, 1);
});

test("transformErpCashflowLines: a non-finite amount_amd becomes null", () => {
  const result = transformErpCashflowLines([{ erp_customer_id: "1", date: "2026-09-01" }]);
  assert.equal(result.cashAmounts[0], null);
});

test("transformErpCashflowLines: a non-array input produces empty output rather than throwing", () => {
  const result = transformErpCashflowLines(undefined);
  assert.deepEqual(result.cashErpIds, []);
});

// --- transformErpSalesPerformance --------------------------------------------

test("transformErpSalesPerformance: flattens each rep's monthly array into parallel rows", () => {
  const result = transformErpSalesPerformance([
    {
      rep_name: "SM YVN",
      monthly: [
        { month: "2026-08-01", sales_amd: 4000000, collected_amd: 3800000, budget_amd: 5000000 },
        { month: "2026-09-01", sales_amd: 5000000, collected_amd: 4800000, budget_amd: 6000000 },
      ],
    },
  ]);
  assert.deepEqual(result.perfRepNames, ["SM YVN", "SM YVN"]);
  assert.deepEqual(result.perfMonths, ["2026-08-01", "2026-09-01"]);
  assert.deepEqual(result.perfSales, [4000000, 5000000]);
});

test("transformErpSalesPerformance: a rep with no rep_name or no monthly array is dropped entirely", () => {
  const result = transformErpSalesPerformance([{ monthly: [{ month: "2026-09-01" }] }, { rep_name: "SM YVN" }]);
  assert.deepEqual(result.perfRepNames, []);
});

test("transformErpSalesPerformance: one bad month entry is skipped without dropping the rep's other months", () => {
  const result = transformErpSalesPerformance([
    { rep_name: "SM YVN", monthly: [{ sales_amd: 1 }, { month: "2026-09-01", sales_amd: 5000000 }] },
  ]);
  assert.deepEqual(result.perfMonths, ["2026-09-01"]);
});

test("transformErpSalesPerformance: missing numeric fields default to 0, not null", () => {
  const result = transformErpSalesPerformance([{ rep_name: "SM YVN", monthly: [{ month: "2026-09-01" }] }]);
  assert.deepEqual([result.perfSales[0], result.perfCollected[0], result.perfBudget[0]], [0, 0, 0]);
});

// --- normalizeErpText ----------------------------------------------------------

test("normalizeErpText: trims and collapses internal whitespace runs to a single space", () => {
  assert.equal(normalizeErpText("  Orlen   5w40  "), "Orlen 5w40");
  assert.equal(normalizeErpText("4.5L"), "4.5L");
  assert.equal(normalizeErpText("4.5\tL"), "4.5 L");
});

test("normalizeErpText: null/undefined pass through unchanged", () => {
  assert.equal(normalizeErpText(null), null);
  assert.equal(normalizeErpText(undefined), undefined);
});

// --- normalizeErpUnitKey -------------------------------------------------------

test("normalizeErpUnitKey: strips whitespace entirely (not just collapses it), so '4.5L' and '4.5 L' match", () => {
  assert.equal(normalizeErpUnitKey("4.5L"), normalizeErpUnitKey("4.5 L"));
  assert.equal(normalizeErpUnitKey("4.5L"), normalizeErpUnitKey("4.5  L"));
  assert.equal(normalizeErpUnitKey("4.5 L"), "4.5l");
});

test("normalizeErpUnitKey: null/undefined/empty normalize to an empty string, not null", () => {
  assert.equal(normalizeErpUnitKey(null), "");
  assert.equal(normalizeErpUnitKey(undefined), "");
  assert.equal(normalizeErpUnitKey(""), "");
});

// --- transformErpProducts -----------------------------------------------------

// Regression: two ERP rows for the same physical product ("Orlen 5w40
// 4.5L") whose name/unit text differed only by spacing used to produce two
// distinct, never-merged entries in the parallel arrays this feeds into
// routes/erpSync.js's upsert -- reported live as the same product listed
// twice with two different stock counts.
test("transformErpProducts: name/brand/unit/family are whitespace-normalized, so spacing drift can't desync an otherwise-identical row", () => {
  const result = transformErpProducts([
    { erp_product_id: "P1", name: "  Orlen   5w40  ", brand: "Orlen ", unit: "4.5\tL", family: "  GTX ", unit_price_amd: 10000 },
  ]);
  assert.equal(result.prodNames[0], "Orlen 5w40");
  assert.equal(result.prodBrands[0], "Orlen");
  assert.equal(result.prodUnits[0], "4.5 L");
  assert.equal(result.prodFamilies[0], "GTX");
});

test("transformErpProducts: net_cost_amd is optional, carried through when present, null when not", () => {
  const result = transformErpProducts([
    { erp_product_id: "P1", name: "A", unit_price_amd: 100, net_cost_amd: 8700 },
    { erp_product_id: "P2", name: "B", unit_price_amd: 100 },
  ]);
  assert.equal(result.prodNetCosts[0], 8700);
  assert.equal(result.prodNetCosts[1], null);
});

test("transformErpProducts: bronze defaults to unit_price_amd when omitted", () => {
  const result = transformErpProducts([{ erp_product_id: "P1", name: "Edge 5W30", unit_price_amd: 12000 }]);
  assert.equal(result.prodBronzePrices[0], 12000);
  assert.equal(result.prodSilverPrices[0], null, "silver has no such fallback");
  assert.equal(result.prodGoldPrices[0], null);
  assert.equal(result.prodLandingCosts[0], null, "landing cost has no fallback either");
});

test("transformErpProducts: an explicit bronze price is kept as-is, not overridden", () => {
  const result = transformErpProducts([{ erp_product_id: "P1", name: "Edge 5W30", unit_price_amd: 12000, bronze_price_amd: 11500 }]);
  assert.equal(result.prodBronzePrices[0], 11500);
});

test("transformErpProducts: stock_qty is truncated to an integer", () => {
  const result = transformErpProducts([{ erp_product_id: "P1", name: "X", unit_price_amd: 100, stock_qty: 7.9 }]);
  assert.equal(result.prodStockQtys[0], 7);
});

test("transformErpProducts: erp_product_id, name, or a non-finite unit_price_amd each drop the row", () => {
  const result = transformErpProducts([
    { name: "No ID", unit_price_amd: 100 },
    { erp_product_id: "P1", unit_price_amd: 100 },
    { erp_product_id: "P1", name: "No price" },
    { erp_product_id: "P1", name: "Good", unit_price_amd: 100 },
  ]);
  assert.equal(result.prodErpIds.length, 1);
  assert.equal(result.prodNames[0], "Good");
});

// --- transformErpBrandVolume --------------------------------------------------

test("transformErpBrandVolume: a well-formed row maps through, liters defaults to 0", () => {
  const result = transformErpBrandVolume([{ channel_code: "SM YVN", month: "2026-09-01", brand: "Castrol" }]);
  assert.deepEqual(result.volChannelCodes, ["SM YVN"]);
  assert.equal(result.volLiters[0], 0);
});

// owner, 2026-12-11: "Castrol and CASTROL are the same" -- two spellings of one channel+month+brand made the insert's ON CONFLICT fail
test("transformErpBrandVolume: two spellings of a brand for one channel and month are one row, liters summed, the most frequent spelling", () => {
  const result = transformErpBrandVolume([
    { channel_code: "SM YVN", month: "2026-09-01", brand: "Castrol", liters: 10 },
    { channel_code: "SM YVN", month: "2026-09-01", brand: "CASTROL", liters: 5 },
    { channel_code: "SM YVN", month: "2026-09-01", brand: " castrol  ", liters: 1 },
    { channel_code: "SM YVN", month: "2026-08-01", brand: "Castrol", liters: 4 },
    { channel_code: "CVO", month: "2026-09-01", brand: "CASTROL", liters: 2 },
    { channel_code: "SM YVN", month: "2026-09-01", brand: "Lotos" },
  ]);
  const rows = result.volChannelCodes.map((c, i) => [c, result.volMonths[i], result.volBrands[i], result.volLiters[i]]);
  assert.deepEqual(rows, [
    ["SM YVN", "2026-09-01", "Castrol", 16],
    ["SM YVN", "2026-08-01", "Castrol", 4],
    ["CVO", "2026-09-01", "Castrol", 2],
    ["SM YVN", "2026-09-01", "Lotos", 0],
  ]);
});

test("transformErpBrandVolume: missing channel_code, month, or brand drops the row", () => {
  const result = transformErpBrandVolume([
    { month: "2026-09-01", brand: "Castrol" },
    { channel_code: "SM YVN", brand: "Castrol" },
    { channel_code: "SM YVN", month: "2026-09-01" },
  ]);
  assert.deepEqual(result.volChannelCodes, []);
});
