// Order 26120302 (owner, 2026-12-11): the rep typed Royal Coolant, the accountant Antifreeze; once the order was corrected to the Excel's
// products nothing offered to link it, because its total still differed (the app keeps its own prices). GET /orders/:id/erp-candidates
// now marks an Excel order with the same product codes and quantities as a twin (matches), first in the list, whatever its prices.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const ERP = `ITW${Date.now().toString(36)}`;
const P1 = `TWA${Date.now().toString(36)}`;
const P2 = `TWB${Date.now().toString(36)}`;
let acc, rep, cookie, customer, order, productIds = [];

test.before(async () => {
  await startTestServer();
  acc = await createUser("accountant");
  rep = await createUser("sales_manager");
  cookie = await loginAs(acc.email);
  customer = await createCustomer({ created_by: rep.id, erp_customer_id: ERP });
  for (const code of [P1, P2]) {
    productIds.push((await pool.query("INSERT INTO products (name, unit, unit_price_amd, brand, erp_product_id, active) VALUES ($1, '1L', 2000, 'Royal', $1, true) RETURNING id", [code])).rows[0].id);
  }
  order = trackOrder((await pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, order_code) VALUES ($1, $2, 'delivered', 12000, $3) RETURNING id", [customer.id, rep.id, `TW-${ERP}`])).rows[0].id);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price_amd, line_total_amd) VALUES ($1, $2, 'Royal Coolant', 3, 2000, 6000), ($1, $3, 'Royal Antifreeze', 3, 2000, 6000)", [order, ...productIds]);
  // the Excel: the same two products and quantities at other prices (13,500), the codes in another case; and a different order
  await pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES
       ($1, 'X-TWIN', CURRENT_DATE, lower($2), 3, 7500), ($1, 'X-TWIN', CURRENT_DATE, $3, 3, 6000),
       ($1, 'X-OTHER', CURRENT_DATE, $2, 2, 12500)`,
    [ERP, P1, P2]
  );
});
test.after(async () => {
  await pool.query("DELETE FROM order_items WHERE order_id = $1", [order]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [ERP]);
  await pool.query("DELETE FROM products WHERE id = ANY($1)", [productIds]);
  await cleanupAll();
  await stopTestServer();
});

test("the Excel order with the same products and quantities is the twin, first, though its total differs by 1,500", async () => {
  const r = await apiRequest(`/api/orders/${order}/erp-candidates`, { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.data.map((c) => [c.erp_order_id, c.same_products, c.matches, c.suggest]),
    [["X-TWIN", true, true, true], ["X-OTHER", false, false, false]],
    "X-OTHER is closer in total (500) but holds other products"
  );
});

test("the same products ordered twice: the Excel order is not suggested to either (unique both ways, like the auto-match)", async () => {
  const second = trackOrder((await pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, order_code) VALUES ($1, $2, 'delivered', 12000, $3) RETURNING id", [customer.id, rep.id, `TW2-${ERP}`])).rows[0].id);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price_amd, line_total_amd) VALUES ($1, $2, 'a', 3, 2000, 6000), ($1, $3, 'b', 3, 2000, 6000)", [second, ...productIds]);
  try {
    const r = await apiRequest(`/api/orders/${order}/erp-candidates`, { cookie });
    const twin = r.data.find((c) => c.erp_order_id === "X-TWIN");
    assert.equal(twin.matches, true);
    assert.equal(twin.ambiguous, true);
    assert.equal(twin.suggest, false);
  } finally {
    await pool.query("DELETE FROM order_items WHERE order_id = $1", [second]);
    await pool.query("DELETE FROM orders WHERE id = $1", [second]);
  }
});

test("this order matches X and Y, Y also matches another order: X is not suggested (forward uniqueness, Codex review of #774)", async () => {
  // Y (13,000) holds this order's products too; app order B totals 13,000 with other products, so Y is B's twin by total
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, 'X-Y', CURRENT_DATE, $2, 3, 7000), ($1, 'X-Y', CURRENT_DATE, $3, 3, 6000)", [ERP, P1, P2]);
  const b = trackOrder((await pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, order_code) VALUES ($1, $2, 'delivered', 13000, $3) RETURNING id", [customer.id, rep.id, `TWB-${ERP}`])).rows[0].id);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price_amd, line_total_amd) VALUES ($1, $2, 'a', 1, 13000, 13000)", [b, productIds[0]]);
  try {
    const r = await apiRequest(`/api/orders/${order}/erp-candidates`, { cookie });
    const by = Object.fromEntries(r.data.map((c) => [c.erp_order_id, c]));
    assert.equal(by["X-TWIN"].matches && !by["X-TWIN"].ambiguous, true);
    assert.equal(by["X-Y"].ambiguous, true);
    assert.equal(r.data.some((c) => c.suggest), false, "two possible twins: no suggestion");
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE order_id = 'X-Y'");
    await pool.query("DELETE FROM order_items WHERE order_id = $1", [b]);
    await pool.query("DELETE FROM orders WHERE id = $1", [b]);
  }
});

test("the suggested twin stays in the list of 20 though 20 older same-total orders come before it (Codex review of #774)", async () => {
  // 20 free Excel orders of 12,000 (the app order's exact total), dated 20-29 days back: matches, outside the window
  const vals = Array.from({ length: 20 }, (_, i) => `('${ERP}', 'X-OLD${i}', CURRENT_DATE - ${20 + (i % 10)}, 12000)`).join(", ");
  await pool.query(`INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd) VALUES ${vals}`);
  try {
    const r = await apiRequest(`/api/orders/${order}/erp-candidates`, { cookie });
    assert.equal(r.data.length, 20);
    assert.equal(r.data[0].erp_order_id, "X-TWIN");
    assert.equal(r.data[0].suggest, true);
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE 'X-OLD%'");
  }
});

test("an Excel line with an unknown quantity: products alone are no proof, the order is not a twin (Codex review of #774)", async () => {
  // the same product twice in the Excel, once with qty 3 and once unknown: SUM would hide the unknown and claim 3 units
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, 'X-TWIN', CURRENT_DATE, $2, NULL, 0)", [ERP, P1]);
  try {
    const r = await apiRequest(`/api/orders/${order}/erp-candidates`, { cookie });
    const twin = r.data.find((c) => c.erp_order_id === "X-TWIN");
    assert.equal(twin.same_products, false);
    assert.equal(twin.suggest, false);
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1 AND order_id = 'X-TWIN' AND qty IS NULL", [ERP]);
  }
});

test("linking the twin records the order", async () => {
  const linked = await apiRequest(`/api/orders/${order}/link-erp`, { method: "POST", cookie, body: { erp_order_id: "X-TWIN" } });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.status, "recorded");
  assert.equal(linked.data.erp_matched_order_id, "X-TWIN");
});
