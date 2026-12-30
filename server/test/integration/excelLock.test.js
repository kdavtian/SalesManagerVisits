// The "from Excel" lock (docs/data-simplification-plan.md step A2; server/src/erp/excelSwitches.js excelLockedFields): while an Excel
// sync switch is on, the fields the next sync would overwrite cannot be changed in the app -- by any writer (product PATCH and
// deactivate, bulk price edit, HC code list, price-list import, purchase price alert, customer PATCH, customer edit requests). A locked
// field sent with its current value is no change; a request that changes one saves nothing. Unlinked records, competitors and fields
// Excel holds no value for stay editable. The switches are company-wide (app_settings): listed in isolated-tests.txt.
import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, trackProduct, apiRequest, apiFormRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { excelLockedChanges, excelLockedFields, getExcelSwitches } from "../../src/erp/excelSwitches.js";

const RUN = `XL${process.pid}${Date.now() % 100000}`;
let admin, adminCookie, saved;
const cookies = {};
let seq = 0;

const ALL_ON = () => pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");
// one switch off, through the app's own endpoint (raw-data switches are not touched here)
const turn = async (key, on) => assert.equal((await apiRequest(`/api/settings/excel-sync/${key}`, { method: "PUT", cookie: adminCookie, body: { on, confirm_risk: true } })).status, 200, `switch ${key}`);

// A product as the Excel sync leaves it: linked, the app's values equal to Excel's stored ones, never edited by hand.
const LINKED = {
  brand: "Castrol", unit: "4L", family: "Edge", unit_price_amd: 10000, bronze_price_amd: 9800, silver_price_amd: 9500, gold_price_amd: 9000, retail_price_amd: 12000,
  active: true, hc_code: "2710198100", pack_cost_usd: 40, items_per_pack: 4, pack_netto_kg: 14, size_l: 4, stock_qty: 10,
};
async function makeProduct(extra = {}, { linked = true, side = {} } = {}) {
  seq += 1;
  const p = { name: `${RUN} Oil ${seq}`, sku: `${RUN}S${seq}`, ...LINKED, ...extra };
  const erp = linked
    ? {
        erp_product_id: `${RUN}-${seq}`, erp_family: p.family, erp_unit_price_amd: p.unit_price_amd, erp_bronze_price_amd: p.bronze_price_amd, erp_silver_price_amd: p.silver_price_amd,
        erp_gold_price_amd: p.gold_price_amd, erp_retail_price_amd: p.retail_price_amd, erp_active: p.active, erp_hc_code: p.hc_code, erp_sku: p.sku, erp_stock_qty: p.stock_qty,
        erp_pack_cost_usd: p.pack_cost_usd, erp_items_per_pack: p.items_per_pack, erp_pack_netto_kg: p.pack_netto_kg, erp_size_l: p.size_l, ...side,
      }
    : {};
  const row = { ...p, ...erp };
  const cols = Object.keys(row);
  const { rows } = await pool.query(`INSERT INTO products (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, Object.values(row));
  trackProduct(rows[0].id);
  return rows[0];
}
const prow = async (id) => (await pool.query("SELECT * FROM products WHERE id = $1", [id])).rows[0];
const patch = (id, body, cookie = adminCookie) => apiRequest(`/api/products/${id}`, { method: "PATCH", cookie, body });
// what must not move when a request is refused (updated_at and manually_edited_at included)
const stored = (row) => JSON.stringify(row);

let repId;
test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT excel_sync_switches, tier_prices_from_excel, retail_from_excel FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  await ALL_ON();
  admin = await createUser("admin", { name: "Lock Admin" });
  adminCookie = await loginAs(admin.email);
  for (const role of ["ceo", "sales_manager", "sales_director", "accountant", "operations_director"]) {
    const user = await createUser(role);
    if (role === "sales_manager") repId = user.id;
    cookies[role] = await loginAs(user.email);
    cookies[`${role}_id`] = user.id;
  }
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_sync_switches = $1, tier_prices_from_excel = $2, retail_from_excel = $3 WHERE id = 1", [saved?.excel_sync_switches ?? {}, saved?.tier_prices_from_excel ?? true, saved?.retail_from_excel ?? false]);
  await pool.query("DELETE FROM excel_sync_switch_log");
  await pool.query("DELETE FROM purchase_price_alerts WHERE invoice_key LIKE $1", [`${RUN}%`]);
  await pool.query("DELETE FROM customer_edit_requests WHERE customer_id IN (SELECT id FROM customers WHERE erp_customer_id LIKE $1 OR name LIKE $1)", [`${RUN}%`]);
  await pool.query("DELETE FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE name LIKE $1)", [`${RUN}%`]);
  await pool.query("DELETE FROM products WHERE name LIKE $1", [`${RUN}%`]);
  await cleanupAll();
  await stopTestServer();
});

// ---- the rule itself ---------------------------------------------------------------------------------------------------------------------
const PRODUCT_FIELDS = {
  family: "product_identity",
  unit_price_amd: "product_prices", bronze_price_amd: "product_prices", silver_price_amd: "product_prices", gold_price_amd: "product_prices",
  retail_price_amd: "product_retail",
  active: "product_active",
  hc_code: "product_codes", sku: "product_codes",
  pack_cost_usd: "product_pack", items_per_pack: "product_pack", pack_netto_kg: "product_pack", size_l: "product_pack",
  stock_qty: "product_stock",
};

test("which fields are locked: a linked product while the switch is on and Excel holds a value; never name, brand or unit", async () => {
  const on = await getExcelSwitches();
  const p = await makeProduct();
  assert.deepEqual(excelLockedFields("product", p, on).sort(), Object.keys(PRODUCT_FIELDS).sort());
  for (const f of ["name", "brand", "unit", "net_cost_amd", "description"]) assert.ok(!excelLockedFields("product", p, on).includes(f), f);
  // each switch governs exactly its own fields
  for (const key of new Set(Object.values(PRODUCT_FIELDS))) {
    const left = excelLockedFields("product", p, { ...on, [key]: false });
    assert.deepEqual(left.sort(), Object.keys(PRODUCT_FIELDS).filter((f) => PRODUCT_FIELDS[f] !== key).sort(), key);
  }
  // made in the app (no erp_product_id): the sync never writes it
  assert.deepEqual(excelLockedFields("product", await makeProduct({}, { linked: false }), on), []);
  // linked, but Excel holds nothing for it except pack data (blank cells never overwrite): only the pack data, which the sync writes as the workbook has it
  const NO_SIDE = { erp_family: null, erp_unit_price_amd: null, erp_bronze_price_amd: null, erp_silver_price_amd: null, erp_gold_price_amd: null, erp_retail_price_amd: null, erp_active: null, erp_hc_code: null, erp_sku: null, erp_stock_qty: null };
  const bare = await makeProduct({}, { side: NO_SIDE });
  assert.deepEqual(excelLockedFields("product", bare, on).sort(), ["items_per_pack", "pack_cost_usd", "pack_netto_kg", "size_l"]);
  // one pack value from Excel is enough for all four (the sync writes the four together, blanks too) ...
  const onePack = await makeProduct({}, { side: { ...NO_SIDE, erp_pack_cost_usd: null, erp_items_per_pack: null, erp_pack_netto_kg: null } });
  assert.deepEqual(excelLockedFields("product", onePack, on).sort(), ["items_per_pack", "pack_cost_usd", "pack_netto_kg", "size_l"]);
  // ... and none (the product left the workbook, or the uploads carry no pack data) = the pack data is the app's
  const gone = await makeProduct({}, { side: { ...NO_SIDE, erp_pack_cost_usd: null, erp_items_per_pack: null, erp_pack_netto_kg: null, erp_size_l: null } });
  assert.deepEqual(excelLockedFields("product", gone, on), []);
  const freed = await patch(gone.id, { pack_cost_usd: 55, unit_price_amd: 10100, family: "GTX" });
  assert.equal(freed.status, 200, JSON.stringify(freed.data));
  assert.deepEqual([Number((await prow(gone.id)).pack_cost_usd), Number((await prow(gone.id)).unit_price_amd), (await prow(gone.id)).family], [55, 10100, "GTX"]);
  // a blank Silver in Excel: Silver alone is free
  const noSilver = await makeProduct({}, { side: { erp_silver_price_amd: null } });
  assert.ok(!excelLockedFields("product", noSilver, on).includes("silver_price_amd"));
  assert.ok(excelLockedFields("product", noSilver, on).includes("gold_price_amd"));
  // a product Excel marks inactive is locked too (false is a value)
  assert.ok(excelLockedFields("product", await makeProduct({ active: false }), on).includes("active"));
  // the same value is no change: a rounded price, a number as text, spaces, an emptied field against null
  assert.deepEqual(excelLockedChanges("product", { ...p, unit_price_amd: "6363.6364", erp_unit_price_amd: "6363.6364" }, { unit_price_amd: 6364, size_l: "4", hc_code: " 2710198100 ", family: "Edge", active: true }, on), []);
  assert.deepEqual(excelLockedChanges("product", p, { unit_price_amd: 10001, family: "edge", active: false, name: "x" }, on).sort(), ["active", "family", "unit_price_amd"]);
  assert.deepEqual(excelLockedChanges("product", { ...p, gold_price_amd: null }, { gold_price_amd: "" }, on), []);
  assert.deepEqual(excelLockedChanges("product", p, { gold_price_amd: null }, on), ["gold_price_amd"], "emptying a locked price is a change");
});

const NEW_VALUE = {
  family: "Magnatec", unit_price_amd: 11111, bronze_price_amd: 10111, silver_price_amd: 9911, gold_price_amd: 9111, retail_price_amd: 13111, active: false,
  hc_code: "9999", sku: `${RUN}NEW`, pack_cost_usd: 44.5, items_per_pack: 6, pack_netto_kg: 15.5, size_l: 5, stock_qty: 77,
};
const same = (a, b) => (typeof a === "boolean" || typeof b === "boolean" ? a === b : Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && String(a).trim() !== "" ? Number(a) === Number(b) : String(a) === String(b));

for (const [field, key] of Object.entries(PRODUCT_FIELDS)) {
  test(`product ${field}: switch on = 409 and nothing saved, the same value is fine, switch off = saved`, async () => {
    await ALL_ON();
    const p = await makeProduct();
    const before = stored(await prow(p.id));
    // a change, sent together with a field nobody locks: all or nothing
    const refused = await patch(p.id, { [field]: NEW_VALUE[field], description: "should not be saved" });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.code, "excel_locked");
    assert.deepEqual(refused.data.fields, [field]);
    assert.match(refused.data.error, /comes from Excel/);
    assert.equal(stored(await prow(p.id)), before, "nothing was saved");
    // the same value with another field: saved, and the locked field is not written again
    const ok = await patch(p.id, { [field]: field === "sku" ? ` ${p.sku} ` : p[field], description: `kept ${field}` });
    assert.equal(ok.status, 200);
    const after = await prow(p.id);
    assert.equal(after.description, `kept ${field}`);
    assert.ok(same(after[field], p[field]), `${field} unchanged`);
    assert.equal(after.manually_edited_at, null, "a description alone does not mark the product as edited by hand");
    assert.ok(ok.data.excel_locked.includes(field));
    // only the locked field, unchanged: an older app's whole form
    assert.equal((await patch(p.id, { [field]: p[field] })).status, 200);
    // switch off: the app is the editor
    await turn(key, false);
    const saved = await patch(p.id, { [field]: NEW_VALUE[field] });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.ok(same((await prow(p.id))[field], NEW_VALUE[field]), `${field} saved while the switch is off`);
    assert.ok(!saved.data.excel_locked.includes(field));
    await ALL_ON();
  });
}

test("product PATCH: all or nothing, an older app's whole form, a rounded price, name / brand / unit stay editable", async () => {
  await ALL_ON();
  const p = await makeProduct({ unit_price_amd: 6363.6364, bronze_price_amd: 6363.6364 });
  // the short edit sheet of an older app: every field, prices rounded, nothing touched but the name
  const form = { name: `${p.name} renamed`, brand: p.brand, unit: p.unit, unit_price_amd: 6364, bronze_price_amd: 6364, retail_price_amd: 12000, net_cost_amd: null, active: true, viscosity: null };
  const ok = await patch(p.id, form);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  let now = await prow(p.id);
  assert.equal(now.name, `${p.name} renamed`);
  assert.equal(Number(now.unit_price_amd), 6363.6364, "the workbook's exact price was not replaced by the rounded one");
  assert.equal(Number(now.bronze_price_amd), 6363.6364);
  assert.ok(now.manually_edited_at, "a hand edit of the name sticks, as before");
  // the same form with one locked price really changed: nothing is saved, the name neither
  const before = stored(now);
  const refused = await patch(p.id, { ...form, name: "must not be saved", unit_price_amd: 7000, bronze_price_amd: 7000 });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.data.fields.sort(), ["bronze_price_amd", "unit_price_amd"]);
  assert.equal(stored(await prow(p.id)), before);
  // brand and unit: free
  assert.equal((await patch(p.id, { brand: "Lotos", unit: "5L" })).status, 200);
  now = await prow(p.id);
  assert.deepEqual([now.brand, now.unit], ["Lotos", "5L"]);
});

test("a product made in the app, and a linked one Excel holds no code for, stay editable while every switch is on", async () => {
  await ALL_ON();
  const own = await makeProduct({}, { linked: false });
  const res = await patch(own.id, { ...NEW_VALUE, sku: `${RUN}OWN` });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data.excel_locked, []);
  const now = await prow(own.id);
  for (const f of Object.keys(PRODUCT_FIELDS)) if (f !== "sku") assert.ok(same(now[f], NEW_VALUE[f]), f);
  assert.equal(now.sku, `${RUN}OWN`);
  // Excel has no HC code and no SKU for this linked product: both are the app's to set
  const linked = await makeProduct({ hc_code: null }, { side: { erp_hc_code: null, erp_sku: null } });
  const codes = await patch(linked.id, { hc_code: "1234", sku: `${RUN}TYPED` });
  assert.equal(codes.status, 200, JSON.stringify(codes.data));
  assert.deepEqual([(await prow(linked.id)).hc_code, (await prow(linked.id)).sku], ["1234", `${RUN}TYPED`]);
});

test("the forms get the list: product page and Products list for the people who edit, nobody else; who may edit is unchanged", async () => {
  await ALL_ON();
  const p = await makeProduct();
  const page = await apiRequest(`/api/products/${p.id}`, { cookie: adminCookie });
  assert.deepEqual(page.data.excel_locked.sort(), Object.keys(PRODUCT_FIELDS).sort());
  const all = await apiRequest("/api/products/all", { cookie: cookies.accountant });
  assert.deepEqual(all.data.find((x) => x.id === p.id).excel_locked.sort(), Object.keys(PRODUCT_FIELDS).sort());
  // a rep's product page carries no list (and none of Excel's side values)
  const rep = await apiRequest(`/api/products/${p.id}`, { cookie: cookies.sales_manager });
  assert.equal(rep.status, 200);
  assert.equal("excel_locked" in rep.data, false);
  assert.equal("erp_family" in rep.data, false);
  // a switch changed a moment ago is in the next read
  await turn("product_identity", false);
  assert.ok(!(await apiRequest(`/api/products/${p.id}`, { cookie: adminCookie })).data.excel_locked.includes("family"));
  await ALL_ON();
  // RBAC: the role is checked before the lock, for locked and free fields alike
  for (const role of ["sales_manager", "sales_director"]) {
    assert.equal((await patch(p.id, { family: "X" }, cookies[role])).status, 403, role);
    assert.equal((await patch(p.id, { description: "x" }, cookies[role])).status, 403, role);
    assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "DELETE", cookie: cookies[role] })).status, 403, role);
  }
  for (const role of ["ceo", "accountant", "operations_director"]) {
    assert.equal((await patch(p.id, { family: "X" }, cookies[role])).status, 409, role);
    assert.equal((await patch(p.id, { description: `by ${role}` }, cookies[role])).status, 200, role);
  }
  assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "PATCH", body: { family: "X" } })).status, 401);
});

test("deactivate: refused while Excel decides what is sold, allowed for an app product and while the switch is off", async () => {
  await ALL_ON();
  const p = await makeProduct();
  const refused = await apiRequest(`/api/products/${p.id}`, { method: "DELETE", cookie: adminCookie });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "excel_locked");
  assert.deepEqual(refused.data.fields, ["active"]);
  assert.equal((await prow(p.id)).active, true);
  const own = await makeProduct({}, { linked: false });
  assert.equal((await apiRequest(`/api/products/${own.id}`, { method: "DELETE", cookie: adminCookie })).status, 204);
  assert.equal((await prow(own.id)).active, false);
  await turn("product_active", false);
  assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "DELETE", cookie: adminCookie })).status, 204);
  assert.equal((await prow(p.id)).active, false);
  await ALL_ON();
  assert.equal((await apiRequest("/api/products/999999999", { method: "DELETE", cookie: adminCookie })).status, 404);
});

test("bulk price edit: locked products are left out and counted, in the preview and in the apply; all locked = refused", async () => {
  await ALL_ON();
  const brand = `${RUN}Brand`;
  const locked = await makeProduct({ brand });
  const own = await makeProduct({ brand, bronze_price_amd: 5000 }, { linked: false });
  const body = { brand, price_field: "bronze_price_amd", operation: "percent", value: 10 };
  const preview = await apiRequest("/api/products/bulk-price-update", { method: "POST", cookie: adminCookie, body });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.count, 1);
  assert.equal(preview.data.excel_locked, 1);
  assert.deepEqual(preview.data.changes.map((c) => c.id), [own.id]);
  const applied = await apiRequest("/api/products/bulk-price-update", { method: "POST", cookie: adminCookie, body: { ...body, apply: true } });
  assert.equal(applied.status, 200);
  assert.equal(applied.data.excel_locked, 1);
  assert.equal(Number((await prow(own.id)).bronze_price_amd), 5500);
  assert.equal(Number((await prow(locked.id)).bronze_price_amd), 9800);
  assert.equal((await prow(locked.id)).manually_edited_at, null);
  // only locked products chosen: refused, with the count
  const only = await apiRequest("/api/products/bulk-price-update", { method: "POST", cookie: adminCookie, body: { product_ids: [locked.id], price_field: "retail_price_amd", operation: "exact", value: 1, apply: true } });
  assert.equal(only.status, 409);
  assert.equal(only.data.code, "excel_locked");
  assert.deepEqual(only.data.fields, ["retail_price_amd"]);
  assert.equal(Number((await prow(locked.id)).retail_price_amd), 12000);
  // switch off: the same product is changed
  await turn("product_retail", false);
  const off = await apiRequest("/api/products/bulk-price-update", { method: "POST", cookie: adminCookie, body: { product_ids: [locked.id], price_field: "retail_price_amd", operation: "exact", value: 12500, apply: true } });
  assert.equal(off.status, 200);
  assert.equal(off.data.excel_locked, 0);
  assert.equal(Number((await prow(locked.id)).retail_price_amd), 12500);
  await ALL_ON();
});

test("HC code list: a code Excel is in charge of stays and is reported, the others are saved", async () => {
  await ALL_ON();
  const locked = await makeProduct();
  const own = await makeProduct({ hc_code: null }, { linked: false });
  const res = await apiRequest("/api/products/hc-codes", { method: "POST", cookie: adminCookie, body: { mappings: [{ sku: locked.sku, hc_code: "111" }, { sku: own.sku, hc_code: "222" }, { sku: `${RUN}NONE`, hc_code: "333" }, { sku: locked.sku, hc_code: locked.hc_code }] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.excel_locked_skus, [locked.sku]);
  assert.deepEqual(res.data.unknown_skus, [`${RUN}NONE`]);
  assert.equal(res.data.updated, 2, "the free product, and the locked one sent with its own code");
  assert.equal((await prow(locked.id)).hc_code, "2710198100");
  assert.equal((await prow(own.id)).hc_code, "222");
  await turn("product_codes", false);
  const off = await apiRequest("/api/products/hc-codes", { method: "POST", cookie: adminCookie, body: { mappings: [{ sku: locked.sku, hc_code: "111" }] } });
  assert.deepEqual([off.data.updated, off.data.excel_locked_skus], [1, []]);
  assert.equal((await prow(locked.id)).hc_code, "111");
  await ALL_ON();
});

test("price-list import: a row that changes a price Excel is in charge of is shown and left out; the others apply", async () => {
  await ALL_ON();
  const locked = await makeProduct();
  const costOnly = await makeProduct();
  const own = await makeProduct({ bronze_price_amd: 5000, unit_price_amd: 5000, retail_price_amd: 6000 }, { linked: false });
  const form = async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Prices");
    ws.addRow(["Brand", "Product Code", "Product Name", "Package", "Standard Price", "Retail Price", "Net Cost"]);
    ws.addRow([locked.brand, locked.sku, locked.name, locked.unit, 9900, 12000, 7000]); // the Standard (= base and Bronze) price changes: locked
    ws.addRow([costOnly.brand, costOnly.sku, costOnly.name, costOnly.unit, 9800, 12000, 7100]); // only the net cost: no change at all since C5 (the column is ignored)
    ws.addRow([own.brand, own.sku, own.name, own.unit, 5200, 6300, null]);
    const f = new FormData();
    f.set("file", new Blob([Buffer.from(await wb.xlsx.writeBuffer())], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "prices.xlsx");
    return f;
  };
  const preview = await apiFormRequest("/api/products/import/preview", { cookie: adminCookie, form: await form() });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.deepEqual(preview.data.excelLocked.map((r) => [r.productId, r.fields.sort()]), [[locked.id, ["bronze_price_amd", "unit_price_amd"]]]);
  assert.deepEqual(preview.data.changedPrices.map((c) => c.productId).sort(), [own.id]);
  assert.ok(preview.data.unchanged.some((u) => u.productId === costOnly.id), "a net cost alone is no change (plan step C5)");
  assert.ok(preview.data.missingProducts.every((m) => !("erp_family" in m)), "the list of missing products keeps its short shape");
  const applied = await apiFormRequest("/api/products/import/apply", { cookie: adminCookie, form: await form() });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.updated, 1);
  // the result itself says what was left out (count and names), not only the preview
  assert.equal(applied.data.excelLockedCount, 1);
  assert.deepEqual(applied.data.excelLocked.map((r) => [r.productId, r.name]), [[locked.id, locked.name]]);
  const l = await prow(locked.id);
  assert.deepEqual([Number(l.unit_price_amd), Number(l.bronze_price_amd), l.net_cost_amd, l.manually_edited_at], [10000, 9800, null, null], "the locked row was not applied at all");
  const c = await prow(costOnly.id);
  assert.deepEqual([Number(c.unit_price_amd), Number(c.bronze_price_amd), Number(c.retail_price_amd), c.net_cost_amd], [10000, 9800, 12000, null], "untouched; the sheet's net cost is never stored (C5)");
  const o = await prow(own.id);
  assert.deepEqual([Number(o.unit_price_amd), Number(o.bronze_price_amd), Number(o.retail_price_amd)], [5200, 5200, 6300]);
  // switch off: the same file changes the product
  await turn("product_prices", false);
  const off = await apiFormRequest("/api/products/import/apply", { cookie: adminCookie, form: await form() });
  assert.equal(off.status, 200);
  assert.deepEqual([Number((await prow(locked.id)).unit_price_amd), Number((await prow(locked.id)).bronze_price_amd)], [9900, 9900]);
  await ALL_ON();
});

test("purchase price alert: the suggested Silver price cannot be applied while Excel is in charge of it; Keep still works", async () => {
  await ALL_ON();
  const alertFor = async (p, n) =>
    (await pool.query(
      `INSERT INTO purchase_price_alerts (invoice_key, source, invoice_no, invoice_date, product_id, product_name, old_cost_usd, new_cost_usd, silver_amd, suggested_silver_amd)
       VALUES ($1, 'excel', $2, '2031-04-01', $3, $4, 10, 11, $5, 10450) RETURNING id`,
      [`${RUN}-${n}`, `${RUN}-INV${n}`, p.id, p.name, p.silver_price_amd]
    )).rows[0].id;
  // the price as the sheet shows it (since 1.721.0 an open alert is recalculated and rounded, and only the shown price is applied)
  const shown = async (id) => (await apiRequest("/api/purchases/price-alerts", { cookie: cookies.accountant })).data.find((a) => a.id === id).suggested_silver_amd;
  const locked = await makeProduct();
  const a1 = await alertFor(locked, 1);
  const refused = await apiRequest(`/api/purchases/price-alerts/${a1}/apply`, { method: "POST", cookie: cookies.accountant, body: {} });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "excel_locked");
  assert.deepEqual(refused.data.fields, ["silver_price_amd"]);
  assert.equal(Number((await prow(locked.id)).silver_price_amd), 9500);
  assert.equal((await pool.query("SELECT resolved FROM purchase_price_alerts WHERE id = $1", [a1])).rows[0].resolved, null, "the alert stays open");
  assert.equal((await apiRequest(`/api/purchases/price-alerts/${a1}/keep`, { method: "POST", cookie: cookies.accountant, body: {} })).status, 200);
  // Excel has no Silver price for this one: applied
  const free = await makeProduct({}, { side: { erp_silver_price_amd: null } });
  const a2 = await alertFor(free, 2);
  const pricea2 = await shown(a2);
  assert.ok(pricea2 > 9500);
  assert.equal((await apiRequest(`/api/purchases/price-alerts/${a2}/apply`, { method: "POST", cookie: cookies.accountant, body: { expected: pricea2 } })).status, 200);
  assert.equal(Number((await prow(free.id)).silver_price_amd), pricea2);
  // switch off: applied for the Excel product too
  const p3 = await makeProduct();
  const a3 = await alertFor(p3, 3);
  const pricea3 = await shown(a3);
  assert.ok(pricea3 > 9500);
  await turn("product_prices", false);
  assert.equal((await apiRequest(`/api/purchases/price-alerts/${a3}/apply`, { method: "POST", cookie: cookies.accountant, body: { expected: pricea3 } })).status, 200);
  assert.equal(Number((await prow(p3.id)).silver_price_amd), pricea3);
  await ALL_ON();
});

// ---- customers ---------------------------------------------------------------------------------------------------------------------------
// the rep's own: he asks for changes only on his customers (plan D1c (d))
async function makeCustomer({ tier = "bronze", erpTier = "bronze", linked = true } = {}) {
  seq += 1;
  const c = await createCustomer({ name: `${RUN} Shop ${seq}`, created_by: admin.id, assigned_manager_id: repId, erp_customer_id: linked ? `${RUN}C${seq}` : null });
  await pool.query("UPDATE customers SET customer_tier = $2, erp_tier = $3 WHERE id = $1", [c.id, tier, linked ? erpTier : null]);
  return c;
}
const crow = async (id) => (await pool.query("SELECT customer_tier, phone, notes FROM customers WHERE id = $1", [id])).rows[0];
const cpatch = (id, body, cookie = adminCookie) => apiRequest(`/api/customers/${id}`, { method: "PATCH", cookie, body });

test("customer tier: locked for a customer linked to Excel; unlinked customers, competitors and a blank Excel tier stay editable", async () => {
  await ALL_ON();
  const on = await getExcelSwitches();
  assert.deepEqual(excelLockedFields("customer", { erp_customer_id: "1", erp_tier: "bronze", customer_tier: "bronze" }, on), ["customer_tier"]);
  assert.deepEqual(excelLockedFields("customer", { erp_customer_id: "1", erp_tier: "bronze", customer_tier: "competitor" }, on), []);
  assert.deepEqual(excelLockedFields("customer", { erp_customer_id: "1", erp_tier: null, customer_tier: "bronze" }, on), []);
  assert.deepEqual(excelLockedFields("customer", { erp_customer_id: null, erp_tier: null, customer_tier: "potential" }, on), []);
  assert.deepEqual(excelLockedFields("customer", { erp_customer_id: "1", erp_tier: "bronze", customer_tier: "bronze" }, { ...on, customer_tier: false }), []);

  const c = await makeCustomer();
  assert.deepEqual((await apiRequest(`/api/customers/${c.id}`, { cookie: adminCookie })).data.excel_locked, ["customer_tier"]);
  const refused = await cpatch(c.id, { customer_tier: "gold", notes: "must not be saved" });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "excel_locked");
  assert.deepEqual(refused.data.fields, ["customer_tier"]);
  assert.deepEqual(await crow(c.id), { customer_tier: "bronze", phone: null, notes: null });
  // the edit sheet sends the current tier back with what was changed
  const ok = await cpatch(c.id, { customer_tier: "bronze", notes: "kept" });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(await crow(c.id), { customer_tier: "bronze", phone: null, notes: "kept" });
  // who may edit a customer directly is unchanged
  assert.equal((await cpatch(c.id, { customer_tier: "bronze", notes: "x" }, cookies.sales_director)).status, 403);
  assert.equal((await cpatch(c.id, { customer_tier: "gold" }, cookies.sales_director)).status, 403, "the role is checked before the lock");

  // a competitor linked to Excel, an unlinked customer, a linked one Excel gives no tier for: the sync never touches them
  const competitor = await makeCustomer({ tier: "competitor", erpTier: "silver" });
  assert.deepEqual((await apiRequest(`/api/customers/${competitor.id}`, { cookie: adminCookie })).data.excel_locked, []);
  assert.equal((await cpatch(competitor.id, { customer_tier: "silver" })).status, 200);
  assert.equal((await crow(competitor.id)).customer_tier, "silver");
  const unlinked = await makeCustomer({ tier: "potential", linked: false });
  assert.equal((await cpatch(unlinked.id, { customer_tier: "competitor" })).status, 200);
  assert.equal((await crow(unlinked.id)).customer_tier, "competitor");
  const noTier = await makeCustomer({ tier: "bronze", erpTier: null });
  assert.equal((await cpatch(noTier.id, { customer_tier: "gold" })).status, 200);
  assert.equal((await crow(noTier.id)).customer_tier, "gold");

  // switch off: the app is the editor
  await turn("customer_tier", false);
  assert.deepEqual((await apiRequest(`/api/customers/${c.id}`, { cookie: adminCookie })).data.excel_locked, []);
  assert.equal((await cpatch(c.id, { customer_tier: "gold" })).status, 200);
  assert.equal((await crow(c.id)).customer_tier, "gold");
  await ALL_ON();
});

test("customer edit requests: a locked tier cannot be asked for, self-approved or approved later; the rest of the flow is unchanged", async () => {
  await ALL_ON();
  const c = await makeCustomer();
  const ask = (body, cookie) => apiRequest("/api/edit-requests", { method: "POST", cookie, body: { customer_id: c.id, ...body } });
  // a rep asks for another tier (with a phone): refused whole, no request is left waiting
  const rep = await ask({ changes: { customer_tier: "gold", phone: "+37491000001" } }, cookies.sales_manager);
  assert.equal(rep.status, 409);
  assert.equal(rep.data.code, "excel_locked");
  assert.deepEqual(rep.data.fields, ["customer_tier"]);
  // the director's own change (approved at once otherwise)
  assert.equal((await ask({ changes: { customer_tier: "silver" } }, cookies.sales_director)).status, 409);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM customer_edit_requests WHERE customer_id = $1", [c.id])).rows[0].n, 0);
  assert.equal((await crow(c.id)).customer_tier, "bronze");
  // the whole form with the tier untouched: asked as before
  const phone = await ask({ changes: { customer_tier: "bronze", phone: "+37491000002" } }, cookies.sales_manager);
  assert.equal(phone.status, 201, JSON.stringify(phone.data));
  assert.deepEqual(Object.keys(phone.data.changes), ["phone"]);

  // a request made while the switch was off, approved after it was turned on again: refused, it stays waiting and can be rejected
  await turn("customer_tier", false);
  const early = await ask({ changes: { customer_tier: "gold" } }, cookies.sales_manager);
  assert.equal(early.status, 201, JSON.stringify(early.data));
  await ALL_ON();
  await pool.query("UPDATE customers SET customer_tier = 'bronze', erp_tier = 'bronze' WHERE id = $1", [c.id]);
  const approve = await apiRequest(`/api/edit-requests/${early.data.id}`, { method: "PATCH", cookie: cookies.sales_director, body: { action: "approve" } });
  assert.equal(approve.status, 409);
  assert.equal(approve.data.code, "excel_locked");
  assert.equal((await pool.query("SELECT status FROM customer_edit_requests WHERE id = $1", [early.data.id])).rows[0].status, "pending");
  assert.equal((await crow(c.id)).customer_tier, "bronze");
  const reject = await apiRequest(`/api/edit-requests/${early.data.id}`, { method: "PATCH", cookie: cookies.sales_director, body: { action: "reject", reason: "the tier comes from Excel" } });
  assert.equal(reject.status, 200);
  // the phone request is approved as always
  assert.equal((await apiRequest(`/api/edit-requests/${phone.data.id}`, { method: "PATCH", cookie: cookies.sales_director, body: { action: "approve" } })).status, 200);
  assert.equal((await crow(c.id)).phone, "+37491000002");
});

// ---- review 2026-12-17 -------------------------------------------------------------------------------------------------------------------
test("a locked price that differs only by rounding is never written: price-list import and purchase price alert", async () => {
  await ALL_ON();
  const exact = { unit_price_amd: 6363.6364, bronze_price_amd: 6363.6364, silver_price_amd: 10449.6, retail_price_amd: 7777.7 };
  const withCost = await makeProduct(exact);
  const sameOnly = await makeProduct(exact);
  // Bronze is Excel's, the base price is not (a workbook row without ... a stored base price cannot be: here Excel holds no Bronze)
  const bronzeFree = await makeProduct({ unit_price_amd: 6363.6364, bronze_price_amd: 6363.6364 }, { side: { erp_bronze_price_amd: null } });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Prices");
  ws.addRow(["Brand", "Product Code", "Product Name", "Package", "Standard Price", "Retail Price", "Net Cost"]);
  ws.addRow([withCost.brand, withCost.sku, withCost.name, withCost.unit, 6364, 7778, 5000]);
  ws.addRow([sameOnly.brand, sameOnly.sku, sameOnly.name, sameOnly.unit, 6364, 7778, null]);
  ws.addRow([bronzeFree.brand, bronzeFree.sku, bronzeFree.name, bronzeFree.unit, 6364, 12000, null]);
  const form = () => {
    const f = new FormData();
    f.set("file", new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "prices.xlsx");
    return f;
  };
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const preview = await apiFormRequest("/api/products/import/preview", { cookie: adminCookie, form: form() });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.deepEqual(preview.data.excelLocked, []);
  assert.ok(preview.data.unchanged.some((u) => u.productId === sameOnly.id), "a rounded copy of Excel's prices is no change");
  // the sheet's net cost is ignored (plan step C5): with rounded prices only, the row is no change either
  assert.ok(preview.data.unchanged.some((u) => u.productId === withCost.id), "a net cost and rounded prices: no change");
  const applied = await apiFormRequest("/api/products/import/apply", { cookie: adminCookie, form: form() });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  const a = await prow(withCost.id);
  assert.deepEqual([Number(a.unit_price_amd), Number(a.bronze_price_amd), Number(a.retail_price_amd), a.net_cost_amd, a.manually_edited_at], [6363.6364, 6363.6364, 7777.7, null, null], "nothing was written");
  const b = await prow(sameOnly.id);
  assert.deepEqual([Number(b.unit_price_amd), Number(b.bronze_price_amd), Number(b.retail_price_amd), b.manually_edited_at], [6363.6364, 6363.6364, 7777.7, null]);
  // each column on its own: the free Bronze takes the file's price, the locked base price keeps Excel's
  const c = await prow(bronzeFree.id);
  assert.deepEqual([Number(c.unit_price_amd), Number(c.bronze_price_amd)], [6363.6364, 6364]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_price_history WHERE product_id = ANY($1::int[])", [[withCost.id, sameOnly.id]])).rows[0].n, 0);

  // the purchase price alert: the suggestion is Excel's Silver price rounded -> handled, the price stays exactly Excel's, no history row
  const { rows: [alert] } = await pool.query(
    `INSERT INTO purchase_price_alerts (invoice_key, source, invoice_no, invoice_date, product_id, product_name, old_cost_usd, new_cost_usd, silver_amd, suggested_silver_amd)
     VALUES ($1, 'excel', $2, '2031-04-01', $3, $4, 10, 11, 10449.6, 10450) RETURNING id`,
    [`${RUN}-R1`, `${RUN}-INVR1`, sameOnly.id, sameOnly.name]
  );
  const res = await apiRequest(`/api/purchases/price-alerts/${alert.id}/apply`, { method: "POST", cookie: cookies.accountant, body: { price: 10450 } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(Number((await prow(sameOnly.id)).silver_price_amd), 10449.6);
  assert.equal((await pool.query("SELECT resolved FROM purchase_price_alerts WHERE id = $1", [alert.id])).rows[0].resolved, "applied");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_price_history WHERE product_id = $1", [sameOnly.id])).rows[0].n, 0);
});

test("marking a linked customer as a competitor is allowed past the lock, and turning the tier switch on does not flip it back", async () => {
  await ALL_ON();
  const on = await getExcelSwitches();
  const row = { erp_customer_id: "1", erp_tier: "bronze", customer_tier: "bronze" };
  assert.deepEqual(excelLockedChanges("customer", row, { customer_tier: "competitor" }, on), []);
  assert.deepEqual(excelLockedChanges("customer", row, { customer_tier: "gold" }, on), ["customer_tier"]);
  const c = await makeCustomer();
  const res = await cpatch(c.id, { customer_tier: "competitor" });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal((await crow(c.id)).customer_tier, "competitor");
  assert.deepEqual((await apiRequest(`/api/customers/${c.id}`, { cookie: adminCookie })).data.excel_locked, [], "a competitor is the app's");
  // a rep may ask for it too
  const c2 = await makeCustomer();
  const ask = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: c2.id, changes: { customer_tier: "competitor" } } });
  assert.equal(ask.status, 201, JSON.stringify(ask.data));
  assert.equal((await apiRequest(`/api/edit-requests/${ask.data.id}`, { method: "PATCH", cookie: cookies.sales_director, body: { action: "approve" } })).status, 200);
  assert.equal((await crow(c2.id)).customer_tier, "competitor");
  // the switch off and on again applies Excel's stored tiers: not to a competitor
  await turn("customer_tier", false);
  await turn("customer_tier", true);
  assert.equal((await crow(c.id)).customer_tier, "competitor");
  assert.equal((await crow(c2.id)).customer_tier, "competitor");
});

test("a customer is judged by its Excel link AFTER the request: unlinking and changing the tier in one request is allowed", async () => {
  await ALL_ON();
  const on = await getExcelSwitches();
  const row = { erp_customer_id: "A1", erp_tier: "bronze", customer_tier: "bronze" };
  assert.deepEqual(excelLockedChanges("customer", row, { customer_tier: "potential", erp_customer_id: null }, on), []);
  assert.deepEqual(excelLockedChanges("customer", row, { customer_tier: "potential", erp_customer_id: "" }, on), []);
  assert.deepEqual(excelLockedChanges("customer", row, { customer_tier: "gold", erp_customer_id: "B2" }, on), [], "another Excel customer: its tier is not stored yet");
  assert.deepEqual(excelLockedChanges("customer", row, { customer_tier: "gold", erp_customer_id: " A1 " }, on), ["customer_tier"], "the same link is no unlinking");
  assert.deepEqual(excelLockedChanges("customer", row, { customer_tier: "gold", erp_customer_id: undefined }, on), ["customer_tier"]);
  const c = await makeCustomer();
  const res = await cpatch(c.id, { customer_tier: "potential", erp_customer_id: null });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const { rows: [now] } = await pool.query("SELECT customer_tier, erp_customer_id, erp_tier FROM customers WHERE id = $1", [c.id]);
  assert.deepEqual(now, { customer_tier: "potential", erp_customer_id: null, erp_tier: null });
});

test("approving an old whole-form request: the locked tier is left out and said so, the rest is applied", async () => {
  await ALL_ON();
  const c = await makeCustomer();
  await turn("customer_tier", false);
  const early = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: c.id, changes: { customer_tier: "gold", phone: "+37491000077", notes: "new owner" }, note: "asked on the visit" } });
  assert.equal(early.status, 201, JSON.stringify(early.data));
  await ALL_ON();
  await pool.query("UPDATE customers SET customer_tier = 'bronze', erp_tier = 'bronze' WHERE id = $1", [c.id]);
  const approve = await apiRequest(`/api/edit-requests/${early.data.id}`, { method: "PATCH", cookie: cookies.sales_director, body: { action: "approve" } });
  assert.equal(approve.status, 200, JSON.stringify(approve.data));
  assert.deepEqual(approve.data.excel_left_out, ["customer_tier"]);
  assert.equal(approve.data.status, "approved");
  assert.match(approve.data.note, /asked on the visit — Not applied, comes from Excel: customer_tier/);
  assert.deepEqual(await crow(c.id), { customer_tier: "bronze", phone: "+37491000077", notes: "new owner" });
  // nothing locked in a request: the answer has no such field
  const plain = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: c.id, changes: { notes: "second" } } });
  const ok = await apiRequest(`/api/edit-requests/${plain.data.id}`, { method: "PATCH", cookie: cookies.sales_director, body: { action: "approve" } });
  assert.equal(ok.status, 200);
  assert.ok(!("excel_left_out" in ok.data));
});
