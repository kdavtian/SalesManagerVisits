// Owner, 2026-11-07: admin and accountants add a product in a few taps; the same brand + name + size is refused unless confirmed, and the
// Excel sync later links to the app-made product (same brand, name and "<size>L" unit) instead of adding a second one.
process.env.ERP_SYNC_KEY = "itest-sync-key";
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

let accCookie, repCookie, sdCookie, adminCookie;
const made = [];
const suppliers = [];
test.before(async () => {
  await startTestServer();
  accCookie = await loginAs((await createUser("accountant")).email);
  repCookie = await loginAs((await createUser("sales_manager")).email);
  sdCookie = await loginAs((await createUser("sales_director")).email);
  adminCookie = await loginAs((await createUser("admin")).email);
});
test.after(async () => {
  if (made.length) await pool.query("DELETE FROM products WHERE id = ANY($1)", [made]);
  if (suppliers.length) await pool.query("DELETE FROM suppliers WHERE id = ANY($1)", [suppliers]);
  await cleanupAll();
  await stopTestServer();
});

test("an accountant adds a product with the Excel fields; a duplicate is refused until confirmed; a rep cannot add", async () => {
  const brand = `ITB${Date.now()}`;
  const body = { brand, name: " Edge  5W-30 ", unit: "4L", size_l: 4, family: "Edge", unit_price_amd: 20000, bronze_price_amd: 20000, silver_price_amd: 19000, hc_code: "000123" };
  assert.equal((await apiRequest("/api/products", { method: "POST", cookie: repCookie, body })).status, 403);
  const first = await apiRequest("/api/products", { method: "POST", cookie: accCookie, body });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  made.push(first.data.id);
  assert.equal(first.data.name, "Edge  5W-30".trim());
  assert.equal(Number(first.data.silver_price_amd), 19000);
  assert.equal(first.data.family, "Edge");
  assert.equal(first.data.hc_code, "000123");
  assert.equal(Number(first.data.size_l), 4);
  const dup = await apiRequest("/api/products", { method: "POST", cookie: accCookie, body: { ...body, name: "edge 5w-30", unit: "4 L" } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, "duplicate");
  assert.equal(dup.data.existing.id, first.data.id);
  const forced = await apiRequest("/api/products", { method: "POST", cookie: accCookie, body: { ...body, unit: "5L", size_l: 5 } });
  assert.equal(forced.status, 201); // a different size is a different product
  made.push(forced.data.id);

  // the Excel sync links to the app-made product instead of adding a second one
  const erpId = `${brand}Edge 5W-304`;
  const sync = await apiRequest("/api/erp-sync", {
    method: "POST",
    headers: { "X-Sync-Key": "itest-sync-key" },
    body: { customers: [], products: [{ erp_product_id: erpId, name: "Edge 5W-30", brand, unit: "4L", unit_price_amd: 21000, bronze_price_amd: 21000, silver_price_amd: 20000 }] },
  });
  assert.equal(sync.status, 200, JSON.stringify(sync.data));
  const { rows } = await pool.query("SELECT id, erp_product_id FROM products WHERE brand = $1 AND unit = '4L'", [brand]);
  assert.equal(rows.length, 1, "no second product");
  assert.equal(rows[0].id, first.data.id);
  assert.equal(rows[0].erp_product_id, erpId);
});

// Owner, 2026-12-10: the full product card (supplier, pieces per box, weight, purchase price USD -> landing cost, Gold) and adding a
// product from the New order page (sales director too, without the purchase side).
test("the product card: purchase price gives a landing cost (estimated without the pack figures), supplier is checked", async () => {
  const brand = `ITC${Date.now()}`;
  const { rows: sup } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`IT supplier ${brand}`]);
  suppliers.push(sup[0].id);

  const list = await apiRequest("/api/products/card-suppliers", { cookie: accCookie });
  assert.equal(list.status, 200);
  assert.ok(list.data.some((x) => x.id === sup[0].id));

  const bad = await apiRequest("/api/products", { method: "POST", cookie: accCookie, body: { brand, name: "X", unit: "1L", size_l: 1, unit_price_amd: 1000, supplier_id: 999999999 } });
  assert.equal(bad.status, 400);

  // only the price and the size: an estimate (1 per pack, 0.9 kg a litre)
  const est = await apiRequest("/api/products", {
    method: "POST",
    cookie: accCookie,
    body: { brand, name: "Card Est", unit: "4L", size_l: 4, unit_price_amd: 20000, silver_price_amd: 19000, gold_price_amd: 18000, pack_cost_usd: 20, supplier_id: sup[0].id },
  });
  assert.equal(est.status, 201, JSON.stringify(est.data));
  made.push(est.data.id);
  assert.equal(est.data.landing_source, "estimated");
  assert.ok(Number(est.data.landing_cost_amd) > 0);
  assert.equal(est.data.supplier_id, sup[0].id);
  assert.equal(Number(est.data.gold_price_amd), 18000);

  // every pack figure: the exact calculation, the same number the preview shows
  const full = { brand, name: "Card Full", unit: "4L", size_l: 4, unit_price_amd: 20000, pack_cost_usd: 60, items_per_pack: 4, pack_netto_kg: 14.4 };
  const preview = await apiRequest("/api/products/card-preview", { method: "POST", cookie: accCookie, body: full });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.estimated, false);
  const exact = await apiRequest("/api/products", { method: "POST", cookie: accCookie, body: full });
  assert.equal(exact.status, 201);
  made.push(exact.data.id);
  assert.equal(exact.data.landing_source, "calculated");
  assert.equal(Number(exact.data.landing_cost_amd), Number(preview.data.landing_cost_amd));

  // a higher purchase price on the card recalculates the landing cost
  const patched = await apiRequest(`/api/products/${exact.data.id}`, { method: "PATCH", cookie: adminCookie, body: { pack_cost_usd: 120 } });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  const { rows } = await pool.query("SELECT landing_cost_amd FROM products WHERE id = $1", [exact.data.id]);
  assert.ok(Number(rows[0].landing_cost_amd) > Number(exact.data.landing_cost_amd));
});

test("the sales director adds a product (from New order) with the full card, on sale at once; a rep cannot", async () => {
  const brand = `ITD${Date.now()}`;
  const body = { brand, name: "Order New", unit: "1L", size_l: 1, unit_price_amd: 5000, silver_price_amd: 4800, pack_cost_usd: 5 };
  assert.equal((await apiRequest("/api/products", { method: "POST", cookie: repCookie, body })).status, 403);
  assert.equal((await apiRequest("/api/products/card-suppliers", { cookie: repCookie })).status, 403);
  assert.equal((await apiRequest("/api/products/card-preview", { method: "POST", cookie: repCookie, body })).status, 403);
  const res = await apiRequest("/api/products", { method: "POST", cookie: sdCookie, body });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  made.push(res.data.id);
  assert.ok(Number(res.data.landing_cost_amd) > 0, "the sales director sees costs (seesProductCosts)");
  const { rows } = await pool.query("SELECT active FROM products WHERE id = $1", [res.data.id]);
  assert.equal(rows[0].active, true, "on sale at once");
  // the product page: monthly volume for everyone, the supplier name only for the cost roles
  const page = await apiRequest(`/api/products/${res.data.id}`, { cookie: repCookie });
  assert.equal(page.status, 200);
  assert.equal(Number(page.data.monthly_qty), 0);
  assert.equal(page.data.supplier_name, undefined);
  assert.equal(page.data.landing_cost_amd, undefined);
});

test("an Excel product without pieces per box gets no estimated landing cost (the box price is not one piece's cost)", async () => {
  const brand = `ITE${Date.now()}`;
  const { rows } = await pool.query(
    "INSERT INTO products (name, brand, unit, size_l, unit_price_amd, erp_product_id) VALUES ('Excel Oil', $1, '1L', 1, 3000, $2) RETURNING id",
    [brand, `${brand}-erp`]
  );
  made.push(rows[0].id);
  const patched = await apiRequest(`/api/products/${rows[0].id}`, { method: "PATCH", cookie: adminCookie, body: { pack_cost_usd: 60 } });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  const { rows: after } = await pool.query("SELECT landing_cost_amd, landing_source FROM products WHERE id = $1", [rows[0].id]);
  assert.equal(after[0].landing_cost_amd, null);
  assert.notEqual(after[0].landing_source, "estimated");
  const preview = await apiRequest("/api/products/card-preview", { method: "POST", cookie: accCookie, body: { brand, size_l: 1, pack_cost_usd: 60, excel: true } });
  assert.equal(preview.data.landing_cost_amd, null);
});

// Owner, 2026-12-11: "Allow user to add/edit SKU of products"; adding Edge 0w30 4L warned "already exists" when only the 1L was in sight.
test("SKU: typed on a new product and in an edit, one product per code (case aside), an edit of it keeps the prices open to the Excel", async () => {
  const brand = `ISK${Date.now()}`;
  const code = `SK${Date.now().toString(36)}`;
  const body = { brand, name: "Edge 0W-30", unit: "1L", size_l: 1, family: "Edge", unit_price_amd: 5000, bronze_price_amd: 5000, sku: `  ${code} ` };
  const one = await apiRequest("/api/products", { method: "POST", cookie: adminCookie, body });
  assert.equal(one.status, 201, JSON.stringify(one.data));
  made.push(one.data.id);
  assert.equal(one.data.sku, code, "kept as typed, spaces out");
  // another size of the same product: not a duplicate; the same code (another case) is refused, naming the product that has it
  const taken = await apiRequest("/api/products", { method: "POST", cookie: adminCookie, body: { ...body, unit: "4L", size_l: 4, sku: code.toLowerCase() } });
  assert.equal(taken.status, 409, JSON.stringify(taken.data));
  assert.equal(taken.data.code, "sku_taken");
  assert.equal(taken.data.existing.id, one.data.id);
  const four = await apiRequest("/api/products", { method: "POST", cookie: adminCookie, body: { ...body, unit: "4L", size_l: 4, sku: `${code}-4` } });
  assert.equal(four.status, 201, JSON.stringify(four.data));
  made.push(four.data.id);
  assert.equal((await apiRequest("/api/products", { method: "POST", cookie: adminCookie, body: { ...body, sku: "x".repeat(65) } })).status, 400);
  // edit: its own code again is fine, another product's code is refused, a new code is saved without the manual-edit lock
  assert.equal((await apiRequest(`/api/products/${four.data.id}`, { method: "PATCH", cookie: adminCookie, body: { sku: `${code}-4` } })).status, 200);
  const clash = await apiRequest(`/api/products/${four.data.id}`, { method: "PATCH", cookie: adminCookie, body: { sku: code } });
  assert.equal(clash.status, 409);
  assert.equal(clash.data.existing.id, one.data.id);
  const edited = await apiRequest(`/api/products/${four.data.id}`, { method: "PATCH", cookie: adminCookie, body: { sku: ` ${code}-4L ` } });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.sku, `${code}-4L`);
  assert.equal(edited.data.manually_edited_at, null, "a code edit does not freeze the prices against the Excel");
  // the sales director adds products but does not edit cards
  assert.equal((await apiRequest(`/api/products/${four.data.id}`, { method: "PATCH", cookie: sdCookie, body: { sku: "Z1" } })).status, 403);
});

test("the duplicate warning names the product with its size, code and whether it is switched off", async () => {
  const brand = `IDW${Date.now()}`;
  const body = { brand, name: "Edge 0W-30", unit: "4L", size_l: 4, unit_price_amd: 5000, bronze_price_amd: 5000, sku: `DW${Date.now().toString(36)}` };
  const old = await apiRequest("/api/products", { method: "POST", cookie: adminCookie, body });
  assert.equal(old.status, 201);
  made.push(old.data.id);
  await pool.query("UPDATE products SET active = false WHERE id = $1", [old.data.id]);
  // the 1L is another product; the same 4L, written CASTROL-style, is the switched-off one
  const one = await apiRequest("/api/products", { method: "POST", cookie: adminCookie, body: { ...body, unit: "1L", size_l: 1, sku: null } });
  assert.equal(one.status, 201, JSON.stringify(one.data));
  made.push(one.data.id);
  const dup = await apiRequest("/api/products", { method: "POST", cookie: adminCookie, body: { ...body, brand: brand.toUpperCase(), name: "EDGE 0w-30", sku: null } });
  assert.equal(dup.status, 409, JSON.stringify(dup.data));
  assert.equal(dup.data.code, "duplicate");
  assert.equal(dup.data.existing.id, old.data.id);
  assert.equal(dup.data.existing.active, false);
  assert.equal(dup.data.existing.sku, body.sku);
  assert.equal(dup.data.existing.unit, "4L");
});
