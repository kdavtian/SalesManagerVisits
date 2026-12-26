// Excel sync switches (docs/data-simplification-plan.md step A1; server/src/erp/excelSwitches.js): per kind of data, ON = the Excel sync
// writes it as before, OFF = the sync skips it, Excel's value is kept in the erp_* side column, the difference is counted, and turning
// the switch back on applies Excel's values at once. Raw-data switches leave their table untouched; the bot's own endpoints answer
// "skipped"; an upload by hand is refused. Global state (app_settings switches, the whole-table Excel mirrors): listed in isolated-tests.txt.
process.env.ERP_SYNC_KEY = "itest-sync-key";
process.env.E2E_RATE_LIMIT_BYPASS_TOKEN = "itest-bypass";
const KEY = { "X-Sync-Key": "itest-sync-key", "x-e2e-rate-limit-bypass": "itest-bypass" };

import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, apiFormRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { EXCEL_SWITCHES, LINKED_BOOKS, excelLockedFields, excelSwitchNotice, getExcelSwitches } from "../../src/erp/excelSwitches.js";

const RUN = `XS${process.pid}${Date.now() % 100000}`;
let admin, adminCookie, ceoCookie, saved;
const others = {};

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT excel_sync_switches, tier_prices_from_excel, retail_from_excel FROM app_settings WHERE id = 1")).rows[0];
  // every switch on, as after the deploy (the two older switches keep their own columns)
  await pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");
  admin = await createUser("admin", { name: "Switch Admin" });
  adminCookie = await loginAs(admin.email);
  ceoCookie = await loginAs((await createUser("ceo")).email);
  for (const role of ["sales_manager", "accountant", "sales_director", "operations_director"]) others[role] = await loginAs((await createUser(role)).email);
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_sync_switches = $1, tier_prices_from_excel = $2, retail_from_excel = $3 WHERE id = 1", [saved.excel_sync_switches, saved.tier_prices_from_excel, saved.retail_from_excel]);
  await pool.query("DELETE FROM excel_sync_switch_log");
  await pool.query("DELETE FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE erp_product_id LIKE $1)", [`${RUN}%`]);
  await pool.query("DELETE FROM product_stock_days WHERE product_id IN (SELECT id FROM products WHERE erp_product_id LIKE $1)", [`${RUN}%`]).catch(() => {});
  await pool.query("DELETE FROM products WHERE erp_product_id LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM sales_performance WHERE rep_name LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM perf_actuals_brand_monthly WHERE brand LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM erp_purchase_lines WHERE invoice_no LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM erp_daily_report WHERE report_date IN ('2031-03-01', '2031-03-02')");
  await pool.query("DELETE FROM cash_entries WHERE origin = 'excel' AND info LIKE $1", [`${RUN}%`]);
  await cleanupAll();
  await stopTestServer();
});

// `force`: these syncs carry a handful of rows, far fewer than another run's last good sync may have had (the big-drop guard would refuse
// them); the raw-data test below sends its own without it, to prove the guard's part.
const sync = (body) => apiRequest("/api/erp-sync", { method: "POST", body: { force: true, ...body }, headers: KEY });
const guardedSync = (body) => apiRequest("/api/erp-sync", { method: "POST", body, headers: KEY });
const list = async (cookie = adminCookie) => (await apiRequest("/api/settings/excel-sync", { cookie })).data;
const one = async (key) => (await list()).switches.find((s) => s.key === key);
const put = (key, body, cookie = adminCookie) => apiRequest(`/api/settings/excel-sync/${key}`, { method: "PUT", cookie, body });
const product = (id, extra = {}) => ({
  erp_product_id: `${RUN}-${id}`, name: `Switch Oil ${id}`, brand: "Castrol", unit: "4L", family: "Edge", unit_price_amd: 10000, bronze_price_amd: 10000, silver_price_amd: 9500, gold_price_amd: 9000,
  stock_qty: 10, hc_code: "2710198100", sku: `SKU-${id}`, active: true, pack_cost_usd: 40, items_per_pack: 4, pack_netto_kg: 14, size_l: 4, ...extra,
});
const prow = async (id) => (await pool.query("SELECT * FROM products WHERE erp_product_id = $1", [`${RUN}-${id}`])).rows[0];
const count = async (table, where = "true", params = []) => (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params)).rows[0].n;

test("the list: 17 switches in order, all on; admin and CEO only", async () => {
  const data = await list();
  assert.deepEqual(data.switches.map((s) => s.key), EXCEL_SWITCHES.map((s) => s.key));
  assert.equal(data.switches.length, 17);
  for (const s of data.switches) assert.equal(s.on, true, s.key);
  assert.deepEqual([...new Set(data.switches.map((s) => s.group))], ["products", "customers", "raw"]);
  for (const s of data.switches.filter((x) => x.group === "raw" || x.key === "customer_region_legal")) assert.equal(s.differences, null, s.key);
  for (const s of data.switches.filter((x) => x.group === "products" || x.key === "customer_tier")) assert.equal(typeof s.differences, "number", s.key);
  assert.equal(data.paused, false);
  assert.ok("last_sync_at" in data);
  assert.equal((await apiRequest("/api/settings/excel-sync", { cookie: ceoCookie })).status, 200);
  assert.equal((await apiRequest("/api/settings/excel-sync")).status, 401);
  for (const [role, cookie] of Object.entries(others)) {
    assert.equal((await apiRequest("/api/settings/excel-sync", { cookie })).status, 403, `GET ${role}`);
    assert.equal((await put("product_identity", { on: false }, cookie)).status, 403, `PUT ${role}`);
  }
  assert.equal((await getExcelSwitches()).product_identity, true, "a refused request changed nothing");
});

test("PUT rules: unknown key, a non-boolean, and confirm_risk for the raw-data switches and stock", async () => {
  assert.equal((await put("nope", { on: false })).status, 404);
  assert.equal((await put("product_identity", { on: "no" })).status, 400);
  for (const key of ["product_stock", ...EXCEL_SWITCHES.filter((s) => s.group === "raw").map((s) => s.key)]) {
    const bare = await put(key, { on: false });
    assert.equal(bare.status, 400, key);
    assert.equal(bare.data.error, "confirm_risk_required", key);
    assert.equal((await put(key, { on: false, confirm_risk: "yes" })).status, 400, key);
  }
  const state = await getExcelSwitches();
  for (const s of EXCEL_SWITCHES) assert.equal(state[s.key], true, `${s.key} is unchanged`);
  // a low-risk product switch needs no confirmation; the change is logged with the person, and turning it on again too
  const off = await put("product_identity", { on: false }, ceoCookie);
  assert.equal(off.status, 200);
  assert.deepEqual(off.data, { key: "product_identity", on: false, changed: 0, keys: ["product_identity"] });
  assert.equal((await put("product_identity", { on: false })).status, 200, "the same value again is fine");
  assert.equal(await count("excel_sync_switch_log", "key = 'product_identity'"), 1, "... and is not logged twice");
  const on = await put("product_identity", { on: true });
  assert.deepEqual(on.data, { key: "product_identity", on: true, changed: 0, keys: ["product_identity"] });
  const mine = await one("product_identity");
  assert.equal(mine.on, true);
  assert.equal(mine.changed_by_name, "Switch Admin");
  assert.ok(mine.changed_at);
  const log = (await pool.query("SELECT value, applied_count FROM excel_sync_switch_log WHERE key = 'product_identity' ORDER BY id")).rows;
  assert.deepEqual(log, [{ value: false, applied_count: null }, { value: true, applied_count: 0 }]);
});

test("product_identity: off = name, brand, unit, family stay the app's (a NEW product still arrives), Excel's are stored and counted; on applies them", async () => {
  assert.equal((await sync({ customers: [], products: [product("ID1"), product("ID2")] })).status, 200);
  await pool.query("UPDATE products SET manually_edited_at = now(), name = 'Edited By Hand' WHERE erp_product_id = $1", [`${RUN}-ID2`]);
  const before = (await one("product_identity")).differences;
  await put("product_identity", { on: false });
  const res = await sync({ customers: [], products: [product("ID1", { name: "Switch Oil Renamed", family: "Magnatec", stock_qty: 7 }), product("ID2", { name: "Excel Name 2", family: "GTX" }), product("ID3", { name: "Brand New Oil", family: "Vecton" })] });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.ok(res.data.skipped.includes("product_identity"));
  let p = await prow("ID1");
  assert.deepEqual([p.name, p.family, p.stock_qty], ["Switch Oil ID1", "Edge", 7], "the name and family stay, the stock follows its own switch");
  assert.deepEqual([p.erp_name, p.erp_brand, p.erp_unit, p.erp_family], ["Switch Oil Renamed", "Castrol", "4L", "Magnatec"], "Excel's values are stored");
  let e = await prow("ID2");
  assert.deepEqual([e.name, e.family, e.erp_name, e.erp_family], ["Edited By Hand", "Edge", "Excel Name 2", "GTX"], "the family of a hand-edited product stays too");
  const fresh = await prow("ID3");
  assert.deepEqual([fresh.name, fresh.family, fresh.brand, fresh.unit], ["Brand New Oil", "Vecton", "Castrol", "4L"], "a NEW product still starts with Excel's values");
  assert.equal((await one("product_identity")).differences, before + 2, "ID1 (name + family) and ID2 (family; its name is the app's by the sync's own rule)");
  const on = await put("product_identity", { on: true });
  assert.equal(on.data.changed, before + 2);
  p = await prow("ID1");
  assert.deepEqual([p.name, p.family], ["Switch Oil Renamed", "Magnatec"]);
  e = await prow("ID2");
  assert.deepEqual([e.name, e.family], ["Edited By Hand", "GTX"], "a name edited by hand is never overwritten, as in the sync; the family follows Excel");
  assert.equal((await one("product_identity")).differences, before);
  assert.equal((await pool.query("SELECT applied_count FROM excel_sync_switch_log WHERE key = 'product_identity' ORDER BY id DESC LIMIT 1")).rows[0].applied_count, before + 2);
  assert.deepEqual((await sync({ customers: [], products: [product("ID1", { name: "Third Name" })] })).data.skipped.includes("product_identity"), false);
  assert.equal((await prow("ID1")).name, "Third Name", "on again: the next sync writes the name as before");
});

test("product_stock: off = the quantity and its dates stay (also of a hand-edited product), on applies Excel's", async () => {
  await sync({ customers: [], products: [product("ST1", { stock_qty: 10 }), product("ST2", { stock_qty: 20 })] });
  await pool.query("UPDATE products SET manually_edited_at = now() WHERE erp_product_id = $1", [`${RUN}-ST2`]);
  const off = await put("product_stock", { on: false, confirm_risk: true });
  assert.equal(off.status, 200);
  const was = await prow("ST1");
  const res = await sync({ customers: [], products: [product("ST1", { stock_qty: 4 }), product("ST2", { stock_qty: 5 }), product("ST3", { stock_qty: 33 })] });
  assert.ok(res.data.skipped.includes("product_stock"));
  const p = await prow("ST1");
  assert.deepEqual([p.stock_qty, p.erp_stock_qty], [10, 4]);
  assert.deepEqual([p.stock_changed_at, p.synced_at], [was.stock_changed_at, was.synced_at], "the stock's dates stand still");
  assert.deepEqual([(await prow("ST2")).stock_qty, (await prow("ST2")).erp_stock_qty], [20, 5]);
  assert.equal((await prow("ST3")).stock_qty, 33, "a NEW product starts with Excel's quantity");
  // a blank quantity is stored blank: no difference, nothing to apply
  await sync({ customers: [], products: [product("ST1", { stock_qty: 4 }), product("ST2", { stock_qty: null }), product("ST3", { stock_qty: 33 })] });
  assert.equal((await prow("ST2")).erp_stock_qty, null);
  const diff = (await one("product_stock")).differences;
  assert.ok(diff >= 1);
  const on = await put("product_stock", { on: true });
  assert.equal(on.data.changed, diff);
  assert.equal((await prow("ST1")).stock_qty, 4);
  assert.equal((await prow("ST2")).stock_qty, 20, "Excel sent no quantity: the app's stays");
  assert.equal((await one("product_stock")).differences, 0);
});

test("product_active, product_codes, product_pack: off = untouched and stored beside, on = applied (the landing cost follows the pack data)", async () => {
  await sync({ customers: [], products: [product("AC1"), product("AC2")] });
  const landingBefore = Number((await prow("AC1")).landing_cost_amd);
  for (const key of ["product_active", "product_codes", "product_pack"]) assert.equal((await put(key, { on: false })).status, 200, key);
  const res = await sync({ customers: [], products: [product("AC1", { active: false, hc_code: "9999", sku: "NEW-SKU", pack_cost_usd: 80, items_per_pack: 12, pack_netto_kg: 11, size_l: 1 }), product("AC2")] });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  for (const key of ["product_active", "product_codes", "product_pack"]) assert.ok(res.data.skipped.includes(key), key);
  let p = await prow("AC1");
  assert.deepEqual([p.active, p.hc_code, p.sku], [true, "2710198100", "SKU-AC1"]);
  assert.deepEqual([p.pack_cost_usd, p.items_per_pack, p.pack_netto_kg, p.size_l].map(Number), [40, 4, 14, 4]);
  assert.equal(Number(p.landing_cost_amd), landingBefore, "the landing cost is still calculated, from the app's own pack data");
  assert.deepEqual([p.erp_active, p.erp_hc_code, p.erp_sku], [false, "9999", "NEW-SKU"]);
  assert.deepEqual([p.erp_pack_cost_usd, p.erp_items_per_pack, p.erp_pack_netto_kg, p.erp_size_l].map(Number), [80, 12, 11, 1]);
  for (const key of ["product_active", "product_codes", "product_pack"]) assert.equal((await one(key)).differences, 1, key);

  // codes and pack first (they read only active products), the status last
  assert.equal((await put("product_codes", { on: true })).data.changed, 1);
  assert.equal((await put("product_pack", { on: true })).data.changed, 1);
  p = await prow("AC1");
  assert.deepEqual([p.hc_code, p.sku], ["9999", "NEW-SKU"]);
  assert.deepEqual([p.pack_cost_usd, p.items_per_pack, p.pack_netto_kg, p.size_l].map(Number), [80, 12, 11, 1]);
  assert.notEqual(Number(p.landing_cost_amd), landingBefore, "the landing cost is recalculated from Excel's pack data");
  assert.equal((await put("product_active", { on: true })).data.changed, 1);
  assert.equal((await prow("AC1")).active, false);
  assert.equal((await prow("AC2")).active, true);
  for (const key of ["product_active", "product_codes", "product_pack"]) assert.equal((await one(key)).differences, 0, key);
});

test("product_prices and product_retail are the two older switches: one store, both paths agree", async () => {
  await sync({ customers: [], products: [product("PR1", { retail_price_amd: 12000 })] });
  assert.equal(Number((await prow("PR1")).retail_price_amd), 12000, "retail from Excel while on");
  assert.equal((await put("product_prices", { on: false })).status, 200);
  assert.deepEqual((await put("product_retail", { on: false })).data, { key: "product_retail", on: false, changed: 0, keys: ["product_retail"] });
  assert.equal((await pool.query("SELECT retail_from_excel AS v FROM app_settings WHERE id = 1")).rows[0].v, false);
  assert.equal((await apiRequest("/api/settings", { cookie: adminCookie })).data.retail_from_excel, false);
  assert.equal((await pool.query("SELECT tier_prices_from_excel AS v FROM app_settings WHERE id = 1")).rows[0].v, false);
  assert.equal((await apiRequest("/api/settings", { cookie: adminCookie })).data.tier_prices_from_excel, false);
  const res = await sync({ customers: [], products: [product("PR1", { unit_price_amd: 11000, bronze_price_amd: 11000, retail_price_amd: 12500 })] });
  assert.ok(res.data.skipped.includes("product_prices") && res.data.skipped.includes("product_retail"));
  let p = await prow("PR1");
  assert.deepEqual([Number(p.unit_price_amd), Number(p.erp_unit_price_amd), Number(p.erp_retail_price_amd)], [10000, 11000, 12500]);
  const tierDiff = (await apiRequest("/api/settings/tier-price-differences", { cookie: adminCookie })).data.products.length;
  assert.equal((await one("product_prices")).differences, tierDiff);
  assert.ok(tierDiff >= 1);
  // the old path (an older phone) turns it on: same store, same log
  const old = await apiRequest("/api/settings", { method: "PATCH", cookie: adminCookie, body: { tier_prices_from_excel: true } });
  assert.equal(old.data.tier_prices_from_excel, true);
  assert.equal(old.data.tier_prices_changed, tierDiff);
  assert.equal((await one("product_prices")).on, true);
  assert.equal(Number((await prow("PR1")).unit_price_amd), 11000);
  assert.deepEqual((await pool.query("SELECT value FROM excel_sync_switch_log WHERE key = 'product_prices' ORDER BY id")).rows.map((r) => r.value), [false, true]);

  // retail: while off the app's retail price stays; on applies Excel's at once, through either path
  assert.equal(Number((await prow("PR1")).retail_price_amd), 12000);
  assert.equal((await one("product_retail")).on, false);
  assert.ok((await one("product_retail")).differences >= 1);
  const on = await put("product_retail", { on: true });
  assert.ok(on.data.changed >= 1);
  assert.equal((await apiRequest("/api/settings", { cookie: adminCookie })).data.retail_from_excel, true);
  assert.equal(Number((await prow("PR1")).retail_price_amd), 12500);
  const oldOff = await apiRequest("/api/settings", { method: "PATCH", cookie: adminCookie, body: { retail_from_excel: false } });
  assert.equal(oldOff.data.retail_from_excel, false);
  assert.equal((await one("product_retail")).on, false);
});

test("customer_tier: off = the app's tier stays, Excel's is stored; on applies it with an audit row; a competitor is never touched", async () => {
  const c1 = await createCustomer({ created_by: admin.id, erp_customer_id: `${RUN}-C1` });
  const c2 = await createCustomer({ created_by: admin.id, erp_customer_id: `${RUN}-C2` });
  const cust = (tier1, tier2) => [{ erp_customer_id: `${RUN}-C1`, customer_name: "Tier Shop 1", debt_amd: 0, erp_tier: tier1 }, { erp_customer_id: `${RUN}-C2`, customer_name: "Tier Shop 2", debt_amd: 0, erp_tier: tier2 }];
  const tier = async (id) => (await pool.query("SELECT customer_tier, erp_tier FROM customers WHERE id = $1", [id])).rows[0];
  await sync({ customers: cust("bronze", "bronze") });
  assert.deepEqual(await tier(c1.id), { customer_tier: "bronze", erp_tier: "bronze" });
  await pool.query("UPDATE customers SET customer_tier = 'competitor' WHERE id = $1", [c2.id]);
  const before = (await one("customer_tier")).differences;
  await put("customer_tier", { on: false });
  const auditBefore = await count("customer_level_audit", "customer_id = ANY($1)", [[c1.id, c2.id]]);
  const res = await sync({ customers: cust("gold", "silver") });
  assert.ok(res.data.skipped.includes("customer_tier"));
  assert.deepEqual(await tier(c1.id), { customer_tier: "bronze", erp_tier: "gold" });
  assert.deepEqual(await tier(c2.id), { customer_tier: "competitor", erp_tier: "silver" });
  assert.equal(await count("customer_level_audit", "customer_id = ANY($1)", [[c1.id, c2.id]]), auditBefore, "no tier change is logged while off");
  assert.equal((await one("customer_tier")).differences, before + 1, "the competitor is not a difference");
  const on = await put("customer_tier", { on: true });
  assert.equal(on.data.changed, before + 1);
  assert.equal((await tier(c1.id)).customer_tier, "gold");
  assert.equal((await tier(c2.id)).customer_tier, "competitor");
  const audit = (await pool.query("SELECT old_tier, new_tier, changed_by FROM customer_level_audit WHERE customer_id = $1 ORDER BY id DESC LIMIT 1", [c1.id])).rows[0];
  assert.deepEqual(audit, { old_tier: "bronze", new_tier: "gold", changed_by: admin.id });
});

test("customer_region_legal: off = the two fill-only-empty steps are skipped; on = the next sync fills them", async () => {
  const c = await createCustomer({ created_by: admin.id, erp_customer_id: `${RUN}-R1` });
  await pool.query("UPDATE customers SET region = NULL, subregion = NULL, tin = NULL, legal_name = NULL WHERE id = $1", [c.id]);
  const body = { customers: [{ erp_customer_id: `${RUN}-R1`, customer_name: "Region Shop", debt_amd: 0, region: "Yerevan", subregion: "Kentron", tin: "01234567", legal_name: "Region Shop LLC" }] };
  const row = async () => (await pool.query("SELECT region, tin, legal_name FROM customers WHERE id = $1", [c.id])).rows[0];
  await put("customer_region_legal", { on: false });
  assert.ok((await sync(body)).data.skipped.includes("customer_region_legal"));
  assert.deepEqual(await row(), { region: null, tin: null, legal_name: null });
  assert.deepEqual((await put("customer_region_legal", { on: true })).data, { key: "customer_region_legal", on: true, changed: 0, keys: ["customer_region_legal"] });
  await sync(body);
  const filled = await row();
  assert.ok(filled.region, "the region is filled again");
  assert.deepEqual([filled.tin, filled.legal_name], ["01234567", "Region Shop LLC"]);
});

test("raw-data switches of the main sync: off = the table is untouched and the key is listed as skipped; back on = the big-drop guard is not tripped", async () => {
  const customers = (n) => Array.from({ length: n }, (_, i) => ({ erp_customer_id: `${RUN}-D${i}`, customer_name: `Debt Shop ${i}`, debt_amd: 1000 + i }));
  const orderLines = (n, tag) => Array.from({ length: n }, (_, i) => ({ erp_customer_id: `${RUN}-D0`, order_id: `${RUN}-${tag}${i}`, date: "2031-01-05", product_id: "P1", qty: 1, revenue_amd: 100 }));
  const cashLines = (n) => Array.from({ length: n }, (_, i) => ({ erp_customer_id: `${RUN}-D0`, date: "2031-01-06", amount_amd: 500 + i }));
  const perf = (sales) => [{ rep_name: `${RUN} Rep`, monthly: [{ month: "2031-01-01", sales_amd: sales, collected_amd: 1, budget_amd: 2 }] }];
  const volume = (liters) => [{ channel_code: "TR", month: "2031-01-01", brand: `${RUN}Brand`, liters }];
  const full = (c, o, k, sales, liters, tag) => ({ customers: customers(c), order_lines: orderLines(o, tag), cashflow_lines: cashLines(k), sales_performance: perf(sales), brand_volume: volume(liters) });
  const snapshot = async () => ({
    debt: await count("erp_customer_data", "erp_customer_id LIKE $1", [`${RUN}-D%`]),
    orders: (await pool.query("SELECT order_id FROM erp_order_lines WHERE erp_customer_id = $1 ORDER BY order_id", [`${RUN}-D0`])).rows.map((r) => r.order_id).join(","),
    cash: await count("erp_cashflow_lines", "erp_customer_id = $1", [`${RUN}-D0`]),
    sales: Number((await pool.query("SELECT sales_amd FROM sales_performance WHERE rep_name = $1", [`${RUN} Rep`])).rows[0]?.sales_amd ?? -1),
    liters: Number((await pool.query("SELECT liters FROM perf_actuals_brand_monthly WHERE brand = $1", [`${RUN}Brand`])).rows[0]?.liters ?? -1),
  });
  const good = await guardedSync(full(120, 80, 70, 1000, 50, "A"));
  assert.equal(good.status, 200, JSON.stringify(good.data));
  const kept = await snapshot();
  assert.deepEqual([kept.debt, kept.cash, kept.sales, kept.liters], [120, 70, 1000, 50]);
  const firstSeen = await count("erp_customer_first_seen", "erp_customer_id LIKE $1", [`${RUN}-N%`]);
  assert.equal(firstSeen, 0);

  const RAW = ["customer_debt", "sales_lines", "customer_payments", "sales_results", "brand_volume"];
  for (const key of RAW) assert.equal((await put(key, { on: false, confirm_risk: true })).status, 200, key);
  // a much smaller file while off: nothing is compared, nothing is wiped, nothing is refused
  const small = await guardedSync({ ...full(3, 2, 1, 2000, 99, "B"), customers: [{ erp_customer_id: `${RUN}-N1`, customer_name: "New while off", debt_amd: 5 }] });
  assert.equal(small.status, 200, JSON.stringify(small.data));
  for (const key of RAW) assert.ok(small.data.skipped.includes(key), key);
  assert.deepEqual(await snapshot(), kept, "every raw table is exactly as it was");
  assert.equal(await count("erp_customer_first_seen", "erp_customer_id = $1", [`${RUN}-N1`]), 1, "a customer's first-seen month is still written");
  const run = (await pool.query("SELECT counts FROM erp_sync_runs ORDER BY id DESC LIMIT 1")).rows[0].counts;
  assert.deepEqual([run.customers, run.customers_with_debt, run.order_lines, run.cashflow_lines], [null, null, null, null], "a skipped table has no count in the run");

  // back on: nothing to apply; the next sync is compared with the last sync that really wrote the tables (120 / 80 / 70), not with the small file
  for (const key of RAW) {
    const back = await put(key, { on: true });
    assert.deepEqual([back.status, back.data.on, back.data.changed], [200, true, 0], key);
  }
  const again = await guardedSync(full(118, 79, 69, 3000, 77, "C"));
  assert.equal(again.status, 200, JSON.stringify(again.data));
  for (const key of RAW) assert.ok(!again.data.skipped.includes(key), key);
  const after = await snapshot();
  assert.deepEqual([after.debt, after.cash, after.sales, after.liters], [118, 69, 3000, 77]);
  assert.match(after.orders, new RegExp(`${RUN}-C0`));
  // ... and the guard still works: a real big drop after that is refused
  const drop = await guardedSync(full(10, 79, 69, 3000, 77, "C"));
  assert.equal(drop.status, 422);
  await pool.query("UPDATE app_settings SET erp_sync_refusals = '{}' WHERE id = 1");
});

test("the bot's own endpoints answer 'skipped' while their switch is off and change nothing; uploads by hand are refused with 409", async () => {
  const accountant = others.accountant;
  const ledgerRows = [{ date: "2031-02-01", amount: 1000, currency: "AMD", for: "Oil order", id: "", source: "Cash ITest", info: `${RUN} one`, amount_amd: 1000 }];
  const purchaseRows = [{ invoice_id: `${RUN}-INV`, date: "2031-02-02", supplier: "ITest Supplier", product_id: "P1", qty: 5, cost_usd: 10, amount_amd: 19000 }];
  const report = (date) => ({ report_date: date, sales: { day_amd: 5 }, payments: {}, balance: {} });
  const post = (path, body) => apiRequest(`/api/erp-sync/${path}`, { method: "POST", body, headers: KEY });
  const SKIPPED = { ok: true, skipped: true, reason: "switched_off" };

  // on (default): they work as before
  assert.equal((await post("cashflow-ledger", { rows: ledgerRows })).data.rows, 1);
  assert.equal((await post("purchases", { rows: purchaseRows })).status, 200);
  assert.equal((await post("daily-report", report("2031-03-01"))).data.synced, true);
  const before = { ledger: await count("cash_entries", "origin = 'excel'"), purchases: await count("erp_purchase_lines"), reports: await count("erp_daily_report"), cashSyncs: await count("cash_syncs"), attempts: await count("erp_sync_attempts") };

  for (const key of ["cash_ledger", "purchases", "daily_report"]) assert.equal((await put(key, { on: false, confirm_risk: true })).status, 200, key);
  for (const [path, body] of [["cashflow-ledger", { rows: [...ledgerRows, { ...ledgerRows[0], info: `${RUN} two` }] }], ["purchases", { rows: [] }], ["daily-report", report("2031-03-02")]]) {
    const res = await post(path, body);
    assert.equal(res.status, 200, path);
    assert.deepEqual(res.data, SKIPPED, path);
  }
  // System health shows the feed as switched off, not as stale
  const feed = (await apiRequest("/api/system-health", { cookie: adminCookie })).data.erp.sources.find((x) => x.key === "erp_daily_report");
  assert.deepEqual([feed.switched_off, feed.stale], [true, false]);
  assert.equal((await apiRequest("/api/erp-sync/purchases", { method: "POST", body: { rows: [] }, headers: { "X-Sync-Key": "wrong", "x-e2e-rate-limit-bypass": "itest-bypass" } })).status, 401, "the sync key is still checked first");

  // by hand: 409 with a plain reason, for a role that may otherwise upload
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Cashflow").addRow(["Date", "Amount", "Currency", "For", "ID", "Source", "Info"]);
  const form = async () => {
    const f = new FormData();
    f.set("file", new Blob([Buffer.from(await wb.xlsx.writeBuffer())], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "itest.xlsx");
    return f;
  };
  for (const path of ["/api/cashflow/import", "/api/purchases/import-excel"]) {
    const res = await apiFormRequest(path, { cookie: accountant, form: await form() });
    assert.equal(res.status, 409, path);
    assert.equal(res.data.code, "excel_switch_off", path);
    assert.match(res.data.error, /switched off/, path);
  }
  assert.equal((await apiFormRequest("/api/cashflow/import", { cookie: others.sales_manager, form: await form() })).status, 403, "the role is still checked first");
  const after = { ledger: await count("cash_entries", "origin = 'excel'"), purchases: await count("erp_purchase_lines"), reports: await count("erp_daily_report"), cashSyncs: await count("cash_syncs"), attempts: await count("erp_sync_attempts") };
  assert.deepEqual(after, before, "nothing changed and no failed attempt was recorded (the bot raises no alarm)");

  // back on: the same pushes are stored again
  for (const key of ["cash_ledger", "purchases", "daily_report"]) assert.equal((await put(key, { on: true })).data.changed, 0, key);
  assert.equal((await post("daily-report", report("2031-03-02"))).data.synced, true);
  assert.equal(await count("erp_daily_report"), before.reports + 1);
  assert.equal((await post("purchases", { rows: purchaseRows })).status, 200);
  assert.notEqual((await apiFormRequest("/api/purchases/import-excel", { cookie: accountant, form: await form() })).status, 409);
});

test("the freshness alarm does not call a table 'stalled' when its switch is off", async () => {
  const { SOURCES } = await import("../../src/erp/erpSyncMonitor.js");
  const keys = new Set(EXCEL_SWITCHES.map((s) => s.key));
  for (const s of SOURCES.filter((x) => x.excelSwitch)) assert.ok(keys.has(s.excelSwitch), s.key);
  assert.deepEqual(SOURCES.filter((x) => x.excelSwitch).map((x) => x.excelSwitch), ["customer_debt", "sales_results", "brand_volume"]);
});

// every switch on, whatever an earlier test left (as in `before`)
const allOn = () => pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");

// ---- review of 2026-12-17 ----------------------------------------------------------------------------------------------------------------

test("the linked books: debt, sales lines, payments, the Cashflow sheet and the stock switch together, in one change, each logged", async () => {
  assert.deepEqual(LINKED_BOOKS, ["customer_debt", "sales_lines", "customer_payments", "cash_ledger", "product_stock"]);
  await allOn();
  const rows = (await list()).switches;
  for (const s of rows) assert.deepEqual(s.linked, LINKED_BOOKS.includes(s.key) ? LINKED_BOOKS : undefined, s.key);
  for (const s of rows.filter((x) => x.linked)) assert.equal(s.needs_confirm, true, s.key);
  await sync({ customers: [], products: [product("LK1", { stock_qty: 10 })] });
  await pool.query("DELETE FROM excel_sync_switch_log");

  for (const first of LINKED_BOOKS) {
    // off: confirm_risk is needed whichever of the five is tapped, and without it none of them moves
    assert.equal((await put(first, { on: false })).data.error, "confirm_risk_required", first);
    const untouched = await getExcelSwitches();
    assert.ok(LINKED_BOOKS.every((k) => untouched[k] === true), first);
    const off = await put(first, { on: false, confirm_risk: true }, ceoCookie);
    assert.equal(off.status, 200, first);
    assert.deepEqual(off.data, { key: first, on: false, changed: 0, keys: LINKED_BOOKS }, first);
    let state = await getExcelSwitches();
    for (const s of EXCEL_SWITCHES) assert.equal(state[s.key], !LINKED_BOOKS.includes(s.key), `${first}: ${s.key}`);
    let log = (await pool.query("SELECT key, value, applied_count FROM excel_sync_switch_log ORDER BY id")).rows;
    assert.deepEqual(log.map((r) => r.key), LINKED_BOOKS, `${first}: one log row for each of the five`);
    assert.ok(log.every((r) => r.value === false && r.applied_count === null));
    // the same again: nothing changes, nothing is logged twice
    assert.equal((await put(first, { on: false, confirm_risk: true })).status, 200);
    assert.equal(await count("excel_sync_switch_log"), 5, first);

    // while off, a sync writes none of the five and Excel's stock waits beside the app's
    const res = await sync({ customers: [{ erp_customer_id: `${RUN}-LKC`, customer_name: "Linked Shop", debt_amd: 7 }], order_lines: [], cashflow_lines: [], products: [product("LK1", { stock_qty: first === LINKED_BOOKS[0] ? 3 : 10 })] });
    for (const k of LINKED_BOOKS.filter((x) => x !== "cash_ledger")) assert.ok(res.data.skipped.includes(k), `${first}: ${k}`);
    assert.equal(await count("erp_customer_data", "erp_customer_id = $1", [`${RUN}-LKC`]), 0, first);

    // on: any of the five turns all five on; only the stock has values to apply
    const other = LINKED_BOOKS[(LINKED_BOOKS.indexOf(first) + 2) % 5];
    const diff = (await one("product_stock")).differences;
    const on = await put(other, { on: true });
    assert.deepEqual(on.data, { key: other, on: true, changed: diff, keys: LINKED_BOOKS }, `${first} -> ${other}`);
    state = await getExcelSwitches();
    for (const s of EXCEL_SWITCHES) assert.equal(state[s.key], true, `${first}: ${s.key} is on again`);
    log = (await pool.query("SELECT key, value, applied_count FROM excel_sync_switch_log ORDER BY id OFFSET 5")).rows;
    assert.deepEqual(log.map((r) => [r.key, r.value, r.applied_count]), LINKED_BOOKS.map((k) => [k, true, k === "product_stock" ? diff : 0]), first);
    await pool.query("DELETE FROM excel_sync_switch_log");
  }
  assert.equal((await prow("LK1")).stock_qty, 10);

  // one notice for the five (the text is what a test can read: Telegram is never called in a test run)
  const notice = excelSwitchNotice(LINKED_BOOKS, false, 0, " (Tester)");
  for (const k of LINKED_BOOKS) assert.equal(notice.split(EXCEL_SWITCHES.find((s) => s.key === k).label).length, 2, `${k} is named once`);
  assert.equal(notice.split("\n• ").length, 6);
  assert.equal(excelSwitchNotice(["product_identity"], true, 3).includes("•"), false);
});

test("product_active on: a product that left the workbook keeps the status the app gave it (Excel's stored status is only the last upload's)", async () => {
  await sync({ customers: [], products: [product("GONE1"), product("GONE2")] });
  assert.equal((await prow("GONE1")).erp_active, true);
  assert.equal((await put("product_active", { on: false })).status, 200);
  // GONE1 leaves the workbook; the app then switches it off by hand
  await sync({ customers: [], products: [product("GONE2", { active: false })] });
  await pool.query("UPDATE products SET active = false WHERE erp_product_id = $1", [`${RUN}-GONE1`]);
  let gone = await prow("GONE1");
  assert.deepEqual([gone.erp_active, gone.erp_stock_qty], [null, null], "not in the last upload: no stored Excel status or stock");
  assert.equal((await prow("GONE2")).erp_active, false);
  assert.equal((await one("product_active")).differences, 1, "only the product the last upload names");
  assert.equal((await put("product_active", { on: true })).data.changed, 1);
  gone = await prow("GONE1");
  assert.equal(gone.active, false, "not brought back");
  assert.equal((await prow("GONE2")).active, false);
});

test("customers.erp_tier is never stale: a blank tier in the upload clears it, and so does linking the customer to another Excel customer", async () => {
  const c = await createCustomer({ created_by: admin.id, erp_customer_id: `${RUN}-T1` });
  const stored = async () => (await pool.query("SELECT customer_tier, erp_tier FROM customers WHERE id = $1", [c.id])).rows[0];
  const up = (tier) => sync({ customers: [{ erp_customer_id: `${RUN}-T1`, customer_name: "Stale Tier Shop", debt_amd: 0, ...(tier === undefined ? {} : { erp_tier: tier }) }] });
  await up("gold");
  assert.deepEqual(await stored(), { customer_tier: "gold", erp_tier: "gold" });
  await put("customer_tier", { on: false });
  await pool.query("UPDATE customers SET customer_tier = 'silver' WHERE id = $1", [c.id]);
  for (const blank of [undefined, "", "platinum"]) {
    await up("gold");
    assert.equal((await stored()).erp_tier, "gold");
    await up(blank);
    assert.equal((await stored()).erp_tier, null, `tier ${JSON.stringify(blank)} in the upload`);
  }
  const base = (await one("customer_tier")).differences;
  await up("gold");
  assert.equal((await one("customer_tier")).differences, base + 1);

  // linked to another Excel customer in the app (customer edit): the stored tier was the old customer's (T2 is a customer the Excel has:
  // plan X3b, a code is 5 digits or known to the Excel)
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id) VALUES ($1) ON CONFLICT DO NOTHING", [`${RUN}-T2`]);
  const patch = await apiRequest(`/api/customers/${c.id}`, { method: "PATCH", cookie: adminCookie, body: { erp_customer_id: `${RUN}-T2` } });
  assert.equal(patch.status, 200, JSON.stringify(patch.data));
  assert.deepEqual(await stored(), { customer_tier: "silver", erp_tier: null });
  assert.equal((await one("customer_tier")).differences, base);
  // ... unlinked, by any writer (the rule is a trigger on the column)
  await up("gold"); // T1 is no longer this customer's: nothing is stored
  assert.equal((await stored()).erp_tier, null);
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [c.id, `${RUN}-T1`]);
  await up("gold");
  assert.equal((await stored()).erp_tier, "gold");
  await pool.query("UPDATE customers SET erp_customer_id = NULL WHERE id = $1", [c.id]);
  assert.equal((await stored()).erp_tier, null);
  // an edit that does not touch the link keeps it
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [c.id, `${RUN}-T1`]);
  await up("bronze");
  await pool.query("UPDATE customers SET erp_customer_id = $2, name = 'Renamed Shop' WHERE id = $1", [c.id, `${RUN}-T1`]);
  assert.equal((await stored()).erp_tier, "bronze");
  assert.equal((await put("customer_tier", { on: true })).data.changed >= 1, true);
  assert.equal((await stored()).customer_tier, "bronze");
});

test("product_stock on: the stock's moment (products.synced_at) becomes the last sync that carried products", async () => {
  await sync({ customers: [], products: [product("SY1", { stock_qty: 10 }), product("SY2", { stock_qty: 20 })] });
  await put("product_stock", { on: false, confirm_risk: true });
  await pool.query("UPDATE products SET synced_at = now() - interval '9 days', stock_changed_at = now() - interval '9 days' WHERE erp_product_id LIKE $1", [`${RUN}-SY%`]);
  const frozen = await prow("SY1");
  await sync({ customers: [], products: [product("SY1", { stock_qty: 6 }), product("SY2", { stock_qty: 20 })] });
  assert.deepEqual((await prow("SY1")).synced_at, frozen.synced_at, "it stands still while the switch is off");
  // a later run WITHOUT products is not the stock's moment
  const lastWithProducts = (await pool.query("SELECT MAX(at) AS at FROM erp_sync_runs WHERE jsonb_typeof(counts->'products') = 'number'")).rows[0].at;
  await sync({ customers: [] });
  assert.ok((await pool.query("SELECT MAX(at) AS at FROM erp_sync_runs")).rows[0].at > lastWithProducts);
  const before = new Date();
  assert.equal((await put("product_stock", { on: true })).data.changed, 1);
  const [a, b] = [await prow("SY1"), await prow("SY2")];
  assert.equal(a.stock_qty, 6);
  assert.deepEqual(a.synced_at, lastWithProducts, "the changed product: the moment of Excel's quantity, not the moment of the tap");
  assert.ok(a.synced_at < before);
  assert.ok(a.stock_changed_at >= before, "the quantity changed now");
  assert.deepEqual(b.synced_at, lastWithProducts, "the same quantity in app and Excel is Excel's of that sync too");
  assert.deepEqual(b.stock_changed_at, frozen.stock_changed_at, "... and it did not change");
});

test("a product a sync CREATES while product_codes / product_pack are off still gets Excel's codes and pack data; an existing one keeps the app's", async () => {
  await sync({ customers: [], products: [product("NW1")] });
  for (const key of ["product_codes", "product_pack"]) assert.equal((await put(key, { on: false })).status, 200, key);
  await pool.query("UPDATE products SET hc_code = NULL, sku = NULL, pack_cost_usd = NULL WHERE erp_product_id = $1", [`${RUN}-NW1`]);
  const res = await sync({ customers: [], products: [product("NW1", { hc_code: "1111", sku: "X-1", pack_cost_usd: 99 }), product("NW2", { hc_code: "2222", sku: "X-2", pack_cost_usd: 60, items_per_pack: 6, pack_netto_kg: 5, size_l: 1 })] });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const created = await prow("NW2");
  assert.deepEqual([created.hc_code, created.sku], ["2222", "X-2"]);
  assert.deepEqual([created.pack_cost_usd, created.items_per_pack, created.pack_netto_kg, created.size_l].map(Number), [60, 6, 5, 1]);
  const existing = await prow("NW1");
  assert.deepEqual([existing.hc_code, existing.sku, existing.pack_cost_usd], [null, null, null], "an existing product keeps the app's values, empty ones too");
  assert.deepEqual([existing.erp_hc_code, existing.erp_sku, Number(existing.erp_pack_cost_usd)], ["1111", "X-1", 99]);
  // the next sync no longer treats NW2 as new
  await pool.query("UPDATE products SET sku = 'APP-SKU' WHERE erp_product_id = $1", [`${RUN}-NW2`]);
  await sync({ customers: [], products: [product("NW1"), product("NW2", { sku: "X-9" })] });
  assert.equal((await prow("NW2")).sku, "APP-SKU");
  for (const key of ["product_codes", "product_pack"]) await put(key, { on: true });
});

test("the sync's answer: *_synced is 0 for a block whose switch is off, and stays absent for a block that was not sent", async () => {
  const body = {
    customers: [{ erp_customer_id: `${RUN}-Z1`, customer_name: "Zero Shop", debt_amd: 1 }],
    order_lines: [{ erp_customer_id: `${RUN}-Z1`, order_id: `${RUN}-Z1`, date: "2031-01-05", product_id: "P1", qty: 1, revenue_amd: 100 }],
    cashflow_lines: [{ erp_customer_id: `${RUN}-Z1`, date: "2031-01-06", amount_amd: 500 }],
    sales_performance: [{ rep_name: `${RUN} Zero Rep`, monthly: [{ month: "2031-01-01", sales_amd: 1, collected_amd: 1, budget_amd: 2 }] }],
    brand_volume: [{ channel_code: "TR", month: "2031-01-01", brand: `${RUN}Zero`, liters: 5 }],
    products: [product("Z1")],
  };
  await allOn();
  const on = (await sync(body)).data;
  for (const k of ["synced", "order_lines_synced", "cashflow_lines_synced", "sales_performance_synced", "products_synced", "brand_volume_synced"]) assert.ok(on[k] >= 1, `${k} = ${on[k]}`);
  assert.deepEqual(on.skipped, []);
  await put("customer_debt", { on: false, confirm_risk: true });
  for (const key of ["sales_results", "brand_volume"]) await put(key, { on: false, confirm_risk: true });
  const off = (await sync(body)).data;
  assert.deepEqual([off.synced, off.order_lines_synced, off.cashflow_lines_synced, off.sales_performance_synced, off.brand_volume_synced], [0, 0, 0, 0, 0]);
  assert.equal(off.products_synced, 1, "products are always read (their own switches decide field by field)");
  const bare = (await sync({ customers: body.customers })).data;
  for (const k of ["order_lines_synced", "cashflow_lines_synced", "sales_performance_synced", "products_synced", "brand_volume_synced"]) assert.equal(k in bare, false, k);
  assert.equal(bare.synced, 0);
  for (const key of ["customer_debt", "sales_results", "brand_volume"]) await put(key, { on: true });
});

test("product_active off: a product the app keeps active still gets Excel's name and prices when Excel marks it inactive; a new inactive one is not created", async () => {
  await sync({ customers: [], products: [product("IN1"), product("IN3")] });
  // ON (as always): an Excel-inactive product is left out of the upsert, then hidden by the status step
  await sync({ customers: [], products: [product("IN3", { active: false, name: "Renamed While Inactive" })] });
  assert.deepEqual([(await prow("IN3")).name, (await prow("IN3")).active], ["Switch Oil IN3", false]);

  assert.equal((await put("product_active", { on: false })).status, 200);
  const res = await sync({ customers: [], products: [product("IN1", { active: false, name: "Switch Oil IN1 New Name", unit_price_amd: 12345 }), product("IN2", { active: false })] });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const kept = await prow("IN1");
  assert.deepEqual([kept.active, kept.name, Number(kept.unit_price_amd), kept.erp_active], [true, "Switch Oil IN1 New Name", 12345, false]);
  assert.equal(await prow("IN2"), undefined, "an Excel-inactive product the app does not have is still not created");
  await put("product_active", { on: true });
});

test("robustness: a failure to read the switches is a recorded sync failure; a failing side-column step never fails the sync", async () => {
  const failures = () => count("erp_sync_attempts", "endpoint = '/api/erp-sync' AND ok = false");
  const before = await failures();
  const runsBefore = await count("erp_sync_runs");
  await pool.query("ALTER TABLE app_settings RENAME COLUMN excel_sync_switches TO excel_sync_switches_x");
  let res;
  try {
    res = await sync({ customers: [] });
  } finally {
    await pool.query("ALTER TABLE app_settings RENAME COLUMN excel_sync_switches_x TO excel_sync_switches");
  }
  assert.equal(res.status, 500);
  assert.equal(await failures(), before + 1, "System health shows the failure");
  assert.equal(await count("erp_sync_runs"), runsBefore);

  // the three side-column steps: the columns are gone, the sync still does all of its real work and says what it skipped
  const c = await createCustomer({ created_by: admin.id, erp_customer_id: `${RUN}-RBC` });
  await sync({ customers: [], products: [product("RB1", { stock_qty: 1 })] });
  await pool.query("ALTER TABLE customers RENAME COLUMN erp_tier TO erp_tier_x");
  await pool.query("ALTER TABLE products RENAME COLUMN erp_stock_qty TO erp_stock_qty_x");
  await pool.query("ALTER TABLE products RENAME COLUMN erp_size_l TO erp_size_l_x");
  try {
    res = await sync({ customers: [{ erp_customer_id: `${RUN}-RBC`, customer_name: "Robust Shop", debt_amd: 9, erp_tier: "gold" }], products: [product("RB1", { stock_qty: 8, name: "Switch Oil RB1 v2", pack_cost_usd: 77 })] });
  } finally {
    await pool.query("ALTER TABLE customers RENAME COLUMN erp_tier_x TO erp_tier");
    await pool.query("ALTER TABLE products RENAME COLUMN erp_stock_qty_x TO erp_stock_qty");
    await pool.query("ALTER TABLE products RENAME COLUMN erp_size_l_x TO erp_size_l");
  }
  assert.equal(res.status, 200, JSON.stringify(res.data));
  for (const label of ["store Excel customer tiers", "store Excel product values", "store Excel pack values"]) assert.ok(res.data.warnings.some((w) => w.startsWith(label)), label);
  const p = await prow("RB1");
  assert.deepEqual([p.stock_qty, p.name, Number(p.pack_cost_usd)], [8, "Switch Oil RB1 v2", 77]);
  assert.equal((await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [c.id])).rows[0].customer_tier, "gold");
  assert.equal(await count("erp_customer_data", "erp_customer_id = $1", [`${RUN}-RBC`]), 1);
  assert.equal((await sync({ customers: [], products: [product("RB1", { stock_qty: 8 })] })).data.warnings, undefined, "and the next sync is clean");
});

test("a big-drop refusal of the Cashflow sheet is not shown as open while that sheet's switch is off", async () => {
  const { getSyncGuard, LEDGER, MAIN } = await import("../../src/erp/erpSyncGuard.js");
  const refusals = { [LEDGER]: { at: new Date(Date.now() + 60000).toISOString(), reason: "Big drop: rows 500 → 3" }, [MAIN]: { at: new Date(Date.now() + 60000).toISOString(), reason: "Big drop: customers 500 → 3" } };
  await pool.query("UPDATE app_settings SET erp_sync_refusals = $1 WHERE id = 1", [JSON.stringify(refusals)]);
  try {
    let guard = await getSyncGuard();
    assert.deepEqual(guard.refusals.map((r) => r.endpoint), [MAIN, LEDGER]);
    assert.deepEqual(guard.switched_off, []);
    await put("cash_ledger", { on: false, confirm_risk: true });
    guard = await getSyncGuard();
    assert.deepEqual(guard.refusals.map((r) => r.endpoint), [MAIN], "the main sync's own refusal is still shown");
    assert.deepEqual(guard.switched_off, [LEDGER]);
    const status = (await apiRequest("/api/erp-sync/status", { cookie: adminCookie })).data;
    assert.deepEqual(status.guard.switched_off, [LEDGER]);
    await pool.query("UPDATE app_settings SET erp_sync_refusals = erp_sync_refusals - $1::text WHERE id = 1", [MAIN]);
    assert.equal((await getSyncGuard()).refused_open, false, "nothing stays open only because of the switched-off sheet");
    // on again: a refusal no good push has answered is shown again
    await put("cash_ledger", { on: true });
    guard = await getSyncGuard();
    assert.deepEqual([guard.refusals.map((r) => r.endpoint), guard.switched_off], [[LEDGER], []]);
  } finally {
    await pool.query("UPDATE app_settings SET erp_sync_refusals = '{}' WHERE id = 1");
    await put("cash_ledger", { on: true });
  }
});

// ---- the "from Excel" lock follows the LAST upload (review 2026-12-17; step A2) ------------------------------------------------------------
test("a product or customer that left the workbook keeps no stored Excel value: not locked, no difference, nothing applied when a switch is turned on", async () => {
  await pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");
  const SIDE = ["erp_name", "erp_brand", "erp_unit", "erp_family", "erp_stock_qty", "erp_active", "erp_hc_code", "erp_sku", "erp_unit_price_amd", "erp_bronze_price_amd", "erp_silver_price_amd", "erp_gold_price_amd", "erp_retail_price_amd", "erp_pack_cost_usd", "erp_items_per_pack", "erp_pack_netto_kg", "erp_size_l"];
  const c1 = await createCustomer({ created_by: admin.id, erp_customer_id: `${RUN}-L1` });
  const c2 = await createCustomer({ created_by: admin.id, erp_customer_id: `${RUN}-L2` });
  const cust = (id) => ({ erp_customer_id: `${RUN}-${id}`, customer_name: `Left Shop ${id}`, debt_amd: 0, erp_tier: "bronze" });
  const ctier = async (id) => (await pool.query("SELECT customer_tier, erp_tier FROM customers WHERE id = $1", [id])).rows[0];
  assert.equal((await sync({ customers: [cust("L1"), cust("L2")], products: [product("LEFT1", { retail_price_amd: 12000 }), product("LEFT2", { retail_price_amd: 12000 })] })).status, 200);
  let on = await getExcelSwitches();
  let left = await prow("LEFT1");
  for (const col of SIDE) assert.notEqual(left[col], null, `${col} is stored while the product is in the upload`);
  const ALL = ["active", "bronze_price_amd", "family", "gold_price_amd", "hc_code", "items_per_pack", "pack_cost_usd", "pack_netto_kg", "retail_price_amd", "silver_price_amd", "size_l", "sku", "stock_qty", "unit_price_amd"];
  assert.deepEqual(excelLockedFields("product", left, on).sort(), ALL);
  assert.equal((await apiRequest(`/api/products/${left.id}`, { method: "PATCH", cookie: adminCookie, body: { silver_price_amd: 9100 } })).status, 409);
  assert.deepEqual(await ctier(c1.id), { customer_tier: "bronze", erp_tier: "bronze" });
  assert.equal((await apiRequest(`/api/customers/${c1.id}`, { method: "PATCH", cookie: adminCookie, body: { customer_tier: "gold" } })).status, 409);

  // an upload WITHOUT products and customers clears nothing
  assert.equal((await sync({ customers: [] })).status, 200);
  assert.notEqual((await prow("LEFT1")).erp_unit_price_amd, null);
  assert.equal((await ctier(c1.id)).erp_tier, "bronze");

  // LEFT1 and customer L1 leave the workbook
  const diffsBefore = Object.fromEntries((await list()).switches.map((s) => [s.key, s.differences]));
  assert.equal((await sync({ customers: [cust("L2")], products: [product("LEFT2", { retail_price_amd: 12000 })] })).status, 200);
  left = await prow("LEFT1");
  for (const col of SIDE) assert.equal(left[col], null, `${col} is cleared for a product that left the workbook`);
  const stays = await prow("LEFT2");
  for (const col of SIDE) assert.notEqual(stays[col], null, `${col} stays for a product in the upload`);
  assert.deepEqual(excelLockedFields("product", left, on), []);
  assert.deepEqual(excelLockedFields("product", stays, on).sort(), ALL);
  assert.deepEqual(await ctier(c1.id), { customer_tier: "bronze", erp_tier: null });
  assert.equal((await ctier(c2.id)).erp_tier, "bronze");
  assert.deepEqual((await apiRequest(`/api/products/${left.id}`, { cookie: adminCookie })).data.excel_locked, []);
  assert.deepEqual((await apiRequest(`/api/customers/${c1.id}`, { cookie: adminCookie })).data.excel_locked, []);

  // the app is their editor now, every field
  const edit = await apiRequest(`/api/products/${left.id}`, { method: "PATCH", cookie: adminCookie, body: { unit_price_amd: 10500, bronze_price_amd: 10500, silver_price_amd: 9100, retail_price_amd: 12900, family: "GTX", hc_code: "1111", pack_cost_usd: 55, stock_qty: 3 } });
  assert.equal(edit.status, 200, JSON.stringify(edit.data));
  assert.equal((await apiRequest(`/api/customers/${c1.id}`, { method: "PATCH", cookie: adminCookie, body: { customer_tier: "gold" } })).status, 200);
  assert.equal((await apiRequest(`/api/customers/${c2.id}`, { method: "PATCH", cookie: adminCookie, body: { customer_tier: "gold" } })).status, 409, "the customer still in the workbook stays locked");
  // ... and none of it is a difference from Excel
  const diffsAfter = Object.fromEntries((await list()).switches.map((s) => [s.key, s.differences]));
  for (const key of ["product_identity", "product_prices", "product_retail", "product_active", "product_codes", "product_pack", "product_stock", "customer_tier"]) assert.equal(diffsAfter[key], diffsBefore[key], `differences of ${key}`);
  // ... nor applied when the switches are turned off and on again
  for (const key of ["product_identity", "product_prices", "product_retail", "product_codes", "product_pack", "customer_tier"]) {
    assert.equal((await put(key, { on: false })).status, 200, key);
    const back = await put(key, { on: true });
    assert.equal(back.status, 200, key);
    assert.equal(back.data.changed, diffsBefore[key], `turning ${key} on changes exactly the differences shown`);
  }
  left = await prow("LEFT1");
  assert.deepEqual([Number(left.unit_price_amd), Number(left.silver_price_amd), Number(left.retail_price_amd), left.family, left.hc_code, Number(left.pack_cost_usd)], [10500, 9100, 12900, "GTX", "1111", 55]);
  assert.equal((await ctier(c1.id)).customer_tier, "gold");

  // back in the workbook: stored and locked again
  assert.equal((await sync({ customers: [cust("L1"), cust("L2")], products: [product("LEFT1", { retail_price_amd: 12000 }), product("LEFT2", { retail_price_amd: 12000 })] })).status, 200);
  on = await getExcelSwitches();
  assert.deepEqual(excelLockedFields("product", await prow("LEFT1"), on).sort(), ALL);
  assert.equal((await ctier(c1.id)).erp_tier, "bronze");
});

test("the pack data is locked only while the uploads carry pack data for the product", async () => {
  await pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");
  const PACK = ["items_per_pack", "pack_cost_usd", "pack_netto_kg", "size_l"];
  const noPack = { pack_cost_usd: null, items_per_pack: null, pack_netto_kg: null, size_l: null };
  // an upload without any pack data (an older bot): nothing is stored, the app's pack data is not locked
  assert.equal((await sync({ customers: [], products: [product("NOPACK1", noPack)] })).status, 200);
  const on = await getExcelSwitches();
  let p = await prow("NOPACK1");
  assert.deepEqual(PACK.filter((f) => excelLockedFields("product", p, on).includes(f)), []);
  assert.ok(excelLockedFields("product", p, on).includes("unit_price_amd"), "the rest is locked as always");
  const res = await apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: adminCookie, body: { pack_cost_usd: 61, items_per_pack: 12 } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  // the same product in an upload that carries pack data: locked
  assert.equal((await sync({ customers: [], products: [product("NOPACK1")] })).status, 200);
  p = await prow("NOPACK1");
  assert.deepEqual(PACK.filter((f) => excelLockedFields("product", p, on).includes(f)), PACK);
  assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: adminCookie, body: { pack_cost_usd: 62 } })).status, 409);
});
