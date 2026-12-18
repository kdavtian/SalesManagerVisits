// The product page's "Cost" card (docs/data-simplification-plan.md step B3; server/src/products/productCost.js, productCostLog.js,
// routes/productCost.js, migration 254) on a real database: the breakdown adds up to the stored landing cost and uses the COMPANY cost
// model; Excel's figure with the calculation beside it; the stale note; the history written on every path that changes a cost input or
// the landing cost (product edit, cost model, Excel sync, Excel switch, take Excel's), one insert per change and one row per product;
// the "from Excel" lock through the card's save; who reads and who edits (every role); the history read in one query.
// Global state (the company cost model, the Excel sync switches, an Excel sync run): listed in isolated-tests.txt. All figures are made up.
process.env.ERP_SYNC_KEY = "itest-sync-key";
process.env.E2E_RATE_LIMIT_BYPASS_TOKEN = "itest-bypass";
const KEY = { "X-Sync-Key": "itest-sync-key", "x-e2e-rate-limit-bypass": "itest-bypass" };

import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs, trackProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { ROLES, canManageProducts, seesProductCosts } from "../../src/shared/roles.js";
import { invalidateCostModelCache, setCostModel, getCostModel } from "../../src/products/costModelStore.js";
import { applyLandingCosts, decideLanding, getLandingSettings } from "../../src/products/landingCalc.js";
import { listProductCostLog } from "../../src/products/productCostLog.js";
import { shownNetCost } from "../../src/orders/discountPolicy.js";
import { landingCost } from "../../../client/public/js/costModel.js";

const RUN = `PC${process.pid}${Date.now() % 100000}`;
const cookies = {};
const users = {};
let saved;
let seq = 0;

// A product as the app or the Excel sync leaves it (the landing cost decided by the rules: applyLandingCosts)
async function makeProduct(extra = {}, { recalc = true } = {}) {
  seq += 1;
  const row = {
    name: `${RUN} Oil ${seq}`, brand: "Castrol", unit: "4L", unit_price_amd: 10000, bronze_price_amd: 10000, silver_price_amd: 12000, active: true,
    pack_cost_usd: 40, items_per_pack: 4, pack_netto_kg: 14, size_l: 4, ...extra,
  };
  const cols = Object.keys(row);
  const { rows } = await pool.query(`INSERT INTO products (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, Object.values(row));
  trackProduct(rows[0].id);
  if (recalc) await applyLandingCosts(pool, null, { productIds: [rows[0].id] });
  await pool.query("DELETE FROM product_cost_log WHERE product_id = $1", [rows[0].id]); // the test's own set-up is no history
  return rows[0].id;
}
const prow = async (id) => (await pool.query("SELECT * FROM products WHERE id = $1", [id])).rows[0];
const logOf = async (id) => (await pool.query("SELECT field, old_value::float8 AS old_value, new_value::float8 AS new_value, landing_source, source, changed_by FROM product_cost_log WHERE product_id = $1 ORDER BY id", [id])).rows;
const card = (id, role = "admin") => apiRequest(`/api/products/${id}/cost`, { cookie: cookies[role] });
const preview = (id, body, role = "admin") => apiRequest(`/api/products/${id}/cost/preview`, { method: "POST", cookie: cookies[role], body });
const patch = (id, body, role = "admin") => apiRequest(`/api/products/${id}`, { method: "PATCH", cookie: cookies[role], body });
const sumParts = (parts) => parts.reduce((s, p) => s + p.amd, 0);
const sync = (body) => apiRequest("/api/erp-sync", { method: "POST", body: { force: true, ...body }, headers: KEY });
const ALL_SWITCHES_ON = () => pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");

test.before(async () => {
  await startTestServer();
  await pool.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  saved = (await pool.query("SELECT cost_model, cost_model_version, landing_usd_rate, landing_cost_rates, landing_calc_enabled, excel_sync_switches, tier_prices_from_excel, retail_from_excel FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("UPDATE app_settings SET landing_calc_enabled = true WHERE id = 1");
  await ALL_SWITCHES_ON();
  for (const role of ROLES) {
    users[role] = await createUser(role, { name: `${RUN} ${role}` });
    cookies[role] = await loginAs(users[role].email);
  }
});
test.after(async () => {
  await pool.query(
    `UPDATE app_settings SET cost_model = $1::jsonb, cost_model_version = $2, landing_usd_rate = $3, landing_cost_rates = $4::jsonb, landing_calc_enabled = $5,
            excel_sync_switches = $6, tier_prices_from_excel = $7, retail_from_excel = $8 WHERE id = 1`,
    [JSON.stringify(saved.cost_model), saved.cost_model_version, saved.landing_usd_rate, JSON.stringify(saved.landing_cost_rates), saved.landing_calc_enabled,
     saved.excel_sync_switches, saved.tier_prices_from_excel, saved.retail_from_excel]
  );
  invalidateCostModelCache();
  await applyLandingCosts(pool);
  await pool.query("DELETE FROM cost_model_log WHERE changed_by = ANY($1::int[])", [Object.values(users).map((u) => u.id)]);
  await pool.query("DELETE FROM excel_sync_switch_log WHERE changed_by = ANY($1::int[])", [Object.values(users).map((u) => u.id)]).catch(() => {});
  await pool.query("DELETE FROM excel_take_log WHERE taken_by = ANY($1::int[])", [Object.values(users).map((u) => u.id)]);
  await pool.query("DELETE FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE name LIKE $1 OR erp_product_id LIKE $1)", [`${RUN}%`]);
  await pool.query("DELETE FROM product_stock_days WHERE product_id IN (SELECT id FROM products WHERE erp_product_id LIKE $1)", [`${RUN}%`]).catch(() => {});
  await pool.query("DELETE FROM products WHERE name LIKE $1 OR erp_product_id LIKE $1", [`${RUN}%`]);
  await cleanupAll();
  await stopTestServer();
});

test("calculated: the parts add up to the stored landing cost, with the COMPANY cost model's rates; net cost = the number the lists show", async () => {
  // a company USD rate and freight that differ from the built-in values: the card must use them, never the code's defaults
  await setCostModel({ rate: 400, tRealCastrol: 0.5 }, { userId: users.admin.id });
  const id = await makeProduct();
  const res = await card(id);
  assert.equal(res.status, 200);
  const c = res.data;
  const row = await prow(id);
  assert.equal(c.source, "calculated");
  assert.equal(c.usd_rate, 400);
  assert.equal(c.landing_amd, Number(row.landing_cost_amd));
  // whole AMD on screen: the parts add up to the landing cost shown above them, exactly
  assert.equal(c.landing_whole_amd, Math.round(Number(row.landing_cost_amd)));
  assert.equal(sumParts(c.breakdown.parts), c.landing_whole_amd);
  const model = await getCostModel();
  const expected = landingCost({ brand: "Castrol", size: 4, items: 4, packKg: 14, packCostUsd: 40 }, model);
  assert.equal(c.breakdown.parts.find((p) => p.part === "tReal").amd_exact, Math.round(expected.tReal * 400 * 100) / 100);
  assert.equal(c.breakdown.parts.find((p) => p.part === "cost").amd, 10 * 400);
  assert.equal(c.stale, false);
  assert.equal(c.net.basis, "model");
  assert.equal(c.net.net, shownNetCost(row, model));
  assert.equal(c.net.landing + c.net.commission + c.net.overhead + c.net.vat_tax + c.net.ptax, c.net.net);
  assert.deepEqual(c.excel_locked, []);
  assert.deepEqual(c.history, []);
  assert.equal(c.can_edit, true);
});

test("estimated: a product added in the app without box weight or pieces: the estimate's parts add up, with the reasons", async () => {
  const id = await makeProduct({ pack_netto_kg: null, items_per_pack: null });
  const c = (await card(id)).data;
  assert.equal(c.source, "estimated");
  assert.deepEqual(c.estimated_reasons, ["no_items_per_pack", "weight_from_litres"]);
  assert.equal(sumParts(c.breakdown.parts), c.landing_whole_amd);
  assert.equal(c.landing_amd, Number((await prow(id)).landing_cost_amd));
  const filter = await makeProduct({ brand: "Other", unit: "pcs", size_l: null, pack_netto_kg: null, items_per_pack: null, pack_cost_usd: 5 });
  const f = (await card(filter)).data;
  assert.deepEqual(f.estimated_reasons, ["no_items_per_pack", "no_weight_no_freight"]);
  assert.equal(sumParts(f.breakdown.parts), f.landing_whole_amd);
});

test("Excel's figure: shown as it is, the calculation from the same pack figures beside it 'for comparison'; none without pack data", async () => {
  // an Excel product without litres keeps the workbook's figure (plan step B2)
  const id = await makeProduct({ erp_product_id: `${RUN}-W1`, size_l: null, landing_workbook_amd: 4321 });
  const c = (await card(id)).data;
  assert.equal(c.source, "excel");
  assert.equal(c.landing_amd, 4321);
  assert.equal(c.breakdown, null);
  assert.equal(c.comparison.reason, "no_litres");
  assert.equal(sumParts(c.comparison.parts), c.comparison.amd);
  assert.equal(c.stale, false);
  const bare = await makeProduct({ erp_product_id: `${RUN}-W2`, pack_cost_usd: null, landing_workbook_amd: 4321 });
  assert.equal((await card(bare)).data.comparison, null);
  const none = await makeProduct({ pack_cost_usd: null });
  const n = (await card(none)).data;
  assert.deepEqual([n.source, n.landing_amd, n.estimated_reasons], ["none", null, ["no_purchase_price"]]);
});

test("stale: a stored landing cost the rules would not give today is said (not shown as two numbers)", async () => {
  const id = await makeProduct();
  const right = Number((await prow(id)).landing_cost_amd);
  await pool.query("UPDATE products SET landing_cost_amd = 123 WHERE id = $1", [id]);
  const c = (await card(id)).data;
  assert.equal(c.stale, true);
  assert.equal(c.landing_amd, 123);
  assert.equal(c.recalculated_amd, right);
});

test("history: each cost input edited through the product edit, and the landing cost that followed; who, from what, to what", async () => {
  const id = await makeProduct();
  const before = Number((await prow(id)).landing_cost_amd);
  for (const [field, value] of [["pack_cost_usd", 48], ["items_per_pack", 6], ["pack_netto_kg", 21], ["size_l", 3]]) {
    const old = Number((await prow(id))[field]);
    const res = await patch(id, { [field]: value });
    assert.equal(res.status, 200, field);
    const rows = (await logOf(id)).filter((r) => r.field === field);
    assert.deepEqual(rows, [{ field, old_value: old, new_value: value, landing_source: null, source: "edit", changed_by: users.admin.id }], field);
  }
  const landing = (await logOf(id)).filter((r) => r.field === "landing_cost_amd");
  assert.equal(landing.length, 4, "one landing row per edit that moved it");
  assert.equal(landing[0].old_value, before);
  assert.equal(landing.at(-1).new_value, Number((await prow(id)).landing_cost_amd));
  assert.ok(landing.every((r) => r.landing_source === "calculated" && r.source === "edit"));
  // an edit of another field writes nothing; the same value sent back writes nothing
  await patch(id, { description: "x" });
  await patch(id, { pack_cost_usd: 48 });
  assert.equal((await logOf(id)).length, 8);
  // the card: newest first, with the name
  const h = (await card(id)).data.history;
  assert.equal(h.length, 8);
  assert.equal(h[0].field, "landing_cost_amd");
  assert.equal(h[0].changed_by_name, `${RUN} admin`);
});

test("history: a cost model change writes one landing row per product it moved, in ONE insert", async () => {
  const a = await makeProduct();
  const b = await makeProduct({ brand: "Lotos" });
  const statements = [];
  const counting = { query: (sql, params) => (statements.push(sql), pool.query(sql, params)) };
  await pool.query("UPDATE app_settings SET cost_model = cost_model || '{\"rate\": 410}'::jsonb WHERE id = 1");
  invalidateCostModelCache();
  await applyLandingCosts(counting, null, { productIds: [a, b], source: "cost_model", userId: users.ceo.id });
  assert.equal(statements.filter((s) => /INSERT INTO product_cost_log/.test(s)).length, 1, "one insert for the whole batch");
  for (const id of [a, b]) {
    const rows = await logOf(id);
    assert.deepEqual(rows.map((r) => [r.field, r.source, r.changed_by]), [["landing_cost_amd", "cost_model", users.ceo.id]], String(id));
  }
  // through the cost model's own writer (the Cost model screen)
  await setCostModel({ rate: 420 }, { userId: users.accountant.id });
  for (const id of [a, b]) {
    const rows = (await logOf(id)).filter((r) => r.changed_by === users.accountant.id);
    assert.equal(rows.length, 1, String(id));
    assert.equal(rows[0].source, "cost_model");
    assert.equal(rows[0].new_value, Number((await prow(id)).landing_cost_amd));
  }
  // a change that moves no landing cost (a commission) writes none
  const n = (await pool.query("SELECT count(*)::int AS n FROM product_cost_log")).rows[0].n;
  await setCostModel({ commRep: 3 }, { userId: users.accountant.id });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_cost_log")).rows[0].n, n);
});

test("history: the Excel sync (pack data and the landing cost it moved), an Excel switch turned on, and 'take Excel's'", async () => {
  await ALL_SWITCHES_ON();
  const product = (id, extra = {}) => ({
    erp_product_id: `${RUN}-${id}`, name: `${RUN} Sync ${id}`, brand: "Castrol", unit: "4L", family: "Edge", unit_price_amd: 10000, bronze_price_amd: 10000, silver_price_amd: 9500,
    gold_price_amd: 9000, stock_qty: 10, hc_code: "2710198100", sku: `${RUN}-${id}`, active: true, pack_cost_usd: 40, items_per_pack: 4, pack_netto_kg: 14, size_l: 4, ...extra,
  });
  assert.equal((await sync({ customers: [], products: [product("S1"), product("S2")] })).status, 200);
  const ids = (await pool.query("SELECT id FROM products WHERE erp_product_id = ANY($1) ORDER BY erp_product_id", [[`${RUN}-S1`, `${RUN}-S2`]])).rows.map((r) => r.id);
  ids.forEach(trackProduct);
  // a product the sync created: its first landing cost is ONE row with no old value (the creating insert's figure is the "new" one)
  for (const id of ids) {
    const first = (await logOf(id)).filter((r) => r.field === "landing_cost_amd");
    assert.deepEqual(first, [{ field: "landing_cost_amd", old_value: null, new_value: Number((await prow(id)).landing_cost_amd), landing_source: "calculated", source: "excel_sync", changed_by: null }], String(id));
  }
  // ... also when the creating insert already stored the final figure (the workbook's, kept for a product without litres)
  assert.equal((await sync({ customers: [], products: [product("S3", { size_l: null, landing_cost_amd: 4321 })] })).status, 200);
  const s3 = (await pool.query("SELECT id FROM products WHERE erp_product_id = $1", [`${RUN}-S3`])).rows[0].id;
  trackProduct(s3);
  assert.deepEqual(
    (await logOf(s3)).filter((r) => r.field === "landing_cost_amd").map((r) => [r.old_value, r.new_value, r.landing_source, r.source]),
    [[null, 4321, "workbook", "excel_sync"]]
  );
  await pool.query("DELETE FROM product_cost_log WHERE product_id = ANY($1)", [ids]);
  // a new purchase price for S1 only
  assert.equal((await sync({ customers: [], products: [product("S1", { pack_cost_usd: 44 }), product("S2")] })).status, 200);
  const s1 = await logOf(ids[0]);
  assert.deepEqual(s1.map((r) => [r.field, r.source]), [["pack_cost_usd", "excel_sync"], ["landing_cost_amd", "excel_sync"]]);
  assert.deepEqual([s1[0].old_value, s1[0].new_value], [40, 44]);
  assert.deepEqual(await logOf(ids[1]), [], "a product the sync did not change has no row");

  // the switch off: the app's pack data stays; Excel's differs; "take Excel's" for that product writes the rows with who took it
  assert.equal((await apiRequest("/api/settings/excel-sync/product_pack", { method: "PUT", cookie: cookies.admin, body: { on: false } })).status, 200);
  assert.equal((await sync({ customers: [], products: [product("S1", { pack_cost_usd: 50 }), product("S2", { pack_cost_usd: 52 })] })).status, 200);
  assert.equal(Number((await prow(ids[0])).pack_cost_usd), 44);
  await pool.query("DELETE FROM product_cost_log WHERE product_id = ANY($1)", [ids]);
  const took = await apiRequest("/api/settings/excel-sync/product_pack/take-excel", { method: "POST", cookie: cookies.admin, body: { ids: [ids[0]] } });
  assert.equal(took.status, 200);
  assert.deepEqual((await logOf(ids[0])).map((r) => [r.field, r.source, r.changed_by]), [["pack_cost_usd", "take_excel", users.admin.id], ["landing_cost_amd", "take_excel", users.admin.id]]);
  // turned back on: Excel's value for the other one, as an Excel change
  assert.equal((await apiRequest("/api/settings/excel-sync/product_pack", { method: "PUT", cookie: cookies.admin, body: { on: true } })).status, 200);
  assert.deepEqual((await logOf(ids[1])).map((r) => [r.field, r.source, r.old_value, r.new_value]).slice(0, 1), [["pack_cost_usd", "excel_sync", 40, 52]]);
  assert.equal((await logOf(ids[1])).filter((r) => r.field === "landing_cost_amd").length, 1);
});

test("the card's save goes through the product edit: a field from Excel is refused (409) and logs nothing; the preview keeps it as stored", async () => {
  await ALL_SWITCHES_ON();
  const id = await makeProduct({ erp_product_id: `${RUN}-L1`, erp_pack_cost_usd: 40, erp_items_per_pack: 4, erp_pack_netto_kg: 14, erp_size_l: 4, erp_active: true });
  const c = (await card(id)).data;
  assert.deepEqual(c.excel_locked.sort(), ["items_per_pack", "pack_cost_usd", "pack_netto_kg", "size_l"]);
  const res = await patch(id, { pack_netto_kg: 20 });
  assert.equal(res.status, 409);
  assert.equal(res.data.code, "excel_locked");
  assert.deepEqual(await logOf(id), []);
  // the preview of a locked field: what the save would keep (the stored figure), nothing changed
  const p = await preview(id, { pack_netto_kg: 20 });
  assert.equal(p.status, 200);
  assert.equal(p.data.landing_amd, c.landing_amd);
  assert.equal(Number((await prow(id)).pack_netto_kg), 14);
});

test("the live preview: what a save would store, nothing saved; a bad number is refused like the edit refuses it", async () => {
  const id = await makeProduct();
  const before = await prow(id);
  const p = await preview(id, { pack_netto_kg: 28, items_per_pack: null });
  assert.equal(p.status, 200);
  assert.equal(p.data.source, "estimated");
  assert.deepEqual(p.data.estimated_reasons, ["no_items_per_pack"]);
  const expected = decideLanding({ ...before, pack_netto_kg: 28, items_per_pack: null }, await getLandingSettings());
  assert.equal(p.data.landing_amd, Math.round(expected.amount * 100) / 100);
  assert.deepEqual(await prow(id), before, "nothing saved");
  assert.equal((await preview(id, { pack_cost_usd: -1 })).status, 400);
  assert.equal((await preview(id, { pack_cost_usd: "abc" })).status, 400);
  assert.equal((await preview(999999999, {})).status, 404);
  // then the save stores exactly the previewed figure
  assert.equal((await patch(id, { pack_netto_kg: 28, items_per_pack: null })).status, 200);
  assert.equal(Number((await prow(id)).landing_cost_amd), p.data.landing_amd);
});

test("who: every role that sees product costs reads the card; the product editors edit; nobody else gets the data", async () => {
  const id = await makeProduct();
  for (const role of ROLES) {
    const sees = seesProductCosts(role);
    const edits = sees && canManageProducts(role);
    const res = await card(id, role);
    assert.equal(res.status, sees ? 200 : 403, `${role} read`);
    if (sees) assert.equal(res.data.can_edit, edits, `${role} can_edit`);
    else assert.equal(res.data.landing_amd, undefined, `${role} gets no cost`);
    assert.equal((await preview(id, { pack_cost_usd: 41 }, role)).status, edits ? 200 : 403, `${role} preview`);
    const saveStatus = (await patch(id, { pack_cost_usd: 40 + ROLES.indexOf(role) + 1 }, role)).status;
    assert.equal(saveStatus, canManageProducts(role) ? 200 : 403, `${role} save`);
  }
  // exactly these, as today (docs/roles-permissions.md): read = admin, CEO, operations director, sales director, accountant;
  // edit = admin, CEO, operations director, accountant
  assert.deepEqual(ROLES.filter(seesProductCosts), ["admin", "ceo", "operations_director", "sales_director", "accountant"]);
  assert.deepEqual(ROLES.filter((r) => seesProductCosts(r) && canManageProducts(r)), ["admin", "ceo", "operations_director", "accountant"]);
  // an inactive product: the product managers only, as the product page
  await pool.query("UPDATE products SET active = false WHERE id = $1", [id]);
  assert.equal((await card(id, "sales_director")).status, 404);
  assert.equal((await card(id, "accountant")).status, 200);
  assert.equal((await card(999999999)).status, 404);
});

test("the history is read in one query, newest 50", async () => {
  const id = await makeProduct();
  await pool.query(
    `INSERT INTO product_cost_log (product_id, field, old_value, new_value, source, changed_by, changed_at)
     SELECT $1, 'pack_cost_usd', g, g + 1, 'edit', $2, now() - (g || ' minutes')::interval FROM generate_series(1, 60) g`,
    [id, users.admin.id]
  );
  const statements = [];
  const rows = await listProductCostLog(id, { db: { query: (sql, params) => (statements.push(sql), pool.query(sql, params)) } });
  assert.equal(statements.length, 1);
  assert.equal(rows.length, 50);
  assert.equal(rows[0].old_value, 1, "newest first");
  assert.equal(rows[0].changed_by_name, `${RUN} admin`);
  assert.equal((await card(id)).data.history.length, 50);
});

// A failure planted in the history insert (a statement trigger that raises), removed again in finally.
async function withFailingHistory(fn) {
  await pool.query(`CREATE OR REPLACE FUNCTION pc_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'planted history failure'; END $$`);
  await pool.query("CREATE TRIGGER pc_test_fail BEFORE INSERT ON product_cost_log FOR EACH STATEMENT EXECUTE FUNCTION pc_test_fail()");
  try {
    return await fn();
  } finally {
    await pool.query("DROP TRIGGER IF EXISTS pc_test_fail ON product_cost_log");
    await pool.query("DROP FUNCTION IF EXISTS pc_test_fail()");
  }
}

test("one change: a failed history write leaves the product edit, the new product and the settings switch unsaved (500), never half", async () => {
  const id = await makeProduct();
  const before = await prow(id);
  const prices = async () => (await pool.query("SELECT count(*)::int AS n FROM product_price_history WHERE product_id = $1", [id])).rows[0].n;
  const pricesBefore = await prices();
  await withFailingHistory(async () => {
    // the edit (a cost input and a price together): nothing of it saved, not even the price history
    const res = await patch(id, { pack_cost_usd: 55, bronze_price_amd: 11111 });
    assert.equal(res.status, 500);
    assert.deepEqual(await prow(id), before, "the product is as it was");
    assert.equal(await prices(), pricesBefore);
    // a new product: not created
    const name = `${RUN} Failing new`;
    const made = await apiRequest("/api/products", { method: "POST", cookie: cookies.admin, body: { name, unit_price_amd: 1000, size_l: 4, items_per_pack: 4 } });
    assert.equal(made.status, 500);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM products WHERE name = $1", [name])).rows[0].n, 0);
    // the landing switch of the older settings screen: switched off would move this product's landing cost; nothing saved
    const off = await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body: { landing_calc_enabled: false } });
    assert.equal(off.status, 500);
    assert.equal((await pool.query("SELECT landing_calc_enabled FROM app_settings WHERE id = 1")).rows[0].landing_calc_enabled, true);
  });
  assert.deepEqual(await logOf(id), []);
  // without the failure the same edit saves, with its history
  assert.equal((await patch(id, { pack_cost_usd: 55 })).status, 200);
  assert.deepEqual((await logOf(id)).map((r) => r.field), ["pack_cost_usd", "landing_cost_amd"]);
});

test("a new product made in the app without a purchase price: its litres, pieces and box weight start its history", async () => {
  const name = `${RUN} New no price`;
  const made = await apiRequest("/api/products", { method: "POST", cookie: cookies.admin, body: { name, unit_price_amd: 1000, size_l: 4, items_per_pack: 6, pack_netto_kg: 25 } });
  assert.equal(made.status, 201);
  trackProduct(made.data.id);
  assert.deepEqual(
    (await logOf(made.data.id)).map((r) => [r.field, r.old_value, r.new_value, r.source, r.changed_by]),
    [["items_per_pack", null, 6, "edit", users.admin.id], ["pack_netto_kg", null, 25, "edit", users.admin.id], ["size_l", null, 4, "edit", users.admin.id]]
  );
});

test("two recalculations of the same change at once: ONE history row (what the UPDATE really changed)", async () => {
  const id = await makeProduct();
  await pool.query("UPDATE app_settings SET cost_model = cost_model || '{\"rate\": 433}'::jsonb WHERE id = 1");
  invalidateCostModelCache();
  const [a, b] = [await pool.connect(), await pool.connect()];
  try {
    await a.query("BEGIN");
    await b.query("BEGIN");
    await applyLandingCosts(a, null, { productIds: [id], source: "cost_model" }); // holds the row until it commits
    const second = applyLandingCosts(b, null, { productIds: [id], source: "cost_model" }); // read the old figure, waits on the row
    await new Promise((r) => setTimeout(r, 300));
    await a.query("COMMIT");
    const out = await second;
    await b.query("COMMIT");
    assert.equal(out.log.length, 0, "the second one changed nothing, so it logs nothing");
  } finally {
    await a.query("ROLLBACK").catch(() => {});
    await b.query("ROLLBACK").catch(() => {});
    a.release();
    b.release();
  }
  const rows = (await logOf(id)).filter((r) => r.field === "landing_cost_amd");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].new_value, Number((await prow(id)).landing_cost_amd));
});

test("the Excel sync never fails because of the history: a failed history write is a warning, the sync's figures are saved", async () => {
  await ALL_SWITCHES_ON();
  const product = (extra = {}) => ({
    erp_product_id: `${RUN}-F1`, name: `${RUN} Sync F1`, brand: "Castrol", unit: "4L", family: "Edge", unit_price_amd: 10000, bronze_price_amd: 10000, silver_price_amd: 9500,
    gold_price_amd: 9000, stock_qty: 10, hc_code: "2710198100", sku: `${RUN}-F1`, active: true, pack_cost_usd: 40, items_per_pack: 4, pack_netto_kg: 14, size_l: 4, ...extra,
  });
  assert.equal((await sync({ customers: [], products: [product()] })).status, 200);
  const id = (await pool.query("SELECT id FROM products WHERE erp_product_id = $1", [`${RUN}-F1`])).rows[0].id;
  trackProduct(id);
  await pool.query("DELETE FROM product_cost_log WHERE product_id = $1", [id]);
  const landingBefore = Number((await prow(id)).landing_cost_amd);
  const res = await withFailingHistory(() => sync({ customers: [], products: [product({ pack_cost_usd: 60 })] }));
  assert.equal(res.status, 200);
  assert.ok((res.data.warnings ?? []).some((w) => /cost history/.test(w) && /planted history failure/.test(w)), JSON.stringify(res.data.warnings));
  const after = await prow(id);
  assert.equal(Number(after.pack_cost_usd), 60);
  assert.notEqual(Number(after.landing_cost_amd), landingBefore, "the landing cost followed");
  assert.deepEqual(await logOf(id), []);
});
