// Orders search by product (owner 2026-12-01: "add search engine in orders to search with products names"). GET /api/orders?q=
// and the region list /api/order-meta/list?q= find an order by a product on it (the line's name, the catalogue name, the SKU),
// return the matching lines as matched_products, keep the old matches (code, customer), and a rep still sees only their own.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const tag = `Psrch${Date.now()}`;
let admin;
let rep;
let otherRep;
let adminCookie;
let repCookie;
let customer;
let orderWithOil; // rep's order: Edge oil x6 + a filter
let orderOther; // other rep's order with the same oil
let product;

async function order(userId, code, lines) {
  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, payment_method)
     VALUES ($1, $2, 'submitted', 1000, $3, 'cash') RETURNING id`,
    [customer.id, userId, code]
  );
  trackOrder(rows[0].id);
  for (const [productId, name, qty] of lines) {
    await pool.query(
      "INSERT INTO order_items (order_id, product_id, product_name, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, $3, 100, $4, $5)",
      [rows[0].id, productId, name, qty, qty * 100]
    );
  }
  return rows[0].id;
}

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  otherRep = await createUser("sales_manager");
  adminCookie = await loginAs(admin.email);
  repCookie = await loginAs(rep.email);
  customer = await createCustomer({ created_by: admin.id, name: `${tag} Garage` });
  product = await createProduct({ name: `${tag} Magnatec 5W-40 4L` });
  await pool.query("UPDATE products SET sku = $1 WHERE id = $2", [`SKU${tag}`, product.id]);
  orderWithOil = await order(rep.id, `${tag}-A`, [
    [null, `${tag} EDGE 5W-30 4L`, 6],
    [null, `${tag} Oil filter`, 2],
  ]);
  orderOther = await order(otherRep.id, `${tag}-B`, [[product.id, "renamed line", 3]]);
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});

const list = async (query, cookie = adminCookie, path = "/api/orders") => {
  const res = await apiRequest(`${path}?${query}`, { cookie });
  assert.equal(res.status, 200);
  return res.data.rows;
};

test("a product name on the order finds it, with the matching line and quantity", async () => {
  const rows = await list(`q=${encodeURIComponent(`${tag} edge`)}`);
  assert.deepEqual(rows.map((r) => r.id), [orderWithOil]);
  assert.deepEqual(rows[0].matched_products, [{ name: `${tag} EDGE 5W-30 4L`, qty: 6 }]);
});

test("the catalogue name and the SKU find the order even when the line was renamed", async () => {
  assert.deepEqual((await list(`q=${encodeURIComponent(`${tag} magnatec`)}`)).map((r) => r.id), [orderOther]);
  const bySku = await list(`q=SKU${tag}`);
  assert.deepEqual(bySku.map((r) => r.id), [orderOther]);
  assert.deepEqual(bySku[0].matched_products, [{ name: "renamed line", qty: 3 }]);
});

test("every word must match: product + customer narrows, a product not on the order excludes it", async () => {
  assert.deepEqual((await list(`q=${encodeURIComponent(`${tag} garage filter`)}`)).map((r) => r.id), [orderWithOil]);
  assert.deepEqual(await list(`q=${encodeURIComponent(`${tag} edge nosuchproductxyz`)}`), []);
});

test("order code and customer still match; no search means no matched_products", async () => {
  const byCode = await list(`q=${tag}-A`);
  assert.deepEqual(byCode.map((r) => r.id), [orderWithOil]);
  assert.equal(byCode[0].matched_products, null);
  const all = await list(`user_id=${rep.id}`);
  assert.ok(all.every((r) => r.matched_products === null));
});

test("a rep searching a product sees only their own orders", async () => {
  const rows = await list(`q=${encodeURIComponent(tag)}`, repCookie);
  assert.deepEqual(rows.map((r) => r.id), [orderWithOil]);
  const region = await list(`q=${encodeURIComponent(tag)}`, repCookie, "/api/order-meta/list");
  assert.deepEqual(region.map((r) => r.id), [orderWithOil]);
});

test("the region list answers the same product search", async () => {
  const rows = await list(`q=${encodeURIComponent(`${tag} edge`)}`, adminCookie, "/api/order-meta/list");
  assert.deepEqual(rows.map((r) => r.id), [orderWithOil]);
  assert.deepEqual(rows[0].matched_products, [{ name: `${tag} EDGE 5W-30 4L`, qty: 6 }]);
});

test("LIKE wildcards in the search are literal", async () => {
  assert.deepEqual(await list(`q=${encodeURIComponent(`${tag} %`)}`), []);
});

test("the customer's sales channel still matches, as the old on-phone search did", async () => {
  await pool.query("UPDATE customers SET sales_channel = $1 WHERE id = $2", [`Chan${tag}`, customer.id]);
  const rows = await list(`q=Chan${tag}`);
  assert.deepEqual(rows.map((r) => r.id).sort(), [orderWithOil, orderOther].sort());
});

test("a date finds the orders placed that day (Yerevan time), with or without the year", async () => {
  await pool.query("UPDATE orders SET created_at = '2025-11-12 10:00+04' WHERE id = $1", [orderWithOil]);
  await pool.query("UPDATE orders SET created_at = '2025-11-13 10:00+04' WHERE id = $1", [orderOther]);
  const ids = async (q) => (await list(`q=${encodeURIComponent(`${tag} ${q}`)}`)).map((r) => r.id);
  assert.deepEqual(await ids("12.11"), [orderWithOil]);
  assert.deepEqual(await ids("12.11.2025"), [orderWithOil]);
  assert.deepEqual(await ids("12.11.25"), [orderWithOil]);
  assert.deepEqual(await ids("2025-11-13"), [orderOther]);
  assert.deepEqual(await ids("12.11.2024"), []);
  assert.deepEqual(await ids("45.11"), []); // not a date: only the text match is left
});

test("parseSearchDate: what counts as a date", async () => {
  const { parseSearchDate } = await import("../../src/orders/orderSearch.js");
  assert.deepEqual(parseSearchDate("12.11"), { day: 12, month: 11, year: null });
  assert.deepEqual(parseSearchDate("1/2/26"), { day: 1, month: 2, year: 2026 });
  assert.deepEqual(parseSearchDate("2026-11-12"), { day: 12, month: 11, year: 2026 });
  for (const w of ["12.13", "5W30", "4L", "2026", "12.11.123"]) assert.equal(parseSearchDate(w), null, w);
});
