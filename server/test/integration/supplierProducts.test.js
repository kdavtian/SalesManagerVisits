// New purchase > "+ Product" (owner, 2026-12-10; products/supplierProducts.js): a brand-new product made for a supplier's order (price per
// piece, pieces per box, selling prices optional, stock 0), an existing one put on a supplier's list, the New purchase list showing them,
// nobody able to sell a new product before it arrives, and the "set the selling price" task on arrival. Isolated (isolated-tests.txt): the
// arrival task goes to every accountant in the database.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, loginAs, apiRequest, trackProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { outOfStockProducts } from "../../src/orders/orderStock.js";
import { freeStockSql } from "../../src/orders/appStock.js";

const stamp = Date.now();
const SUPPLIER = `ITEST-SP Castrol ${stamp}`;
const OTHER = `ITEST-SP Other ${stamp}`;
let users;
let cookies;

test.before(async () => {
  await startTestServer();
  users = {};
  cookies = {};
  for (const role of ["admin", "accountant", "sales_director", "sales_manager", "warehouse_manager"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
});
test.after(async () => {
  await pool.query("DELETE FROM tasks WHERE auto_kind = 'product_price_missing' AND title LIKE $1", [`%ITEST-SP%`]);
  await pool.query("DELETE FROM purchase_invoices WHERE supplier_id IN (SELECT id FROM suppliers WHERE name LIKE $1)", [`ITEST-SP %${stamp}`]);
  await pool.query("DELETE FROM suppliers WHERE name LIKE $1", [`ITEST-SP %${stamp}`]);
  await cleanupAll();
  await stopTestServer();
});

const add = (body, cookie = cookies.accountant) => apiRequest("/api/purchases/supplier-products", { method: "POST", cookie, body });
async function builderLine(supplier, productId) {
  const res = await apiRequest(`/api/purchases/suggestions?supplier=${encodeURIComponent(supplier)}&all=1`, { cookie: cookies.accountant });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  for (const g of res.data.suppliers) {
    const l = g.lines.find((x) => x.product_id === productId);
    if (l) return { ...l, card: g.supplier };
  }
  return null;
}
const newProduct = (over = {}) => ({ brand: "Castrol", name: `ITEST-SP Edge 0W-16 ${stamp} ${Math.random().toString(36).slice(2, 7)}`, size_l: 4, family: "Engine Oil", cost_usd: 18.5, pack_size: 4, ...over });

test("a brand-new product for a supplier: no selling price needed, stock 0, the supplier's price, on that supplier's New purchase list", async () => {
  const res = await add({ supplier: SUPPLIER, product: newProduct() });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackProduct(res.data.id);
  const { rows: [p] } = await pool.query("SELECT stock_qty::float8, pack_cost_usd::float8, items_per_pack::float8, purchase_supplier, unit, unit_price_amd::float8, bronze_price_amd::float8 FROM products WHERE id = $1", [res.data.id]);
  assert.deepEqual(p, { stock_qty: 0, pack_cost_usd: 74, items_per_pack: 4, purchase_supplier: SUPPLIER, unit: "4L", unit_price_amd: 0, bronze_price_amd: 0 });
  const line = await builderLine(SUPPLIER, res.data.id);
  assert.ok(line, "on the supplier's New purchase list");
  assert.equal(line.card, SUPPLIER);
  assert.equal(line.never_bought, true);
  assert.equal(line.cost_usd, 18.5, "the price per piece typed");
  assert.equal(line.pack_size, 4);
  // nobody can put it in an order before it arrives: stock 0 is out of stock for staff too (unknown stock would pass)
  assert.deepEqual((await outOfStockProducts([{ product_id: res.data.id, quantity: 1 }])).map((x) => x.id), [res.data.id]);
});

test("the same brand, name and size: said back; saved as another only when confirmed; the checks", async () => {
  const body = newProduct();
  const first = await add({ supplier: SUPPLIER, product: body });
  assert.equal(first.status, 201);
  trackProduct(first.data.id);
  const again = await add({ supplier: SUPPLIER, product: body });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "duplicate");
  assert.equal(again.data.existing.id, first.data.id);
  const forced = await add({ supplier: SUPPLIER, product: body, allow_duplicate: true });
  assert.equal(forced.status, 201);
  trackProduct(forced.data.id);
  assert.equal((await add({ supplier: SUPPLIER, product: { ...newProduct(), name: "" } })).status, 400);
  assert.equal((await add({ supplier: SUPPLIER, product: { ...newProduct(), size_l: null } })).status, 400, "a size, except merchandise");
  assert.equal((await add({ supplier: SUPPLIER, product: { ...newProduct(), pack_size: 2.5 } })).status, 400);
  assert.equal((await add({ supplier: "", product: newProduct() })).status, 400);
  const merch = await add({ supplier: SUPPLIER, product: { ...newProduct(), size_l: null, family: "Merch", cost_usd: null, pack_size: null } });
  assert.equal(merch.status, 201, JSON.stringify(merch.data));
  trackProduct(merch.data.id);
});

test("an existing product put on a supplier's list; a purchase received later from another supplier takes it back", async () => {
  const p = await createProduct({ name: `ITEST-SP Existing ${stamp}` }); // made without a stock figure (sold by staff today)
  const res = await add({ supplier: SUPPLIER, product_id: p.id });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.stock_qty, null, "its stock is left as it is (review 2026-12-10)");
  assert.deepEqual(await outOfStockProducts([{ product_id: p.id, quantity: 1 }]), [], "still orderable by staff");
  assert.equal((await builderLine(SUPPLIER, p.id))?.card, SUPPLIER);
  assert.equal((await add({ supplier: SUPPLIER, product_id: 999999999 })).status, 404);
  // received from another supplier after the choice -- even with an invoice dated before it: that supplier again (review 2026-12-11)
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [OTHER]);
  const { rows: [i] } = await pool.query(
    "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 3, $2, 400, 'arrived', now()) RETURNING id",
    [`ITEST-SP-${stamp}`, s.id]
  );
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 10, 3)", [i.id, p.id]);
  assert.equal(await builderLine(SUPPLIER, p.id), null);
  assert.equal((await builderLine(OTHER, p.id))?.card, OTHER);
});

test("on arrival, a product with no selling price gives the accountant a task (once); a priced one does not", async () => {
  const unpriced = (await add({ supplier: SUPPLIER, product: newProduct() })).data;
  const priced = (await add({ supplier: SUPPLIER, product: newProduct({ bronze_price_amd: 9000 }) })).data;
  // an Excel product without a price in the app: its price comes from the Excel, no task (review 2026-12-11)
  const excel = (await add({ supplier: SUPPLIER, product: newProduct() })).data;
  trackProduct(excel.id);
  await pool.query("UPDATE products SET erp_product_id = $2 WHERE id = $1", [excel.id, `ITEST-SP-X-${stamp}`]);
  trackProduct(unpriced.id);
  trackProduct(priced.id);
  const order = async () => {
    const created = await apiRequest("/api/purchases", {
      method: "POST",
      cookie: cookies.accountant,
      body: { status: "ordered", invoice_date: new Date().toISOString().slice(0, 10), supplier_name: SUPPLIER, lines: [{ product_id: unpriced.id, qty: 8, cost_usd: 18.5 }, { product_id: priced.id, qty: 8, cost_usd: 18.5 }, { product_id: excel.id, qty: 8, cost_usd: 18.5 }] },
    });
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.data));
    return created.data.id ?? created.data.invoice?.id;
  };
  const tasks = async () =>
    (await pool.query("SELECT title FROM tasks WHERE auto_kind = 'product_price_missing' AND assignee_id = $1 AND title LIKE '%ITEST-SP%' AND status = 'open'", [users.accountant.id])).rows.map((r) => r.title);
  const id = await order();
  assert.deepEqual(await tasks(), [], "nothing while it is only ordered");
  const received = await apiRequest(`/api/purchase-receiving/${id}/receive`, { method: "POST", cookie: cookies.accountant, body: { lines: [] } });
  assert.equal(received.status, 200, JSON.stringify(received.data));
  const after = await tasks();
  assert.equal(after.length, 1);
  assert.ok(after[0].includes(unpriced.name), after[0]);
  // arrived = free stock now, but without a selling price no order can take it (never sold at 0 AMD); once priced, it can
  assert.equal((await pool.query(`SELECT (${freeStockSql("NULL")})::int AS free FROM products p WHERE id = $1`, [unpriced.id])).rows[0].free > 0, true);
  assert.deepEqual((await outOfStockProducts([{ product_id: unpriced.id, quantity: 1 }])).map((x) => x.id), [unpriced.id]);
  await pool.query("UPDATE products SET bronze_price_amd = 9000, unit_price_amd = 9000 WHERE id = $1", [unpriced.id]);
  assert.deepEqual(await outOfStockProducts([{ product_id: unpriced.id, quantity: 1 }]), []);
  await pool.query("UPDATE products SET bronze_price_amd = 0, unit_price_amd = 0 WHERE id = $1", [unpriced.id]);
  // a second arrival of the same product while the task is open: no second task
  const id2 = await order();
  await apiRequest(`/api/purchase-receiving/${id2}/receive`, { method: "POST", cookie: cookies.accountant, body: { lines: [] } });
  assert.equal((await tasks()).length, 1);
});

test("who may: those who may add a product (owner 2026-12-10: sales director, accountants, CEO and above)", async () => {
  assert.equal((await add({ supplier: SUPPLIER, product: newProduct() }, cookies.sales_manager)).status, 403);
  assert.equal((await add({ supplier: SUPPLIER, product: newProduct() }, cookies.warehouse_manager)).status, 403);
  for (const role of ["admin", "sales_director"]) {
    const ok = await add({ supplier: SUPPLIER, product: newProduct() }, cookies[role]);
    assert.equal(ok.status, 201, `${role}: ${JSON.stringify(ok.data)}`);
    trackProduct(ok.data.id);
  }
});

test("the new product's card: its supplier when that name is a supplier, the box weight, the landing cost from the price", async () => {
  const name = `ITEST-SP Card ${stamp}`;
  const { rows: [sup] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [name]);
  const res = await add({ supplier: name, product: newProduct({ pack_netto_kg: 14.4, gold_price_amd: 9000 }) });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackProduct(res.data.id);
  const { rows: [p] } = await pool.query("SELECT supplier_id, pack_netto_kg::float8, gold_price_amd::float8, landing_cost_amd::float8 FROM products WHERE id = $1", [res.data.id]);
  assert.equal(p.supplier_id, sup.id);
  assert.equal(p.pack_netto_kg, 14.4);
  assert.equal(p.gold_price_amd, 9000);
  assert.ok(p.landing_cost_amd > 18.5 * 380, "the landing cost is more than the price in AMD (freight, customs, taxes)");
  // an existing product with no card supplier gets this one; one that has a supplier keeps it
  const other = await createProduct({ name: `ITEST-SP linked ${stamp}` });
  assert.equal((await add({ supplier: name, product_id: other.id })).status, 200);
  assert.equal((await pool.query("SELECT supplier_id FROM products WHERE id = $1", [other.id])).rows[0].supplier_id, sup.id);
  const { rows: [kept] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`ITEST-SP Kept ${stamp}`]);
  await pool.query("UPDATE products SET supplier_id = $2 WHERE id = $1", [other.id, kept.id]);
  assert.equal((await add({ supplier: name, product_id: other.id })).status, 200);
  assert.equal((await pool.query("SELECT supplier_id FROM products WHERE id = $1", [other.id])).rows[0].supplier_id, kept.id);
});

test("review 2026-12-11: no box size is made up; a hand-typed net cost is kept; the sales director only puts a product on the list", async () => {
  // a price without the pieces in a box: the box size stays unknown (the landing cost an estimate, the steps guessed), the price one piece's
  const res = await add({ supplier: SUPPLIER, product: newProduct({ pack_size: null, pack_netto_kg: 10.8 }) });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackProduct(res.data.id);
  const { rows: [p] } = await pool.query("SELECT items_per_pack, pack_cost_usd::float8, landing_source FROM products WHERE id = $1", [res.data.id]);
  assert.equal(p.items_per_pack, null);
  assert.equal(p.pack_cost_usd, 18.5);
  assert.notEqual(p.landing_source, "calculated", "not presented as exact");
  const line = await builderLine(SUPPLIER, res.data.id);
  assert.equal(line.pack_size_guessed, true);
  // Merch with no purchase price: the net cost typed by hand is saved
  const merch = await add({ supplier: SUPPLIER, product: newProduct({ family: "Merch", size_l: null, cost_usd: null, pack_size: null, net_cost_amd: 2500 }) });
  assert.equal(merch.status, 201, JSON.stringify(merch.data));
  trackProduct(merch.data.id);
  assert.equal(Number((await pool.query("SELECT net_cost_amd FROM products WHERE id = $1", [merch.data.id])).rows[0].net_cost_amd), 2500);
  // linking: the sales director puts it on the list but does not edit the product card (canManageProducts)
  const name = `ITEST-SP Director ${stamp}`;
  await pool.query("INSERT INTO suppliers (name) VALUES ($1)", [name]);
  const other = await createProduct({ name: `ITEST-SP dir-linked ${stamp}` });
  const linked = await add({ supplier: name, product_id: other.id }, cookies.sales_director);
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  const { rows: [after] } = await pool.query("SELECT purchase_supplier, supplier_id FROM products WHERE id = $1", [other.id]);
  assert.equal(after.purchase_supplier, name);
  assert.equal(after.supplier_id, null);
  // "New" only for what "+ Product" put on a list: a product never bought but never chosen either is not "new"
  const plain = await createProduct({ name: `ITEST-SP plain ${stamp}` });
  await pool.query("UPDATE products SET stock_qty = 5 WHERE id = $1", [plain.id]);
  const all = await apiRequest("/api/purchases/suggestions?all=1", { cookie: cookies.accountant });
  const plainLine = all.data.suppliers?.flatMap((g) => g.lines).find((l) => l.product_id === plain.id);
  if (plainLine) assert.equal(plainLine.never_bought, false);
  // an inactive product cannot be put on a list
  await pool.query("UPDATE products SET active = false WHERE id = $1", [plain.id]);
  assert.equal((await add({ supplier: name, product_id: plain.id })).status, 404);
});
