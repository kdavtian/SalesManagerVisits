// The app's delivered orders inside the sales totals (owner, 2026-12-24; server/src/reports/appSales.js): counted on Home, the Company
// dashboard and the Sales screen when the Excel does not hold them, once only when it does.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { computeKpis } from "../../src/reports/dashboardKpis.js";
import { appSales, alike, pairAlike } from "../../src/reports/appSales.js";

const KEY = Date.now().toString(36);
const NOW = new Date("2026-12-24T08:00:00Z");
const DEC = { from: "2026-12-01", to: "2026-12-24" };
const CHANNEL = `AS-${KEY}`;
let admin, rep, cookie, shop, erp, product;
let seq = 0;

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  cookie = await loginAs(admin.email);
  product = (await pool.query("INSERT INTO products (name, brand, unit, unit_price_amd, erp_product_id) VALUES ($1, 'Castrol', '4L', 10000, $1) RETURNING id", [`AS-EDGE-${KEY}`])).rows[0].id;
});
test.beforeEach(async () => {
  erp = `AS${KEY}${++seq}`;
  shop = await createCustomer({ created_by: rep.id, erp_customer_id: erp, sales_channel: CHANNEL });
});
test.afterEach(async () => {
  await pool.query("DELETE FROM order_returns WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1)", [shop.id]);
  await pool.query("DELETE FROM orders WHERE customer_id = $1", [shop.id]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erp]);
});
test.after(async () => {
  await pool.query("DELETE FROM products WHERE id = $1", [product]);
  await pool.query("DELETE FROM sales_performance WHERE rep_name = $1", [CHANNEL]);
  await cleanupAll();
  await stopTestServer();
});

async function appOrder({ total, status = "delivered", day = "2026-12-15", created = day, matched = null, qty = total / 10000 }) {
  const at = `${day}T10:00:00+04:00`;
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, created_at, updated_at, erp_matched_order_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, order_code`,
    [shop.id, rep.id, status, total, `AS-${KEY}-${++seq}`, `${created}T09:00:00+04:00`, at, matched]
  );
  trackOrder(o.id);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, 'Edge', 'Castrol', 10000, $3, $4)", [o.id, product, qty, total]);
  if (["delivered", "recorded"].includes(status)) {
    await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_by, changed_at) VALUES ($1, 'confirmed', 'delivered', $2, $3)", [o.id, admin.id, at]);
  }
  return o;
}
const excelOrder = (id, day, amount, qty = amount / 10000, pid = `AS-EDGE-${KEY}`) =>
  pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty, revenue_amd) VALUES ($1, $2, $3, $4, 'Castrol', 'Edge', '4', $5, $6)", [erp, id, day, pid, qty, amount]);
// only this test's customer: the shared database holds other tests' orders
async function own(period = DEC) {
  const r = await appSales(period);
  const mine = (o) => o.customer_id === shop.id;
  return { counted: r.counted.filter(mine), to_check: r.to_check.filter(mine), amount: r.counted.filter(mine).reduce((n, o) => n + o.amount, 0) };
}

test("delivered and recorded orders the Excel does not hold are sales; earlier statuses are not", async () => {
  for (const status of ["draft", "submitted", "confirmed", "packed_stock_out"]) await appOrder({ total: 70000, status });
  assert.equal((await own()).amount, 0);
  await appOrder({ total: 300000 });
  await appOrder({ total: 120000, status: "recorded" });
  assert.equal((await own()).amount, 420000);
});

test("Home: added to this month on the delivery day, with the added part named", async () => {
  const before = await computeKpis(NOW);
  await excelOrder(`X${KEY}a`, "2026-12-02", 50000);
  await appOrder({ total: 300000 });
  await appOrder({ total: 90000, day: "2026-11-28" }); // before the rule's first day
  const k = await computeKpis(NOW);
  assert.equal(k.sales.mtd_amd - before.sales.mtd_amd, 350000);
  assert.equal(k.sales.app_only_amd - before.sales.app_only_amd, 300000);
  assert.equal(k.sales.prev_month_amd, before.sales.prev_month_amd);
  // in January the same order is last month's
  const jan = await computeKpis(new Date("2027-01-16T08:00:00Z"));
  assert.ok(jan.sales.prev_month_amd >= 350000);
  assert.ok(jan.sales.prev_mtd_amd >= 350000);
});

test("in the Excel too: counted once, whether linked or not; a link to an order no longer in the Excel does not hide the sale", async () => {
  await excelOrder(`X${KEY}b`, "2026-12-15", 300000);
  await appOrder({ total: 300000, matched: `X${KEY}b` });
  assert.deepEqual(await own(), { counted: [], to_check: [], amount: 0 });
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erp]);
  assert.equal((await own()).amount, 300000);
  await excelOrder(`X${KEY}c`, "2026-12-11", 300000); // typed under another number, days earlier
  const r = await own();
  assert.equal(r.amount, 0);
  assert.equal(r.to_check[0].excel.order_id, `X${KEY}c`);
});

test("answered \"Already in Excel\" on the Excel-stopped review card: the Excel holds it, the order adds nothing (plan X1)", async () => {
  const reviewed = await appOrder({ total: 70000 });
  await pool.query("UPDATE orders SET erp_matched_order_id = 'excel-stop-' || id WHERE id = $1", [reviewed.id]);
  const plain = await appOrder({ total: 30000 });
  const { counted, amount } = await own();
  assert.deepEqual(counted.map((o) => o.id), [plain.id]);
  assert.equal(amount, 30000);
});

test("an Excel order with a corrected amount is the same sale: to check, not added; one Excel order answers for one app order", async () => {
  await excelOrder(`X${KEY}d`, "2026-12-16", 782500, 78);
  await appOrder({ total: 780500, qty: 78 });
  await appOrder({ total: 500000, day: "2026-12-17" });
  const r = await own();
  assert.equal(r.amount, 500000);
  assert.deepEqual(r.to_check.map((o) => [o.amount, o.excel.total]), [[780500, 782500]]);
});

test("another customer's sale, or one of other products and amount, is not mistaken for it", async () => {
  await excelOrder(`X${KEY}e`, "2026-12-15", 40000, 4, "OTHER");
  await appOrder({ total: 300000 });
  assert.equal((await own()).amount, 300000);
});

test("typed late, split or merged in the Excel: still one sale; other products at a near amount: another sale", async () => {
  await appOrder({ total: 300000, day: "2026-12-02" });
  await excelOrder(`X${KEY}l`, "2026-12-23", 300000);
  assert.deepEqual([(await own()).amount, (await own()).to_check.length], [0, 1]);
  await appOrder({ total: 500000, day: "2026-12-10" });
  await excelOrder(`X${KEY}m1`, "2026-12-10", 280000);
  await excelOrder(`X${KEY}m2`, "2026-12-11", 220000);
  let r = await own();
  assert.equal(r.amount, 0);
  assert.equal(r.to_check.find((o) => o.amount === 500000).excel.total, 500000);
  await appOrder({ total: 110000, day: "2026-12-12" });
  await appOrder({ total: 640000, day: "2026-12-12" });
  await excelOrder(`X${KEY}n`, "2026-12-12", 750000);
  r = await own();
  assert.deepEqual([r.amount, r.to_check.length], [0, 4]);
  await excelOrder(`X${KEY}o`, "2026-12-14", 60000, 6, "OTHER");
  await appOrder({ total: 61000, day: "2026-12-15" });
  assert.equal((await own()).amount, 61000);
});

test("a replacement adds nothing while the original stands in the Excel in full, and counts once the return is booked", async () => {
  await excelOrder(`X${KEY}r`, "2026-12-10", 500000);
  const first = await appOrder({ total: 500000, day: "2026-12-10", matched: `X${KEY}r` });
  const { rows: [ret] } = await pool.query("INSERT INTO order_returns (order_id, customer_id, kind, status, credit_amd, reason, order_status_at_request) VALUES ($1, $2, 'return', 'done', 50000, 'other', 'delivered') RETURNING id", [first.id, shop.id]);
  const second = await appOrder({ total: 50000, day: "2026-12-14" });
  await pool.query("UPDATE orders SET replacement_for_return_id = $2, updated_at = '2026-12-14T10:00:00+04:00' WHERE id = $1", [second.id, ret.id]);
  assert.equal((await own()).amount, 0);
  await pool.query("UPDATE order_returns SET recorded_at = now() WHERE id = $1", [ret.id]);
  assert.equal((await own()).amount, 50000);
  // the original not in the Excel: 450,000 of it + the 50,000 sent instead
  await pool.query("UPDATE order_returns SET recorded_at = NULL WHERE id = $1", [ret.id]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erp]);
  assert.equal((await own()).amount, 500000);
});

test("a delivered order without a delivery in its history counts on the day it was created, not of its last correction", async () => {
  const o = await appOrder({ total: 80000, status: "confirmed", created: "2026-10-05" });
  await pool.query("UPDATE orders SET status = 'delivered', updated_at = '2026-12-15T10:00:00+04:00' WHERE id = $1", [o.id]);
  assert.equal((await own()).amount, 0);
});

test("returns are taken off, in money and in pieces; a fully returned order is no sale", async () => {
  const o = await appOrder({ total: 100000 });
  const { rows: [item] } = await pool.query("SELECT id FROM order_items WHERE order_id = $1", [o.id]);
  const { rows: [r] } = await pool.query("INSERT INTO order_returns (order_id, customer_id, kind, status, credit_amd, reason, order_status_at_request) VALUES ($1, $2, 'return', 'approved', 40000, 'other', 'delivered') RETURNING id", [o.id, shop.id]);
  await pool.query("INSERT INTO order_return_items (return_id, order_item_id, product_id, product_name, quantity) VALUES ($1, $2, $3, 'Edge', 4)", [r.id, item.id, product]);
  const some = await own();
  assert.equal(some.amount, 60000);
  assert.equal(some.counted[0].qty, 6);
  assert.equal(some.counted[0].liters, 24);
  await pool.query("UPDATE order_returns SET credit_amd = 100000 WHERE id = $1", [r.id]);
  assert.deepEqual((await own()).counted, []);
});

test("the Sales screen lists them, its search finds them, and the Company dashboard counts them under the customer's channel", async () => {
  const o = await appOrder({ total: 250000 });
  const get = async (q = "") => (await apiRequest(`/api/sales?from=2026-12-01&to=2026-12-24${q}`, { cookie })).data;
  const row = (d) => d.rows.find((r) => r.app_order_id === o.id);
  const plain = row(await get());
  assert.equal(Number(plain.total_amd), 250000);
  assert.equal(plain.from_app, true);
  assert.equal(plain.order_code ?? plain.order_id, o.order_code);
  assert.ok(row(await get(`&channel=${CHANNEL}`)));
  assert.ok(!row(await get("&channel=nobody")));
  assert.ok(row(await get(`&q=${encodeURIComponent(`${o.order_code} edge >200000`)}`)));
  assert.ok(!row(await get(`&q=${encodeURIComponent(`${o.order_code} >300000`)}`)));
  await pool.query("INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd, budget_amd) VALUES ($1, '2026-12-01', 1000, 500, 0)", [CHANNEL]);
  if (new Date().toISOString().startsWith("2026-12")) {
    const { data } = await apiRequest("/api/sales-performance?period=mtd", { cookie });
    const mine = data.find((r) => r.rep_name === CHANNEL);
    assert.deepEqual([mine.sales_amd, mine.collected_amd, mine.app_only_amd].map(Number), [251000, 500, 250000]);
    await pool.query("DELETE FROM sales_performance WHERE rep_name = $1", [CHANNEL]);
    const alone = (await apiRequest("/api/sales-performance?period=mtd", { cookie })).data.find((r) => r.rep_name === CHANNEL);
    assert.equal(Number(alone.sales_amd), 250000);
  }
});

test("alike / pairAlike: the closest pair wins, an Excel order is used once", () => {
  const o = (id, gross, date) => ({ id, erp_customer_id: "1", gross, amount: gross, date, created: date, items: [] });
  const e = (order_id, total, date) => ({ erp_customer_id: "1", order_id, total, date, items: [] });
  assert.equal(alike(o(1, 100, "2026-12-10"), e("a", 101, "2026-12-10")), 0);
  assert.equal(alike(o(1, 100000, "2026-12-10"), e("a", 150000, "2026-12-10")), null);
  const twins = pairAlike([o(1, 50000, "2026-12-02"), o(2, 50000, "2026-12-08"), o(3, 51000, "2026-12-08")], [e("b", 50000, "2026-12-08"), e("a", 50000, "2026-12-02")]);
  assert.equal(twins.get(1).order_id, "a");
  assert.equal(twins.get(2).order_id, "b");
  assert.equal(twins.has(3), false);
});
