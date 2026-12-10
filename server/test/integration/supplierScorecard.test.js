// Supplier scorecard (owner, 2026-12-10, idea 6; products/supplierScorecard.js): every metric on its own supplier, a transporter's
// invoices under the real supplier, the period, the lead advice and who may read it. Isolated (isolated-tests.txt): it writes Excel
// Purchase_IN lines, which other purchase tests replace whole.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, loginAs, apiRequest } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { getDemandSettings } from "../../src/products/demandSettings.js";
import { leadAdvice, scorecardFrom, cleanMonths } from "../../src/products/supplierScorecard.js";

const stamp = Date.now();
const supplierIds = [];
let cookies;

test.before(async () => {
  await startTestServer();
  cookies = {};
  for (const role of ["admin", "accountant", "sales_manager", "warehouse_manager"]) cookies[role] = await loginAs((await createUser(role)).email);
});
test.after(async () => {
  await pool.query("DELETE FROM erp_purchase_lines WHERE invoice_no LIKE $1", [`ITEST-SC%${stamp}`]);
  await pool.query("DELETE FROM purchase_log WHERE invoice_id IN (SELECT id FROM purchase_invoices WHERE supplier_id = ANY($1))", [supplierIds]);
  await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = ANY($1)", [supplierIds]);
  await pool.query("DELETE FROM suppliers WHERE id = ANY($1)", [supplierIds]);
  await cleanupAll();
  await stopTestServer();
});

async function supplier(name, goodsFrom = null) {
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name, goods_from) VALUES ($1, $2) RETURNING id", [`ITEST-SC ${name} ${stamp}`, goodsFrom]);
  supplierIds.push(s.id);
  return s.id;
}
// Yerevan's calendar day (UTC+4, no summer time), as the scorecard counts: with the UTC day these dates were a day off from 20:00 to
// 24:00 UTC and the test failed in those hours (2026-12-10)
const daysAgo = (n) => new Date(Date.now() + 4 * 3600000 - n * 86400000).toISOString().slice(0, 10);
let invoiceCounter = 0;
// an invoice entered `entered` days ago and received `arrived` days ago (null = not yet), with its lines [{ product, qty, cost, received }]
async function invoice(sid, { status = "arrived", entered = 0, arrived = null, expected = null, invoiceAgo = entered, lines = [] }) {
  invoiceCounter += 1;
  const no = `ITEST-SC-${invoiceCounter}-${stamp}`;
  const { rows: [i] } = await pool.query(
    `INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, expected_date, arrived_at, created_at)
     VALUES ($1, CURRENT_DATE - $2::int, $3, 400, $4, $5::date, CASE WHEN $6::int IS NULL THEN NULL ELSE now() - make_interval(days => $6::int) END,
             now() - make_interval(days => $7::int)) RETURNING id, invoice_date::text AS date`,
    [no, invoiceAgo, sid, status, expected, arrived, entered]
  );
  for (const l of lines) {
    await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd, received_qty, size_l) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
      i.id, l.product?.id ?? null, l.product?.name ?? "x", l.qty, l.cost ?? 1, l.received ?? null, l.size ?? null,
    ]);
  }
  return { id: i.id, no, date: i.date }; // the date the database stored, whatever the hour
}
const scorecard = async (q = "") => {
  const res = await apiRequest(`/api/purchases/scorecard${q}`, { cookie: cookies.admin });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data;
};
const cardOf = (data, name) => data.suppliers[`itest-sc ${name.toLowerCase()} ${stamp}`];

test("the rules: the period's first day, a months value out of range, when the lead time setting is worth a look", () => {
  assert.equal(scorecardFrom(12, "2026-12-10"), "2025-12-10");
  assert.equal(scorecardFrom(1, "2026-03-31"), "2026-02-28", "no 31 February");
  assert.equal(cleanMonths("6"), 6);
  assert.equal(cleanMonths("99"), 12);
  assert.equal(cleanMonths(undefined), 12);
  assert.equal(leadAdvice(45, 52, 5)?.direction, "longer");
  assert.equal(leadAdvice(45, 30, 5)?.direction, "shorter");
  assert.equal(leadAdvice(45, 48, 5), null, "3 days off but under 10 %");
  assert.equal(leadAdvice(45, 60, 2), null, "two deliveries are not enough");
});

test("lead time: median and worst, on time against the FIRST promised date, a purchase entered as arrived has no lead time", async () => {
  const sid = await supplier("Lead");
  // leads 20, 30, 50 -> median 30, worst 50
  await invoice(sid, { entered: 40, arrived: 20, expected: daysAgo(18) }); // on time (2 days early)
  const moved = await invoice(sid, { entered: 50, arrived: 20, expected: daysAgo(15) }); // on time against today's date ...
  // ... but the supplier first promised 25 days ago: the date was moved after it was late -> 5 days late
  await pool.query("INSERT INTO purchase_log (invoice_id, action, details) VALUES ($1, 'update', $2)", [
    moved.id, JSON.stringify({ fields: { expected_date: [daysAgo(25), daysAgo(15)] } }),
  ]);
  await invoice(sid, { entered: 70, arrived: 20, expected: daysAgo(29) }); // 9 days late
  await invoice(sid, { entered: 5, arrived: 5, expected: daysAgo(6) }); // entered as already arrived: not a delivery
  const c = cardOf(await scorecard(), "Lead");
  assert.ok(c, "the supplier has a card");
  assert.equal(c.deliveries, 3);
  assert.equal(c.median_lead_days, 30);
  assert.equal(c.worst_lead_days, 50);
  assert.equal(c.tracked, 3);
  assert.equal(c.on_time, 1);
  assert.equal(c.on_time_pct, 33);
  assert.equal(c.late, 2);
  assert.equal(c.avg_late_days, 7, "(5 + 9) / 2");
  assert.equal(c.worst_late_days, 9);
});

test("short and over deliveries: % of the counted lines and of the pieces", async () => {
  const sid = await supplier("Short");
  const p = await createProduct();
  await invoice(sid, { entered: 30, arrived: 10, lines: [{ product: p, qty: 100, received: 90 }, { product: p, qty: 100, received: 100 }] });
  await invoice(sid, { entered: 30, arrived: 9, lines: [{ product: p, qty: 50, received: 55 }, { product: p, qty: 50, received: null }] });
  const c = cardOf(await scorecard(), "Short");
  assert.equal(c.received, 2);
  assert.equal(c.diff_pct, 100, "both received purchases had a difference");
  assert.equal(c.lines_counted, 3, "a line not counted is left out");
  assert.equal(c.short_lines, 1);
  assert.equal(c.short_lines_pct, 33.3);
  assert.equal(c.over_lines_pct, 33.3);
  assert.equal(c.pcs_counted, 250);
  assert.equal(c.short_pcs, 10);
  assert.equal(c.short_pcs_pct, 4);
  assert.equal(c.over_pcs, 5);
  assert.equal(c.over_pcs_pct, 2);
});

test("price trend: USD per piece first -> last day per product, the main products first, weighted by pieces", async () => {
  const sid = await supplier("Price");
  const big = await createProduct({ name: `ITEST-SC Big ${stamp}` });
  const small = await createProduct({ name: `ITEST-SC Small ${stamp}` });
  const once = await createProduct({ name: `ITEST-SC Once ${stamp}` });
  await invoice(sid, { entered: 200, arrived: 190, invoiceAgo: 200, lines: [{ product: big, qty: 300, cost: 10 }, { product: small, qty: 100, cost: 2 }] });
  await invoice(sid, { entered: 20, arrived: 10, invoiceAgo: 20, lines: [{ product: big, qty: 300, cost: 11 }, { product: small, qty: 100, cost: 1.8 }, { product: once, qty: 999, cost: 5 }] });
  const c = cardOf(await scorecard(), "Price");
  assert.equal(c.price_products, 2, "a product bought on one day has no trend");
  assert.equal(c.price_change_pct, 5, "(600 x 10 % + 200 x -10 %) / 800");
  assert.deepEqual(c.main_products.map((m) => [m.name, m.first_usd, m.last_usd, m.change_pct]), [
    [big.name, 10, 11, 10],
    [small.name, 2, 1.8, -10],
  ]);
  // a 3-month window holds only the last purchase: no trend left
  assert.equal(cardOf(await scorecard("?months=3"), "Price").price_change_pct, null);
});

test("a transporter's invoices count for the real supplier; volume and the Excel match", async () => {
  const realName = `ITEST-SC Real ${stamp}`;
  const real = await supplier("Real");
  const carrier = await supplier("Carrier", realName);
  const p = await createProduct();
  const a = await invoice(real, { entered: 40, arrived: 10, invoiceAgo: 12, lines: [{ product: p, qty: 10, cost: 5, size: 4 }] });
  const b = await invoice(carrier, { entered: 60, arrived: 20, invoiceAgo: 22, lines: [{ product: p, qty: 20, cost: 5, size: 4 }] });
  await invoice(carrier, { status: "ordered", entered: 1, lines: [{ product: p, qty: 999, cost: 5 }] }); // not bought yet
  // the Excel has invoice a as typed (match) and invoice b with other pieces (differs)
  for (const [inv, qty, sup] of [[a, 10, realName], [b, 19, `ITEST-SC Carrier ${stamp}`]]) {
    await pool.query("INSERT INTO erp_purchase_lines (invoice_no, invoice_date, supplier, erp_product_id, product_name, size_l, qty, cost_usd, amount_amd) VALUES ($1, $2, $3, NULL, 'x', 4, $4, 5, 0)", [
      inv.no, inv.date, sup, qty,
    ]);
  }
  const data = await scorecard();
  assert.equal(cardOf(data, "Carrier"), undefined, "no card of its own");
  const c = cardOf(data, "Real");
  assert.equal(c.name, realName);
  assert.deepEqual(c.via, [`ITEST-SC Carrier ${stamp}`]);
  assert.equal(c.deliveries, 2);
  assert.equal(c.median_lead_days, 35, "30 and 40");
  assert.equal(c.invoices, 2);
  assert.equal(c.pcs, 30);
  assert.equal(c.liters, 120);
  assert.equal(c.usd, 150);
  assert.equal(c.excel.match, 1);
  assert.equal(c.excel.diff, 1);
  assert.equal(c.excel.match_pct, 50);
});

test("lead advice: a median well above Settings' lead time says so; the period narrows the deliveries", async () => {
  const { leadTimeDays } = await getDemandSettings();
  const sid = await supplier("Advice");
  for (const k of [0, 1, 2]) await invoice(sid, { entered: leadTimeDays + 30 + k, arrived: 13 - k });
  await invoice(sid, { entered: 400, arrived: 150 }); // 5 months ago; leads L+17, L+19, L+21 and 250: median L+20
  const data = await scorecard();
  assert.equal(data.lead_setting_days, leadTimeDays);
  assert.equal(data.months, 12);
  const c = cardOf(data, "Advice");
  assert.equal(c.deliveries, 4);
  assert.deepEqual(c.lead_advice, { setting_days: leadTimeDays, median_days: leadTimeDays + 20, deliveries: 4, direction: "longer" });
  const narrow = cardOf(await scorecard("?months=3"), "Advice");
  assert.equal(narrow.deliveries, 3, "the delivery 5 months ago is outside 3 months");
});

test("who may read it: the purchasing roles only", async () => {
  assert.equal((await apiRequest("/api/purchases/scorecard", { cookie: cookies.accountant })).status, 200);
  assert.equal((await apiRequest("/api/purchases/scorecard", { cookie: cookies.sales_manager })).status, 403);
  assert.equal((await apiRequest("/api/purchases/scorecard", { cookie: cookies.warehouse_manager })).status, 403);
});
