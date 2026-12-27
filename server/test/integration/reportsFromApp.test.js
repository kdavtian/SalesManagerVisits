// Plan step X5b: the management reports from the app's data once the Excel stopped -- the overhead run (does not wait on 1 Jan, December
// holds the app's deliveries), the expense / sales share, Products & litres, the Monday brief KPI, Sales vs budget, Brand volume, the
// Company dashboard's brand litres and Today / This week, dead stock and win-back, Ask KAD sales and lapsed customers. Sales are the
// DELIVERED basis (reports/appSales.js: delivered + recorded app orders the Excel does not hold, on the delivery day); Sales vs budget the
// RECORDED basis of the team results; collected = the Cashflow "Oil order" rows. Live mode: every report exactly as before.
// Made-up data only. Runs alone (isolated-tests.txt): it sets the one company-wide "Excel stopped" setting and sums company-wide figures.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { forgetAppDemand } from "../../src/products/appDemandLines.js";
import { measureFromLedger, monthLanded, salesByChannel } from "../../src/products/overheadFromLedger.js";
import { expenseSummary } from "../../src/money/expenseWatch.js";
import { buildVolumeReport } from "../../src/reports/volumeReport.js";
import { kpi } from "../../src/reports/opsFeed/kpi.js";
import { withAppBrandSummary } from "../../src/reports/appMonthReports.js";
import { deadStock, winback } from "../../src/reports/opsReports.js";
import { runTool } from "../../src/team/askKad/tools.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now().toString(36).slice(-6);
const CH_A = `R5A${stamp}`;
const CH_B = `R5B${stamp}`;
const STOP_AT = "2026-12-11T06:00:00Z";
const LAST_DAY = "2026-12-09";
const DEC = { from: "2026-12-01", to: "2026-12-31" };
const noon = (day) => `${day}T12:00:00+04:00`;
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const TODAY = yerevanToday();

let admin, cookie, c1, c2, c3, c4, product, oldProduct, oilCat, settingsBefore;
let seq = 0;

async function setStopped(on) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $1 WHERE id = 1", [STOP_AT, LAST_DAY]);
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
  forgetAppDemand();
}
// both modes, live first: { live, stopped }
async function both(fn) {
  await setStopped(false);
  const live = await fn();
  await setStopped(true);
  const stopped = await fn();
  return { live, stopped };
}
// an app order: delivered / recorded on `day` (made the day before), or confirmed (made on `day`)
async function order(customer, day, total, qty, { status = "delivered", item = product } = {}) {
  const done = ["delivered", "recorded"].includes(status);
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, recorded, total_amd, order_code, created_at, updated_at)
     VALUES ($1, $2, $3, $3 = 'recorded', $4, $5, $6::timestamptz - ($7 || ' day')::interval, $6::timestamptz + interval '2 day') RETURNING id`,
    [customer.id, admin.id, status, total, `R5-${stamp}-${(seq += 1)}`, noon(day), done ? 1 : 0]
  );
  trackOrder(o.id);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, 'Edge', 'Castrol', $3, $4, $5)", [o.id, item.id, total / qty, qty, total]);
  if (done) await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'on_the_way', 'delivered', $2)", [o.id, noon(day)]);
  if (status === "recorded") await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'delivered', 'recorded', $2::timestamptz + interval '1 day')", [o.id, noon(day)]);
  return o.id;
}
const excelLine = (customer, id, day, qty, revenue, rep, pid = product.erp) =>
  pool.query(
    "INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty, revenue_amd, sales_rep) VALUES ($1, $2, $3, $4, 'Castrol', 'Edge', '4', $5, $6, $7)",
    [customer.erp_customer_id, `R5X-${stamp}-${id}`, day, pid, qty, revenue, rep]
  );
const cash = (customer, day, amount, rep) =>
  pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, sales_rep, origin) VALUES ($1, $2, 'AMD', $2, $3, $4, $5, 'manual')",
    [day, amount, oilCat, customer.erp_customer_id, rep]
  );
const tool = async (name, input, today = "2027-01-05") => {
  const r = await runTool(name, input, { db: pool, today });
  assert.equal(r.isError, false, r.content);
  return JSON.parse(r.content);
};
const get = async (path) => {
  const r = await apiRequest(path, { cookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};

test.before(async () => {
  await startTestServer();
  settingsBefore = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  admin = await createUser("admin");
  cookie = await loginAs(admin.email);
  for (const code of [CH_A, CH_B]) await pool.query("INSERT INTO sales_channels (code, name) VALUES ($1, $1)", [code]);
  const mk = async (erp, created) =>
    (await pool.query(
      `INSERT INTO products (name, brand, family, unit, size_l, unit_price_amd, erp_product_id, landing_cost_amd, active, stock_qty, created_at)
       VALUES ('Edge 5W-30', 'Castrol', 'Edge', '4L', 4, 20000, $1, 6000, true, 5, $2) RETURNING id, erp_product_id AS erp`,
      [erp, created]
    )).rows[0];
  product = await mk(`R5P${stamp}`, "2026-01-01");
  oldProduct = await mk(`R5Q${stamp}`, "2025-01-01");
  oilCat = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order'")).rows[0]?.id
    ?? (await pool.query("INSERT INTO cash_categories (name, kind) VALUES ('Oil order', 'income') RETURNING id")).rows[0].id;
  c1 = await createCustomer({ created_by: admin.id, erp_customer_id: `R5E1${stamp}`, sales_channel: CH_A });
  c2 = await createCustomer({ created_by: admin.id, erp_customer_id: `R5E2${stamp}`, sales_channel: CH_A }); // moves to B on 14 Dec
  c3 = await createCustomer({ created_by: admin.id, erp_customer_id: `R5E3${stamp}`, sales_channel: CH_A });
  c4 = await createCustomer({ created_by: admin.id, erp_customer_id: `R5E4${stamp}`, sales_channel: CH_A });
  await pool.query("SELECT customer_channel_set($1, $2, '2026-12-14', 'R5 test', NULL)", [c2.id, CH_B]);
  // the Excel up to its last day; the app after it
  await excelLine(c1, "1", "2026-12-05", 2, 20000, CH_A);
  await order(c2, "2026-12-15", 100000, 5); // delivered: 20 L, channel B on the delivery day
  await order(c1, "2026-12-20", 40000, 2, { status: "recorded" }); // recorded: 8 L, channel A
  await order(c1, "2026-12-16", 50000, 2, { status: "confirmed" }); // confirmed: never sold, "pending" only
  await cash(c1, "2026-12-22", 30000, CH_A);
  await cash(c1, "2026-12-26", 10000, CH_A);
  await pool.query("INSERT INTO perf_actuals_brand_monthly (channel_code, month, brand, liters) VALUES ($1, '2026-12-01', 'CASTROL', 8)", [CH_A]);
});

test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [settingsBefore.excel_stopped_at, settingsBefore.excel_last_order_day, settingsBefore.excel_stopped_set_at]);
  forgetExcelStopped();
  await pool.query("DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1))", [[c1.id, c2.id, c3.id, c4.id]]);
  await pool.query("DELETE FROM orders WHERE customer_id = ANY($1)", [[c1.id, c2.id, c3.id, c4.id]]);
  await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE $1", [`R5X-${stamp}-%`]);
  await pool.query("DELETE FROM cash_entries WHERE erp_customer_id = ANY($1)", [[c1.erp_customer_id]]);
  await pool.query("DELETE FROM perf_actuals_brand_monthly WHERE channel_code = $1", [CH_A]);
  await pool.query("DELETE FROM customer_channel_history WHERE customer_id = ANY($1)", [[c1.id, c2.id, c3.id, c4.id]]).catch(() => {});
  await pool.query("DELETE FROM products WHERE id = ANY($1)", [[product.id, oldProduct.id]]);
  await pool.query("DELETE FROM sales_channels WHERE code = ANY($1)", [[CH_A, CH_B]]);
  await cleanupAll();
  await stopTestServer();
});

test("overhead: the 1 Jan run does not wait for an Excel line once stopped, and December holds the app's deliveries", async () => {
  const landed = await both(() => monthLanded({ to: DEC.to }));
  assert.equal(landed.live.sales, false, "live: no Excel line at the month's end, no sync after it -> waits");
  assert.equal(landed.live.ok, false);
  assert.deepEqual([landed.stopped.ledger, landed.stopped.sales, landed.stopped.ok], [true, true, true]);
  const m = await both(() => measureFromLedger({ today: "2027-01-01" }));
  assert.equal(Math.round(m.stopped.sales["2026-12"] - m.live.sales["2026-12"]), 140000, "the delivered (100,000) and the recorded (40,000) order");
  assert.equal(Math.round(m.stopped.liters["2026-12"] - m.live.liters["2026-12"]), 28);
  assert.equal(m.live.sales["2026-11"] ?? 0, m.stopped.sales["2026-11"] ?? 0);
  const ch = await both(() => salesByChannel(DEC));
  const amd = (list, code) => (list["2026-12"] ?? []).filter((r) => r.channel === code).reduce((n, r) => n + r.amd, 0);
  assert.equal(amd(ch.live, CH_B), 0);
  assert.equal(amd(ch.stopped, CH_B), 100000, "by the customer's channel on the delivery day");
  assert.equal(amd(ch.stopped, CH_A) - amd(ch.live, CH_A), 40000);
});

test("expense watch: the month's sales hold the app's deliveries (no false spend / sales spike)", async () => {
  const s = await both(() => expenseSummary(new Date("2026-12-27T08:00:00Z")));
  const dec = (x) => x.months.find((r) => r.month === "2026-12").sales;
  assert.equal(dec(s.stopped) - dec(s.live), 140000);
  assert.deepEqual(s.live.months.filter((r) => r.month !== "2026-12"), s.stopped.months.filter((r) => r.month !== "2026-12"));
});

test("Products & litres: app deliveries are sold (month, channel on the delivery day); confirmed stays pending; data reaches today", async () => {
  const query = { from: DEC.from, to: DEC.to, group_by: "channel", compare: "none" };
  const r = await both(() => buildVolumeReport({ query }));
  const ch = (x, code) => x.rows.find((row) => row.key === code)?.liters ?? 0;
  assert.equal(r.stopped.totals.liters - r.live.totals.liters, 28);
  assert.equal(r.stopped.totals.orders - r.live.totals.orders, 2);
  assert.equal(ch(r.live, CH_B), 0);
  assert.equal(ch(r.stopped, CH_B), 20);
  assert.equal(ch(r.stopped, CH_A) - ch(r.live, CH_A), 8);
  // live: every app order not in the Excel is "pending"; stopped: only the confirmed one (8 L)
  assert.deepEqual([r.live.pending.liters, r.live.pending.orders], [36, 3]);
  assert.deepEqual([r.stopped.pending.liters, r.stopped.pending.orders], [8, 1]);
  assert.equal(r.live.excel_stopped, undefined);
  assert.equal(r.stopped.data_through, TODAY);
  const monthly = (x) => x.monthly.rows.find((m) => m.key === "2026-12")?.liters ?? 0;
  if (r.stopped.monthly.rows.some((m) => m.key === "2026-12")) assert.equal(monthly(r.stopped) - monthly(r.live), 28);
});

test("Monday brief KPI: sales, litres, orders, customers, profit at landing cost from the app; collections from the Cashflow", async () => {
  const k = await both(() => kpi(pool, { period: "month", mode: "complete", today: "2027-01-05" }));
  const [live, stopped] = [k.live.flows.current, k.stopped.flows.current];
  assert.equal(stopped.from, "2026-12-01");
  assert.equal(stopped.sales_amd - live.sales_amd, 140000);
  assert.equal(stopped.liters - live.liters, 28);
  assert.equal(stopped.orders - live.orders, 2);
  assert.equal(stopped.active_customers - live.active_customers, 1, "c2 buys only in the app");
  assert.equal(stopped.gross_profit_amd - live.gross_profit_amd, 140000 - 7 * 6000);
  assert.equal(live.collections_amd, 0, "live: the Excel cashflow lines (none here)");
  assert.equal(stopped.collections_amd, 40000, "stopped: the Cashflow \"Oil order\" rows");
  assert.deepEqual(k.stopped.data_through, { sales: "2027-01-05", collections: "2027-01-05" });
  assert.deepEqual(k.live.flows.last_year, k.stopped.flows.last_year);
});

test("Sales vs budget: the stopped month on the recorded basis (the delivered-only order is not a sale there)", async () => {
  const r = await both(() => get("/api/reports/sales-budget?month=2026-12"));
  assert.deepEqual(r.live.rows.filter((x) => [CH_A, CH_B].includes(x.rep_name)), []);
  const a = r.stopped.rows.find((x) => x.rep_name === CH_A);
  assert.equal(a.sales_amd, 60000, "Excel 20,000 + recorded 40,000");
  assert.equal(a.collected_amd, 40000);
  assert.equal(r.stopped.rows.find((x) => x.rep_name === CH_B)?.sales_amd ?? 0, 0);
  assert.equal(r.stopped.recorded_basis, true);
  // a month before the stop month stays sales_performance
  const nov = await get("/api/reports/sales-budget?month=2026-11");
  assert.equal(nov.recorded_basis, undefined);
});

test("Brand volume and the dashboard's brand litres: the app's litres by channel (on the delivery day) and brand", async () => {
  const r = await both(() => get(`/api/reports/brand-volume?month=2026-12`));
  const lit = (x, code) => Number(x.rows.find((row) => row.channel_code === code && row.brand.toLowerCase() === "castrol")?.liters ?? 0);
  assert.equal(lit(r.live, CH_A), 8);
  assert.equal(lit(r.live, CH_B), 0);
  assert.equal(lit(r.stopped, CH_A), 16);
  assert.equal(lit(r.stopped, CH_B), 20);
  const brand = (x) => Number(x.by_brand.find((b) => b.brand.toLowerCase() === "castrol")?.total_liters ?? 0);
  assert.equal(brand(r.stopped) - brand(r.live), 28);
  const one = await get(`/api/reports/brand-volume?month=2026-12&sales_channel=${CH_B}`);
  assert.deepEqual(one.rows.map((x) => [x.channel_code, Number(x.liters)]), [[CH_B, 20]]);
  const summary = await withAppBrandSummary([{ month: new Date(2026, 11, 1), brand: "CASTROL", liters: "8" }], "2026-12-27");
  const dec = summary.filter((x) => x.month.getMonth() === 11 && x.brand.toLowerCase() === "castrol");
  assert.equal(dec.length, 1);
  assert.ok(dec[0].liters >= 36);
  await setStopped(false);
  assert.deepEqual(await withAppBrandSummary([{ month: new Date(2026, 11, 1), brand: "CASTROL", liters: "8" }], "2026-12-27"), [{ month: new Date(2026, 11, 1), brand: "CASTROL", liters: "8" }]);
});

test("Company dashboard Today / This week: computed from the Excel lines, the app's deliveries and the Cashflow while stopped", async () => {
  const r = await both(() => get("/api/reports/daily-management?period=daily&dashboard=1&date=2026-12-20"));
  assert.equal(r.live.report, null, "live: the bot's snapshot (none stored here)");
  const s = r.stopped.report;
  assert.equal(s.report_date, "2026-12-20");
  assert.deepEqual([s.sales_day_amd, s.sales_wtd_amd], [40000, 140000]);
  assert.deepEqual(s.sales_by_channel_wtd.find((c) => c.channel_code === CH_B), { channel_code: CH_B, amd: 100000 });
  assert.equal(r.stopped.available_dates.length, 30);
  const sat = (await get("/api/reports/daily-management?period=daily&dashboard=1&date=2026-12-26")).report;
  assert.deepEqual([sat.sales_day_amd, sat.sales_wtd_amd, sat.payments_day_amd, sat.payments_wtd_amd], [0, 0, 10000, 40000]);
  assert.deepEqual(sat.payments_by_channel_wtd, [{ channel_code: CH_A, amd: 40000 }]);
  // without the dashboard flag the daily report reads the stored snapshots as before
  assert.equal((await get("/api/reports/daily-management?period=daily&date=2026-12-20")).report, null);
});

test("dead stock: a product sold in the app after the stop is not dead; win-back and Ask KAD lapsed count app orders", async () => {
  const yesterday = shift(TODAY, -1);
  await excelLine(c3, "old", shift(TODAY, -300), 1, 20000, CH_A, oldProduct.erp);
  await excelLine(c4, "lapsed", shift(TODAY, -200), 1, 50000, CH_A);
  const dead = async () => (await deadStock(pool)).items.some((i) => i.product_id === oldProduct.id);
  const lapsedCount = async () => (await winback(pool)).lapsed_customers;
  const askLapsed = async () => (await tool("lapsed_customers", { min_days: 60, limit: 50 }, TODAY)).customers.some((c) => c.customer === `CUST-${c4.erp_customer_id}`);
  const before = { dead: await both(dead), lapsed: await both(lapsedCount), ask: await both(askLapsed) };
  assert.deepEqual(before.dead, { live: true, stopped: true });
  assert.deepEqual(before.ask, { live: true, stopped: true });
  const sold = await order(c3, yesterday, 20000, 1, { item: oldProduct });
  const ordered = await order(c4, yesterday, 10000, 1, { status: "confirmed" });
  try {
    const after = { dead: await both(dead), lapsed: await both(lapsedCount), ask: await both(askLapsed) };
    assert.deepEqual(after.dead, { live: true, stopped: false });
    assert.equal(after.lapsed.live, before.lapsed.live, "live: the Excel's lines only");
    assert.equal(after.lapsed.stopped, before.lapsed.stopped - 2, "c3 (bought yesterday) and c4 (ordered yesterday) are active again");
    assert.deepEqual(after.ask, { live: true, stopped: false });
  } finally {
    await pool.query("DELETE FROM order_status_history WHERE order_id = ANY($1)", [[sold, ordered]]);
    await pool.query("DELETE FROM orders WHERE id = ANY($1)", [[sold, ordered]]);
    await pool.query("DELETE FROM erp_order_lines WHERE order_id = ANY($1)", [[`R5X-${stamp}-old`, `R5X-${stamp}-lapsed`]]);
    forgetAppDemand();
  }
});

test("Ask KAD sales: the app's deliveries with brand, litres and channel on the delivery day; live as before", async () => {
  const total = await both(() => tool("sales", DEC));
  assert.equal(total.stopped.total.revenue_amd - total.live.total.revenue_amd, 140000);
  assert.equal(total.stopped.total.liters - total.live.total.liters, 28);
  assert.equal(total.stopped.total.orders - total.live.total.orders, 2);
  const byCh = await both(() => tool("sales", { ...DEC, group_by: "channel" }));
  assert.equal(byCh.live.rows.find((r) => r.channel === CH_B), undefined);
  assert.deepEqual(byCh.stopped.rows.find((r) => r.channel === CH_B), { channel: CH_B, revenue_amd: 100000, liters: 20, orders: 1, customers: 1 });
  const byBrand = await both(() => tool("sales", { ...DEC, group_by: "brand", brand: "castrol" }));
  assert.equal(byBrand.stopped.rows[0].liters - byBrand.live.rows[0].liters, 28);
  const filtered = await tool("sales", { ...DEC, channel: CH_B });
  assert.equal(filtered.total.revenue_amd, 100000);
});
