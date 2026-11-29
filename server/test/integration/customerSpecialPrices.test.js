// Special pricelist of a Gold customer: PUT /api/customers/:id/product-prices, and the order picks the saved price.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

let admin, adminCookie, rep, repCookie, gold, silverCustomer, p1, p2;
test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  adminCookie = await loginAs(admin.email);
  rep = await createUser("sales_manager");
  repCookie = await loginAs(rep.email);
  gold = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id, erp_customer_id: `SP-${Date.now()}` });
  silverCustomer = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id });
  await pool.query("UPDATE customers SET customer_tier = 'gold' WHERE id = $1", [gold.id]);
  await pool.query("UPDATE customers SET customer_tier = 'silver' WHERE id = $1", [silverCustomer.id]);
  p1 = await createProduct({ unit: "4L" });
  p2 = await createProduct({ unit: "1L" });
  for (const p of [p1, p2]) await pool.query("UPDATE products SET bronze_price_amd = 60000, silver_price_amd = 57000, gold_price_amd = 54000 WHERE id = $1", [p.id]);
});
test.after(async () => {
  await pool.query("DELETE FROM customer_product_prices WHERE customer_id = ANY($1)", [[gold.id, silverCustomer.id]]);
  await pool.query("DELETE FROM customer_product_price_history WHERE customer_id = ANY($1)", [[gold.id, silverCustomer.id]]);
  await cleanupAll();
  await stopTestServer();
});

const put = (cookie, id, prices) => apiRequest(`/api/customers/${id}/product-prices`, { method: "PUT", cookie, body: { prices } });

test("only reviewer roles save special prices, only for Gold customers; null removes one", async () => {
  assert.equal((await put(repCookie, gold.id, [{ product_id: p1.id, price_amd: 50000 }])).status, 403);
  assert.equal((await put(adminCookie, silverCustomer.id, [{ product_id: p1.id, price_amd: 50000 }])).status, 409);
  assert.equal((await put(adminCookie, gold.id, [])).status, 400);
  assert.equal((await put(adminCookie, gold.id, [{ product_id: p1.id, price_amd: -5 }])).status, 400);
  const saved = await put(adminCookie, gold.id, [{ product_id: p1.id, price_amd: 50000 }, { product_id: p2.id, price_amd: 57000 }]);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.map((r) => [r.product_id, r.price_amd]).sort(), [[p1.id, 50000], [p2.id, 57000]].sort());
  const again = await put(adminCookie, gold.id, [{ product_id: p2.id, price_amd: null }]);
  assert.deepEqual(again.data.map((r) => r.product_id), [p1.id]);
  assert.deepEqual((await apiRequest(`/api/customers/${gold.id}/product-prices`, { cookie: repCookie })).data.map((r) => r.price_amd), [50000], "everyone can read them");
});

test("a new order for the Gold customer uses the special price automatically, the other product the Silver list price", async () => {
  const res = await apiRequest("/api/orders", {
    method: "POST",
    cookie: repCookie,
    body: { customer_id: gold.id, payment_method: "invoice", items: [{ product_id: p1.id, quantity: 2 }, { product_id: p2.id, quantity: 1 }] },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackOrder(res.data.id);
  const byProduct = Object.fromEntries(res.data.items.map((i) => [i.product_id, Number(i.unit_price_amd)]));
  assert.equal(byProduct[p1.id], 50000, "special price");
  assert.equal(byProduct[p2.id], 57000, "Gold pays the Silver list without a special price");
});

test("migration 189 records the Excel Gold prices as special prices of customer 10001, keeping one already set", async () => {
  const fs = await import("node:fs");
  const sql = fs.readFileSync(new URL("../../migrations/189_gold_prices_to_customer_10001.sql", import.meta.url), "utf8");
  const gmm = await createCustomer({ created_by: admin.id });
  const p3 = await createProduct({ unit: "20L" });
  await pool.query("UPDATE products SET silver_price_amd = 30000, gold_price_amd = 0 WHERE id = $1", [p3.id]); // no Gold price: no special price
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); // rolled back: the shared test database keeps no 10001
    await client.query("UPDATE customers SET erp_customer_id = '10001', customer_tier = 'gold' WHERE id = $1", [gmm.id]);
    await client.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd) VALUES ($1, $2, 51000)", [gmm.id, p2.id]);
    await client.query(sql);
    await client.query(sql); // safe to run twice
    const { rows } = await client.query("SELECT product_id, price_amd::int AS price FROM customer_product_prices WHERE customer_id = $1 AND product_id = ANY($2)", [gmm.id, [p1.id, p2.id, p3.id]]);
    const byProduct = Object.fromEntries(rows.map((r) => [r.product_id, r.price]));
    assert.equal(byProduct[p1.id], 54000, "the Gold price it pays today");
    assert.equal(byProduct[p2.id], 51000, "a special price already set is kept");
    assert.equal(byProduct[p3.id], undefined);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

// Plan 1.2 (owner, 2026-11-29): every change of a special price is kept (who, when, old / new, net and landing cost at that moment), from the
// Special pricelist and from a price typed on an order; management gets a review list of prices below net cost or above the list price.
test("history: every change with who, when, old and new price and the costs at that moment; a same-value save writes nothing", async () => {
  const director = await createUser("sales_director");
  const directorCookie = await loginAs(director.email);
  const p4 = await createProduct({ unit: "4L" });
  await pool.query("UPDATE products SET bronze_price_amd = 60000, silver_price_amd = 57000, landing_cost_amd = 40000, net_cost_amd = 45000 WHERE id = $1", [p4.id]);
  assert.equal((await put(directorCookie, gold.id, [{ product_id: p4.id, price_amd: 52000 }])).status, 200);
  assert.equal((await put(directorCookie, gold.id, [{ product_id: p4.id, price_amd: 52000 }])).status, 200, "same value again");
  assert.equal((await put(adminCookie, gold.id, [{ product_id: p4.id, price_amd: 38000 }])).status, 200);
  assert.equal((await put(adminCookie, gold.id, [{ product_id: p4.id, price_amd: null }])).status, 200);

  const h = await apiRequest(`/api/special-prices/history/${gold.id}?product_id=${p4.id}`, { cookie: directorCookie });
  assert.equal(h.status, 200, JSON.stringify(h.data));
  assert.deepEqual(h.data.map((r) => [r.old_price_amd, r.new_price_amd]), [[38000, null], [52000, 38000], [null, 52000]], "newest first, no row for the repeat");
  const first = h.data[2];
  assert.equal(first.changed_by_name, director.name);
  assert.equal(first.source, "pricelist");
  assert.equal(first.landing_cost_amd, 40000);
  assert.equal(first.list_price_amd, 57000);
  assert.ok(first.net_cost_amd > 40000, "net cost at the 52,000 price, per pack");
  assert.equal(h.data[1].changed_by_name, admin.name);
  assert.equal((await apiRequest(`/api/special-prices/history/${gold.id}`, { cookie: repCookie })).status, 403, "the rep cannot read it");
});

test("a price a director types on an order is kept in the history too", async () => {
  const director = await createUser("sales_director");
  const directorCookie = await loginAs(director.email);
  const p5 = await createProduct({ unit: "1L" });
  await pool.query("UPDATE products SET bronze_price_amd = 6000, silver_price_amd = 5500, stock_qty = 50 WHERE id = $1", [p5.id]);
  const res = await apiRequest("/api/orders", {
    method: "POST",
    cookie: directorCookie,
    body: { customer_id: gold.id, payment_method: "invoice", items: [{ product_id: p5.id, quantity: 1, unit_price_amd: 5000, price_override: true }] },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackOrder(res.data.id);
  const h = await apiRequest(`/api/special-prices/history/${gold.id}?product_id=${p5.id}`, { cookie: directorCookie });
  assert.deepEqual(h.data.map((r) => [r.old_price_amd, r.new_price_amd, r.source]), [[null, 5000, "order"]]);
});

test("review list: below net cost or above the list price, for admin / CEO / sales director only", async () => {
  const p6 = await createProduct({ unit: "4L" });
  const p7 = await createProduct({ unit: "4L" });
  const p8 = await createProduct({ unit: "4L" });
  for (const p of [p6, p7, p8]) await pool.query("UPDATE products SET bronze_price_amd = 60000, silver_price_amd = 57000, landing_cost_amd = 40000, net_cost_amd = 45000 WHERE id = $1", [p.id]);
  await put(adminCookie, gold.id, [{ product_id: p6.id, price_amd: 41000 }, { product_id: p7.id, price_amd: 59000 }, { product_id: p8.id, price_amd: 55000 }]);
  const director = await createUser("sales_director");
  const ops = await createUser("operations_director");
  const r = await apiRequest(`/api/special-prices/review?customer_id=${gold.id}`, { cookie: await loginAs(director.email) });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const byProduct = Object.fromEntries(r.data.map((x) => [x.product_id, x]));
  assert.equal(byProduct[p6.id]?.below_net_cost, true, "41,000 is under the net cost at that price");
  assert.equal(byProduct[p7.id]?.above_list, true, "59,000 is above the 57,000 Silver list");
  assert.equal(byProduct[p8.id], undefined, "55,000 is fine");
  assert.ok((await apiRequest("/api/special-prices/review", { cookie: adminCookie })).data.some((x) => x.customer_id === gold.id), "the all-customers list");
  assert.equal((await apiRequest("/api/special-prices/review", { cookie: await loginAs(ops.email) })).status, 403);
  assert.equal((await apiRequest("/api/special-prices/review", { cookie: repCookie })).status, 403);
});

test("migration 233 gives each existing special price one starting history row", async () => {
  const fs = await import("node:fs");
  const sql = fs.readFileSync(new URL("../../migrations/233_promo_orders_special_price_history.sql", import.meta.url), "utf8");
  const c2 = await createCustomer({ created_by: admin.id });
  const p9 = await createProduct({ unit: "1L" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd, set_by) VALUES ($1, $2, 4000, $3)", [c2.id, p9.id, admin.id]);
    await client.query(sql);
    await client.query(sql); // safe to run twice
    const { rows } = await client.query("SELECT old_price_amd, new_price_amd::int AS np, source, changed_by FROM customer_product_price_history WHERE customer_id = $1", [c2.id]);
    assert.deepEqual(rows, [{ old_price_amd: null, np: 4000, source: "before_history", changed_by: admin.id }]);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

test("an order refused after pricing changes no special price and writes no history (review 2026-11-29)", async () => {
  const director = await createUser("sales_director");
  const p10 = await createProduct({ unit: "1L" });
  await pool.query("UPDATE products SET bronze_price_amd = 6000, silver_price_amd = 5500, stock_qty = 50 WHERE id = $1", [p10.id]);
  const res = await apiRequest("/api/orders", {
    method: "POST",
    cookie: await loginAs(director.email),
    body: { customer_id: gold.id, payment_method: "invoice", downpayment_amd: 999999, items: [{ product_id: p10.id, quantity: 1, unit_price_amd: 5000, price_override: true }] },
  });
  assert.equal(res.status, 400, JSON.stringify(res.data));
  const { rows } = await pool.query("SELECT 1 FROM customer_product_prices WHERE customer_id = $1 AND product_id = $2 UNION ALL SELECT 1 FROM customer_product_price_history WHERE customer_id = $1 AND product_id = $2", [gold.id, p10.id]);
  assert.equal(rows.length, 0);
});
