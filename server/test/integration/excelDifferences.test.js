// The differences screen of the Excel sync switches (docs/data-simplification-plan.md step A3; server/src/erp/excelDifferences.js):
// per switch, the records where the app and Excel differ with both values, and "take Excel's value" for single records. The list is
// exactly what the count on the switch counts and what turning the switch on would change; taking one record changes that record and
// that switch's fields only, with the side effects of turning the switch on (tier audit, landing cost, price history) and a trace row.
// Global state (the app_settings switches; totals over every product and customer of the database): listed in isolated-tests.txt.
process.env.E2E_RATE_LIMIT_BYPASS_TOKEN = "itest-bypass";

import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { countExcelDifferences, getExcelSwitches, EXCEL_SWITCHES } from "../../src/erp/excelSwitches.js";
import { COMPARABLE_KEYS, listExcelDifferences, takeExcelValues } from "../../src/erp/excelDifferences.js";

const RUN = `XD${process.pid}${Date.now() % 100000}`;
let admin, adminCookie, ceoCookie, saved;
const others = {};

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT excel_sync_switches, tier_prices_from_excel, retail_from_excel FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");
  admin = await createUser("admin", { name: "Differences Admin" });
  adminCookie = await loginAs(admin.email);
  ceoCookie = await loginAs((await createUser("ceo")).email);
  for (const role of ["sales_manager", "accountant", "sales_director"]) others[role] = await loginAs((await createUser(role)).email);
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_sync_switches = $1, tier_prices_from_excel = $2, retail_from_excel = $3 WHERE id = 1", [saved.excel_sync_switches, saved.tier_prices_from_excel, saved.retail_from_excel]);
  await pool.query("DELETE FROM excel_take_log");
  await pool.query("DELETE FROM excel_sync_switch_log");
  // by id: some of the test's products are not linked to Excel (no erp_product_id)
  await pool.query("DELETE FROM product_price_history WHERE product_id = ANY($1::int[])", [made]);
  await pool.query("DELETE FROM products WHERE id = ANY($1::int[])", [made]);
  await cleanupAll();
  await stopTestServer();
});

const differences = (key, query = "", cookie = adminCookie) => apiRequest(`/api/settings/excel-sync/${key}/differences${query}`, { cookie });
const take = (key, ids, cookie = adminCookie) => apiRequest(`/api/settings/excel-sync/${key}/take-excel`, { method: "POST", cookie, body: { ids } });
const put = (key, body) => apiRequest(`/api/settings/excel-sync/${key}`, { method: "PUT", cookie: adminCookie, body });
const count = async (key) => (await apiRequest("/api/settings/excel-sync", { cookie: adminCookie })).data.switches.find((s) => s.key === key).differences;
const prow = async (id) => (await pool.query("SELECT * FROM products WHERE id = $1", [id])).rows[0];
const item = async (key, id) => (await differences(key)).data.items.find((i) => i.id === id);
const fieldsOf = async (key, id) => (await item(key, id))?.fields ?? null;
const changesOf = async (key, id) => (await pool.query("SELECT changes FROM excel_take_log WHERE key = $1 AND $2 = ANY(record_ids) ORDER BY id", [key, id])).rows.flatMap((r) => r.changes.filter((c) => c.id === id));
const traces = async (key) => (await pool.query("SELECT record_ids, taken_by FROM excel_take_log WHERE key = $1 ORDER BY id", [key])).rows;

// A product as the Excel sync leaves it: the app's values and Excel's stored ones agree. `over` changes single columns (app or erp_*).
let n = 0;
const made = [];
async function product(name, over = {}) {
  n += 1;
  const base = {
    erp_product_id: `${RUN}-${n}`, name, brand: "Castrol", unit: "4L", family: "Edge", active: true, stock_qty: 10, hc_code: "2710198100", sku: `${RUN}S${n}`,
    unit_price_amd: 10000, bronze_price_amd: 10000, silver_price_amd: 9500, gold_price_amd: 9000, retail_price_amd: 12000,
    pack_cost_usd: 40, items_per_pack: 4, pack_netto_kg: 14, size_l: 4,
  };
  const row = { ...base };
  for (const [k, v] of Object.entries(base)) if (k !== "erp_product_id") row[`erp_${k}`] = v;
  Object.assign(row, over);
  const cols = Object.keys(row);
  const { rows } = await pool.query(`INSERT INTO products (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, cols.map((c) => row[c]));
  made.push(rows[0].id);
  return rows[0].id;
}

test("guards: admin and CEO only, on both routes; unknown and raw-data keys are 404; nothing was changed", async () => {
  const id = await product("Guard Oil", { erp_family: "Magnatec" });
  assert.equal((await differences("product_identity", "", ceoCookie)).status, 200);
  assert.equal((await apiRequest("/api/settings/excel-sync/product_identity/differences")).status, 401);
  assert.equal((await apiRequest("/api/settings/excel-sync/product_identity/take-excel", { method: "POST", body: { ids: [id] } })).status, 401);
  for (const [role, cookie] of Object.entries(others)) {
    assert.equal((await differences("product_identity", "", cookie)).status, 403, `GET ${role}`);
    assert.equal((await take("product_identity", [id], cookie)).status, 403, `POST ${role}`);
  }
  assert.equal((await prow(id)).family, "Edge", "a refused request changed nothing");
  const notComparable = EXCEL_SWITCHES.map((s) => s.key).filter((k) => !COMPARABLE_KEYS.includes(k));
  assert.equal(notComparable.length, 9);
  for (const key of ["nope", ...notComparable]) {
    const list = await differences(key);
    assert.equal(list.status, 404, key);
    assert.equal(list.data.code, "not_comparable", key);
    const taken = await take(key, [id]);
    assert.equal(taken.status, 404, key);
    assert.equal(taken.data.code, "not_comparable", key);
  }
  assert.equal(await listExcelDifferences("customer_debt"), null);
  await assert.rejects(() => takeExcelValues("customer_debt", [id]));
  await assert.rejects(() => takeExcelValues("product_stock", [id]));
  assert.deepEqual(await traces("product_identity"), []);
});

test("take-excel body: 1 to 200 whole-number ids, anything else is 400 and changes nothing", async () => {
  const id = await product("Body Oil", { erp_family: "Magnatec" });
  const bad = [undefined, [], "5", [String(id)], [1.5], [0], [-3], [null], [id, "x"], { 0: id }, Array.from({ length: 201 }, (_, i) => i + 1), [2147483648]];
  for (const ids of bad) {
    const res = await take("product_identity", ids);
    assert.equal(res.status, 400, JSON.stringify(ids)?.slice(0, 40));
    assert.equal(res.data.code, "bad_ids");
  }
  assert.equal((await prow(id)).family, "Edge");
  // 200 ids are fine, the same id twice counts once, an unknown id is nobody's
  const many = await take("product_identity", [id, id, ...Array.from({ length: 198 }, () => 2147483647)]);
  assert.equal(many.status, 200);
  assert.deepEqual(many.data, { key: "product_identity", changed: 1, ids: [id] });
  assert.equal((await prow(id)).family, "Magnatec");
});

test("every comparable switch: the list's total is the count on the switch, and every listed record names at least one field", async () => {
  await product("Total Oil", { erp_family: "GTX", erp_stock_qty: 3, erp_active: false, erp_sku: "OTHER", erp_size_l: 5, erp_unit_price_amd: 11000, erp_retail_price_amd: 13000 });
  const c = await createCustomer({ name: `${RUN} Total shop`, created_by: admin.id, erp_customer_id: `${RUN}T` });
  await pool.query("UPDATE customers SET customer_tier = 'bronze', erp_tier = 'gold' WHERE id = $1", [c.id]);
  assert.equal(COMPARABLE_KEYS.length, 8);
  for (const key of COMPARABLE_KEYS) {
    const { status, data } = await differences(key);
    assert.equal(status, 200, key);
    assert.ok(data.total >= 1, key);
    assert.equal(data.total, await count(key), `${key}: the list and the switch's count agree`);
    assert.equal(data.total, await countExcelDifferences(key), key);
    // (the two price switches count their own lists: what the count, the list, a take and turning the switch on each change is
    // compared record by record in the two "the same records" tests below)
    assert.equal(data.items.length, Math.min(data.total, 200), key);
    for (const i of data.items) {
      assert.ok(Number.isInteger(i.id) && typeof i.label === "string" && i.label.length > 0, key);
      assert.ok(i.fields.length >= 1, `${key}: ${i.label} names what differs`);
      for (const f of i.fields) assert.notDeepEqual(f.app, f.excel, `${key} ${f.field}`);
    }
  }
});

test("product_identity: only the fields that differ and that the switch would change; a hand-edited name is not listed, its family is", async () => {
  const plain = await product("Identity Oil", { erp_name: "Identity Oil Renamed", erp_family: "Magnatec" });
  const edited = await product("Edited By Hand", { manually_edited_at: new Date(), erp_name: "Excel Name", erp_brand: "CASTROL", erp_family: "GTX" });
  const onlyName = await product("Hand Name Only", { manually_edited_at: new Date(), erp_name: "Excel Name 2" });
  const same = await product("Same Oil");
  const blank = await product("Blank Excel", { erp_family: null, erp_name: null });
  const inactive = await product("Inactive Oil", { active: false, erp_active: false, erp_family: "GTX" });
  assert.deepEqual(await fieldsOf("product_identity", plain), [
    { field: "name", app: "Identity Oil", excel: "Identity Oil Renamed" },
    { field: "family", app: "Edge", excel: "Magnatec" },
  ]);
  assert.equal((await item("product_identity", plain)).label, "Castrol Identity Oil 4L");
  assert.deepEqual(await fieldsOf("product_identity", edited), [{ field: "family", app: "Edge", excel: "GTX" }], "name and brand of a product edited by hand stay the app's");
  for (const [id, why] of [[onlyName, "only a hand-edited name differs"], [same, "nothing differs"], [blank, "a blank Excel value is no difference"], [inactive, "not sold any more"]]) {
    assert.equal(await fieldsOf("product_identity", id), null, why);
  }

  // take one: that record, this switch's columns; the other differing record and every other column stay
  const before = await count("product_identity");
  const res = await take("product_identity", [plain]);
  assert.deepEqual(res.data, { key: "product_identity", changed: 1, ids: [plain] });
  let p = await prow(plain);
  assert.deepEqual([p.name, p.family, p.brand, p.unit], ["Identity Oil Renamed", "Magnatec", "Castrol", "4L"]);
  assert.deepEqual([p.stock_qty, p.sku, Number(p.unit_price_amd), p.active], [10, `${RUN}S${n - 5}`, 10000, true]);
  assert.deepEqual([(await prow(edited)).family, (await prow(edited)).name], ["Edge", "Edited By Hand"], "the record that was not taken is untouched");
  assert.equal(await count("product_identity"), before - 1);
  assert.equal(await fieldsOf("product_identity", plain), null, "it left the list");
  // the hand-edited one: its family follows Excel, its name and brand never
  assert.equal((await take("product_identity", [edited, onlyName, same])).data.changed, 1);
  p = await prow(edited);
  assert.deepEqual([p.name, p.brand, p.family], ["Edited By Hand", "Castrol", "GTX"]);
  assert.equal((await prow(onlyName)).name, "Hand Name Only");
  // taking what no longer differs: nothing happens, no error, no trace
  assert.deepEqual((await take("product_identity", [plain, edited])).data, { key: "product_identity", changed: 0, ids: [] });
  assert.deepEqual((await traces("product_identity")).slice(-2), [{ record_ids: [plain], taken_by: admin.id }, { record_ids: [edited], taken_by: admin.id }], "who took which records");
  assert.equal((await getExcelSwitches()).product_identity, true, "the switch itself is never changed by a take");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM excel_sync_switch_log")).rows[0].n, 0, "... and nothing is written to the switches' own log");
});

test("product_active and product_codes: listed with both values; one record taken, the other stays", async () => {
  const off = await product("Status Oil", { erp_active: false });
  const back = await product("Back On Sale", { active: false, erp_active: true });
  assert.deepEqual(await fieldsOf("product_active", off), [{ field: "active", app: true, excel: false }]);
  assert.deepEqual(await fieldsOf("product_active", back), [{ field: "active", app: false, excel: true }], "the status switch also lists products that are off in the app");
  assert.equal((await take("product_active", [back])).data.changed, 1);
  assert.equal((await prow(back)).active, true);
  assert.equal((await prow(off)).active, true, "not taken");

  const codes = await product("Codes Oil", { erp_hc_code: "9999", erp_sku: `${RUN}NEW` });
  const sku = await product("Sku Oil", { erp_sku: `${RUN}NEW2` });
  assert.deepEqual(await fieldsOf("product_codes", codes), [
    { field: "hc_code", app: "2710198100", excel: "9999" },
    { field: "sku", app: (await prow(codes)).sku, excel: `${RUN}NEW` },
  ]);
  assert.deepEqual((await fieldsOf("product_codes", sku)).map((f) => f.field), ["sku"]);
  assert.equal((await take("product_codes", [codes])).data.changed, 1);
  const p = await prow(codes);
  assert.deepEqual([p.hc_code, p.sku, p.family, p.active], ["9999", `${RUN}NEW`, "Edge", true]);
  assert.notEqual((await prow(sku)).sku, `${RUN}NEW2`, "not taken");
  // a record of ANOTHER switch's list is not this switch's to take
  assert.equal((await take("product_codes", [off])).data.changed, 0);
  assert.equal((await prow(off)).active, true);
});

test("product_pack: taking Excel's pack data recalculates the landing cost of that product only", async () => {
  await pool.query("UPDATE app_settings SET landing_calc_enabled = true WHERE id = 1");
  const a = await product("Pack Oil A", { erp_pack_cost_usd: 80, erp_items_per_pack: 12 });
  const b = await product("Pack Oil B", { erp_pack_netto_kg: 11 });
  // the landing cost both have today, from the app's own pack data
  const { applyLandingCosts } = await import("../../src/products/landingCalc.js");
  await applyLandingCosts(pool, null, { productIds: [a, b] });
  const landingA = Number((await prow(a)).landing_cost_amd);
  const landingB = Number((await prow(b)).landing_cost_amd);
  assert.ok(landingA > 0 && landingB > 0);
  assert.deepEqual(await fieldsOf("product_pack", a), [
    { field: "pack_cost_usd", app: 40, excel: 80 },
    { field: "items_per_pack", app: 4, excel: 12 },
  ]);
  assert.equal((await take("product_pack", [a])).data.changed, 1);
  const p = await prow(a);
  assert.deepEqual([p.pack_cost_usd, p.items_per_pack, p.pack_netto_kg, p.size_l].map(Number), [80, 12, 14, 4]);
  assert.notEqual(Number(p.landing_cost_amd), landingA, "the landing cost follows the pack data");
  const q = await prow(b);
  assert.deepEqual([Number(q.pack_netto_kg), Number(q.landing_cost_amd)], [14, landingB], "the other product is untouched");
});

test("product_prices: one product takes exactly the prices turning the switch on would write; the rest keep the app's", async () => {
  await put("product_prices", { on: false });
  const a = await product("Price Oil A", { erp_unit_price_amd: 11000, erp_bronze_price_amd: 11000, erp_gold_price_amd: 9900 });
  const b = await product("Price Oil B", { erp_unit_price_amd: 12000, erp_bronze_price_amd: 12000, erp_silver_price_amd: null });
  assert.deepEqual(await fieldsOf("product_prices", a), [
    { field: "unit_price_amd", app: 10000, excel: 11000 },
    { field: "bronze_price_amd", app: 10000, excel: 11000 },
    { field: "gold_price_amd", app: 9000, excel: 9900 },
  ]);
  assert.deepEqual((await fieldsOf("product_prices", b)).map((f) => f.field), ["unit_price_amd", "bronze_price_amd"], "a price Excel leaves blank is no difference");
  const before = await count("product_prices");
  const res = await take("product_prices", [a]);
  assert.deepEqual(res.data, { key: "product_prices", changed: 1, ids: [a] });
  const taken = await prow(a);
  assert.deepEqual([taken.unit_price_amd, taken.bronze_price_amd, taken.silver_price_amd, taken.gold_price_amd].map(Number), [11000, 11000, 9500, 9900]);
  assert.equal(Number((await prow(b)).unit_price_amd), 10000, "not taken");
  assert.equal(await count("product_prices"), before - 1);
  assert.equal((await getExcelSwitches()).product_prices, false, "the switch stays off");
  const history = (await pool.query("SELECT price_type, changed_by FROM product_price_history WHERE product_id = $1 ORDER BY price_type", [a])).rows;
  assert.ok(history.length >= 1 && history.every((h) => h.changed_by === admin.id), "the price history names the person, as when the switch is turned on");
  // the same product, as turning the switch on writes it: nothing left to change for A; B gets Excel's and keeps its own Silver
  const on = await put("product_prices", { on: true });
  assert.equal(on.data.changed, before - 1);
  const after = await prow(a);
  for (const col of ["unit_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd"]) assert.equal(after[col], taken[col], col);
  const other = await prow(b);
  assert.deepEqual([other.unit_price_amd, other.bronze_price_amd, other.silver_price_amd].map(Number), [12000, 12000, 9500]);
  assert.equal(await count("product_prices"), 0);
});

test("product_retail: taken for one product, with the price history; works with the switch on and off", async () => {
  const a = await product("Retail Oil A", { erp_retail_price_amd: 13000 });
  const b = await product("Retail Oil B", { erp_retail_price_amd: 14000 });
  const none = await product("Retail Oil C", { erp_retail_price_amd: null });
  assert.equal((await getExcelSwitches()).product_retail, true);
  assert.deepEqual(await fieldsOf("product_retail", a), [{ field: "retail_price_amd", app: 12000, excel: 13000 }]);
  assert.equal(await fieldsOf("product_retail", none), null);
  // switch ON
  assert.equal((await take("product_retail", [a, none])).data.changed, 1);
  assert.deepEqual([Number((await prow(a)).retail_price_amd), Number((await prow(a)).unit_price_amd)], [13000, 10000]);
  assert.equal(Number((await prow(b)).retail_price_amd), 12000, "not taken");
  const { rows: [h] } = await pool.query("SELECT old_value, new_value, changed_by, note FROM product_price_history WHERE product_id = $1 AND price_type = 'retail'", [a]);
  assert.deepEqual([Number(h.old_value), Number(h.new_value), h.changed_by], [12000, 13000, admin.id]);
  assert.match(h.note, /differences screen/);
  // switch OFF
  await put("product_retail", { on: false });
  assert.equal((await take("product_retail", [b])).data.changed, 1);
  assert.equal(Number((await prow(b)).retail_price_amd), 14000);
  assert.equal((await getExcelSwitches()).product_retail, false);
  assert.equal(await fieldsOf("product_retail", b), null);
  await put("product_retail", { on: true });
});

test("product_stock: listed, never taken record by record (409), with the switch on or off", async () => {
  const id = await product("Stock Oil", { erp_stock_qty: 4 });
  assert.deepEqual(await fieldsOf("product_stock", id), [{ field: "stock_qty", app: 10, excel: 4 }]);
  for (const on of [true, false]) {
    if (!on) assert.equal((await put("product_stock", { on: false, confirm_risk: true })).status, 200);
    const res = await take("product_stock", [id]);
    assert.equal(res.status, 409);
    assert.equal(res.data.code, "stock_take_not_allowed");
    assert.equal((await prow(id)).stock_qty, 10);
  }
  // ... not even with a bad body: the answer is about the stock, not about the ids
  assert.equal((await take("product_stock", "x")).status, 409);
  assert.deepEqual(await traces("product_stock"), []);
  assert.equal((await put("product_stock", { on: true })).status, 200);
  assert.equal((await prow(id)).stock_qty, 4, "the stock follows Excel as a whole, when its switch is turned on");
});

test("customer_tier: a competitor is never listed or taken; one customer taken writes its audit row; switch on and off", async () => {
  const mk = async (name, tier, erpTier) => {
    const c = await createCustomer({ name: `${RUN} ${name}`, created_by: admin.id, erp_customer_id: `${RUN}${name.replace(/\W/g, "")}` });
    await pool.query("UPDATE customers SET customer_tier = $2, erp_tier = $3 WHERE id = $1", [c.id, tier, erpTier]);
    return c.id;
  };
  const a = await mk("Shop A", "bronze", "gold");
  const b = await mk("Shop B", "potential", "silver");
  const rival = await mk("Rival", "competitor", "silver");
  const same = await mk("Same", "gold", "gold");
  const unlinked = (await createCustomer({ name: `${RUN} Unlinked`, created_by: admin.id })).id;
  const tier = async (id) => (await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [id])).rows[0].customer_tier;
  const list = (await differences("customer_tier")).data;
  assert.deepEqual(list.items.find((i) => i.id === a), { id: a, label: `${RUN} Shop A`, fields: [{ field: "customer_tier", app: "bronze", excel: "gold" }] });
  for (const id of [rival, same, unlinked]) assert.equal(list.items.find((i) => i.id === id), undefined);
  const before = await count("customer_tier");

  // switch ON
  const res = await take("customer_tier", [a, rival, same, unlinked]);
  assert.deepEqual(res.data, { key: "customer_tier", changed: 1, ids: [a] });
  assert.deepEqual([await tier(a), await tier(b), await tier(rival)], ["gold", "potential", "competitor"]);
  const { rows: audit } = await pool.query("SELECT customer_id, old_tier, new_tier, reason, changed_by FROM customer_level_audit WHERE customer_id = ANY($1::int[])", [[a, b, rival, same]]);
  assert.deepEqual(audit, [{ customer_id: a, old_tier: "bronze", new_tier: "gold", reason: "Tier from ERP workbook (taken on the differences screen)", changed_by: admin.id }]);
  assert.equal(await count("customer_tier"), before - 1);
  // switch OFF: the same
  await put("customer_tier", { on: false });
  assert.equal((await take("customer_tier", [b], ceoCookie)).data.changed, 1);
  assert.equal(await tier(b), "silver");
  assert.equal((await getExcelSwitches()).customer_tier, false);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM customer_level_audit WHERE customer_id = $1", [b])).rows[0].n, 1);
  assert.equal((await take("customer_tier", [a, b])).data.changed, 0, "nothing differs any more");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM customer_level_audit WHERE customer_id = ANY($1::int[])", [[a, b]])).rows[0].n, 2, "no second audit row");
  assert.deepEqual((await traces("customer_tier")).map((r) => r.record_ids), [[a], [b]]);
  await put("customer_tier", { on: true });
});

test("pages: limit and offset walk the whole list once, in a stable order (label, then id)", async () => {
  const ids = [];
  for (const name of ["Page Oil C", "Page Oil A", "Page Oil B", "Page Oil A", "Page Oil D"]) ids.push(await product(name, { erp_hc_code: "1111" }));
  const all = (await differences("product_codes")).data;
  assert.ok(all.total >= 5);
  const walked = [];
  for (let offset = 0; offset < all.total; offset += 2) {
    const page = (await differences("product_codes", `?limit=2&offset=${offset}`)).data;
    assert.equal(page.total, all.total);
    assert.ok(page.items.length <= 2);
    walked.push(...page.items.map((i) => i.id));
  }
  assert.deepEqual(walked, all.items.map((i) => i.id), "the pages are the list, each record once");
  const mine = all.items.filter((i) => ids.includes(i.id));
  assert.deepEqual(mine.map((i) => i.label), ["Castrol Page Oil A 4L", "Castrol Page Oil A 4L", "Castrol Page Oil B 4L", "Castrol Page Oil C 4L", "Castrol Page Oil D 4L"]);
  assert.ok(mine[0].id < mine[1].id, "the same label: by id");
  assert.deepEqual((await differences("product_codes", `?offset=${all.total}`)).data, { total: all.total, items: [] });
  // a limit or offset that is no whole number falls back to the first page of 200; more than 200 is 200
  for (const q of ["?limit=abc&offset=-1", "?limit=0", "?limit=9999"]) {
    const page = await differences("product_codes", q);
    assert.equal(page.status, 200, q);
    assert.equal(page.data.items.length, q === "?limit=0" ? 1 : Math.min(all.total, 200), q);
  }
  // the price lists page the same way
  await pool.query("UPDATE products SET erp_retail_price_amd = 15000 WHERE id = ANY($1::int[])", [ids]);
  const retail = (await differences("product_retail", "?limit=2&offset=1")).data;
  const whole = (await differences("product_retail")).data;
  assert.deepEqual(retail.items, whole.items.slice(1, 3));
  assert.equal(retail.total, whole.total);
});

test("two takes of the same record at once change it once", async () => {
  const id = await product("Twice Oil", { erp_retail_price_amd: 13500 });
  const results = await Promise.all([take("product_retail", [id]), take("product_retail", [id]), take("product_retail", [id])]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.equal(results.reduce((sum, r) => sum + r.data.changed, 0), 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_price_history WHERE product_id = $1", [id])).rows[0].n, 1, "one line in the price history");
  assert.equal((await traces("product_retail")).filter((r) => r.record_ids.includes(id)).length, 1);
});

// ---- the count, the list, single takes and turning the switch on are about the SAME records (review 2026-12-17) -------------------------
// Two identical sets of products, each with every case that once made the numbers disagree: `takes` is taken record by record,
// `switched` is left to the switch. Returns the ids by case.
async function priceCases(kind, name) {
  const retail = kind === "retail";
  const differs = retail ? { erp_retail_price_amd: 13000 } : { erp_unit_price_amd: 11000, erp_bronze_price_amd: 11000 };
  return {
    // listed, and changed
    plain: await product(`${name} plain`, differs),
    // (retail) no retail price of its own: the price on screen is the standard price, which is not Excel's
    ...(retail ? { noRetailDiffers: await product(`${name} no retail, differs`, { retail_price_amd: null, erp_retail_price_amd: 13000 }) } : {}),
    // (prices) Excel leaves Silver blank and gives another Gold: the Gold differs, the Silver is the app's
    ...(retail ? {} : { blankSilver: await product(`${name} blank silver`, { erp_silver_price_amd: null, erp_gold_price_amd: 9900 }) }),
    // never listed, never changed by a person's take or by the switch:
    inactive: await product(`${name} inactive`, { active: false, erp_active: false, ...differs }),
    unlinked: await product(`${name} unlinked`, { ...differs, erp_product_id: null }),
    ...(retail
      ? {
          // no retail price of its own and the standard price IS Excel's: the screen already shows Excel's price
          noRetailSame: await product(`${name} no retail, same`, { retail_price_amd: null, unit_price_amd: 13000, erp_unit_price_amd: 13000, erp_retail_price_amd: 13000 }),
          excelBlank: await product(`${name} excel blank`, { erp_retail_price_amd: null }),
        }
      : {
          // the workbook row had no base price: the sync skips such a row's prices
          noBase: await product(`${name} no base`, { erp_unit_price_amd: null, erp_bronze_price_amd: 11000 }),
          onlyBlank: await product(`${name} only blanks`, { erp_bronze_price_amd: null, erp_silver_price_amd: null, erp_gold_price_amd: null }),
        }),
    same: await product(`${name} same`),
  };
}
const PRICE_COLS = ["unit_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd", "retail_price_amd"];
const priceRow = async (id) => {
  const p = await prow(id);
  return PRICE_COLS.map((c) => (p[c] === null ? null : Number(p[c])));
};

for (const [key, kind, listedCases] of [["product_retail", "retail", ["plain", "noRetailDiffers"]], ["product_prices", "prices", ["plain", "blankSilver"]]]) {
  test(`${key}: count = list = single takes = what turning the switch on changes (inactive, unlinked, blank and equal-on-screen records are none of them)`, async () => {
    // nothing differs at the start: every difference below is this test's
    await put(key, { on: true });
    assert.equal(await count(key), 0);
    assert.equal((await put(key, { on: false })).status, 200);
    const takes = await priceCases(kind, `Same ${kind} T`);
    const switched = await priceCases(kind, `Same ${kind} S`);
    const listedIds = [takes, switched].flatMap((set) => listedCases.map((c) => set[c])).sort((x, y) => x - y);
    const everyId = [...Object.values(takes), ...Object.values(switched)];
    const before = new Map();
    for (const id of everyId) before.set(id, await priceRow(id));

    // the count and the list
    const list = (await differences(key)).data;
    assert.deepEqual(list.items.map((i) => i.id).sort((x, y) => x - y), listedIds, "exactly the listed cases, of both sets");
    assert.equal(list.total, listedIds.length);
    assert.equal(await count(key), listedIds.length);
    assert.equal(await countExcelDifferences(key), listedIds.length);

    // single takes, one request per record of the first set (listed or not): the sum is its listed records
    let sum = 0;
    for (const [name, id] of Object.entries(takes)) {
      const res = await take(key, [id]);
      assert.equal(res.status, 200, name);
      assert.equal(res.data.changed, listedCases.includes(name) ? 1 : 0, `take ${name}`);
      sum += res.data.changed;
      if (!listedCases.includes(name)) assert.deepEqual(await priceRow(id), before.get(id), `${name} is untouched by a take`);
    }
    assert.equal(sum, listedCases.length);
    assert.equal(await count(key), listedCases.length, "the second set is still to do");
    for (const id of Object.values(switched)) assert.deepEqual(await priceRow(id), before.get(id), "the set that was not taken is untouched");

    // turning the switch on changes exactly what is still listed
    const on = await put(key, { on: true });
    assert.equal(on.status, 200);
    assert.equal(on.data.changed, listedCases.length, "turning on changed exactly the records the count showed");
    assert.equal(await count(key), 0);
    // (the prices switch also lists the products set in the app by a price proposal, plan step B6: none here)
    assert.deepEqual((await differences(key)).data, key === "product_prices" ? { total: 0, items: [], app_set: [] } : { total: 0, items: [] });
    for (const name of Object.keys(switched)) {
      const got = await priceRow(switched[name]);
      assert.deepEqual(got, await priceRow(takes[name]), `${name}: the switch wrote what the single take wrote`);
      if (!listedCases.includes(name)) assert.deepEqual(got, before.get(switched[name]), `${name} is untouched by the switch`);
    }
    // what was written
    if (kind === "retail") {
      assert.equal(Number((await prow(switched.plain)).retail_price_amd), 13000);
      assert.equal(Number((await prow(switched.noRetailDiffers)).retail_price_amd), 13000);
      assert.equal((await prow(switched.noRetailSame)).retail_price_amd, null);
    } else {
      assert.deepEqual((await priceRow(switched.plain)).slice(0, 4), [11000, 11000, 9500, 9000]);
      assert.deepEqual((await priceRow(switched.blankSilver)).slice(0, 4), [10000, 10000, 9500, 9900]);
    }
  });
}

test("a take leaves its values: per record, each field's value before and Excel's value taken (retail without a price of its own, base price, tier)", async () => {
  // a retail price that was empty in the app: the price history gets its first line, and the take log holds the price on screen before
  const noRetail = await product("Trail Retail Oil", { retail_price_amd: null, erp_retail_price_amd: 13000 });
  assert.equal((await take("product_retail", [noRetail])).data.changed, 1);
  assert.deepEqual(await changesOf("product_retail", noRetail), [{ id: noRetail, fields: [{ field: "retail_price_amd", from: 10000, to: 13000 }] }]);
  const { rows: history } = await pool.query("SELECT old_value, new_value, changed_by, note FROM product_price_history WHERE product_id = $1 AND price_type = 'retail'", [noRetail]);
  assert.equal(history.length, 1, "the first retail price is in the price history too");
  assert.deepEqual([history[0].old_value, Number(history[0].new_value), history[0].changed_by], [null, 13000, admin.id]);

  // the base price is in no price history (it never was): the take log is its trail
  await put("product_prices", { on: false });
  const priced = await product("Trail Price Oil", { erp_unit_price_amd: 11000, erp_gold_price_amd: 9900 });
  const other = await product("Trail Price Oil 2", { erp_unit_price_amd: 12000 });
  assert.equal((await take("product_prices", [priced, other])).data.changed, 2);
  assert.deepEqual(await changesOf("product_prices", priced), [{ id: priced, fields: [{ field: "unit_price_amd", from: 10000, to: 11000 }, { field: "gold_price_amd", from: 9000, to: 9900 }] }]);
  assert.deepEqual(await changesOf("product_prices", other), [{ id: other, fields: [{ field: "unit_price_amd", from: 10000, to: 12000 }] }]);
  await put("product_prices", { on: true });

  // text fields, and only the fields that were taken (the hand-edited name is not one of them)
  const named = await product("Trail Name", { manually_edited_at: new Date(), erp_name: "Excel Trail Name", erp_family: "GTX" });
  await take("product_identity", [named]);
  assert.deepEqual(await changesOf("product_identity", named), [{ id: named, fields: [{ field: "family", from: "Edge", to: "GTX" }] }]);

  const c = await createCustomer({ name: `${RUN} Trail shop`, created_by: admin.id, erp_customer_id: `${RUN}TR` });
  await pool.query("UPDATE customers SET customer_tier = 'bronze', erp_tier = 'gold' WHERE id = $1", [c.id]);
  await take("customer_tier", [c.id]);
  assert.deepEqual(await changesOf("customer_tier", c.id), [{ id: c.id, fields: [{ field: "customer_tier", from: "bronze", to: "gold" }] }]);
  // a take that changed nothing leaves no row, and so no values
  await take("customer_tier", [c.id]);
  assert.equal((await changesOf("customer_tier", c.id)).length, 1);
});

test("two takes at once, other switches: a customer's tier gets one audit row, a product's codes one trace", async () => {
  const c = await createCustomer({ name: `${RUN} Twice shop`, created_by: admin.id, erp_customer_id: `${RUN}TW` });
  await pool.query("UPDATE customers SET customer_tier = 'potential', erp_tier = 'silver' WHERE id = $1", [c.id]);
  const tiers = await Promise.all([take("customer_tier", [c.id]), take("customer_tier", [c.id], ceoCookie), take("customer_tier", [c.id])]);
  assert.deepEqual(tiers.map((r) => r.status), [200, 200, 200]);
  assert.equal(tiers.reduce((sum, r) => sum + r.data.changed, 0), 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM customer_level_audit WHERE customer_id = $1", [c.id])).rows[0].n, 1);
  assert.equal((await changesOf("customer_tier", c.id)).length, 1);

  const id = await product("Twice Codes Oil", { erp_hc_code: "7777" });
  const other = await product("Twice Codes Oil 2", { erp_hc_code: "8888" });
  // overlapping sets of ids, in both orders
  const codes = await Promise.all([take("product_codes", [id, other]), take("product_codes", [other, id]), take("product_codes", [id])]);
  assert.deepEqual(codes.map((r) => r.status), [200, 200, 200]);
  assert.equal(codes.reduce((sum, r) => sum + r.data.changed, 0), 2, "each of the two records changed once");
  assert.deepEqual([(await prow(id)).hc_code, (await prow(other)).hc_code], ["7777", "8888"]);
  assert.deepEqual(await changesOf("product_codes", id), [{ id, fields: [{ field: "hc_code", from: "2710198100", to: "7777" }] }]);
  assert.equal((await changesOf("product_codes", other)).length, 1);
});
