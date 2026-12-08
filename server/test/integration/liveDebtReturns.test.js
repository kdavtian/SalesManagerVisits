// A returned app order in the live debt (owner, 2026-12-08, customer 10417): the Excel says 547,500 and the app's delivered order the Excel
// does not hold was fully returned; the live debt must stay 547,500, not add the order's total. A partial return counts the rest.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { liveBalance } from "../../src/money/liveDebt.js";
import { pendingCreditFor } from "../../src/orders/orderReturns.js";

let rep, director, cookies = {}, customer, product, erpId;
const orderIds = [];
test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  director = await createUser("sales_director");
  cookies.rep = await loginAs(rep.email);
  cookies.director = await loginAs(director.email);
  erpId = `LDR-${Date.now()}`;
  customer = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: erpId });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, balance0_amd, synced_at) VALUES ($1, 'x', 547500, 0, now())", [erpId]);
  product = await createProduct({ unit: "4L", unit_price_amd: 10000 });
});
test.after(async () => {
  await pool.query("DELETE FROM group_posts WHERE ref_id = ANY($1)", [orderIds]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [erpId]);
  await cleanupAll();
  await stopTestServer();
});

async function deliveredOrder(quantity) {
  const res = await apiRequest("/api/orders", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, payment_method: "cash", payment_term_days: 7, items: [{ product_id: product.id, quantity }] } });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  orderIds.push(res.data.id);
  trackOrder(res.data.id);
  await pool.query("UPDATE orders SET status = 'delivered', erp_matched_order_id = NULL WHERE id = $1", [res.data.id]);
  return res.data.id;
}
async function returnAndApprove(orderId, quantity) {
  const { rows: [line] } = await pool.query("SELECT id FROM order_items WHERE order_id = $1", [orderId]);
  const made = await apiRequest("/api/returns/", { method: "POST", cookie: cookies.rep, body: { order_id: orderId, reason: "damaged", items: [{ order_item_id: line.id, quantity }] } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal((await apiRequest(`/api/returns/${made.data.id}/approve`, { method: "POST", cookie: cookies.director, body: {} })).status, 200);
}
const card = async () => (await apiRequest(`/api/customers/${customer.id}`, { cookie: cookies.rep })).data;

test("a fully returned app order adds nothing; a partly returned one adds the rest; the credit is not shown twice", async () => {
  const full = await deliveredOrder(10); // 100,000
  assert.equal(await liveBalance(pool, customer.id), 647500, "delivered, not in the Excel yet: counted");
  await returnAndApprove(full, 10);
  assert.equal(await liveBalance(pool, customer.id), 547500, "fully returned: the Excel figure alone");
  let c = await card();
  assert.equal(c.live_debt.debt_amd, 547500);
  assert.equal(c.live_debt.orders_not_in_excel_amd, 0);
  assert.equal((await pendingCreditFor(customer.id)).amd, 0, "already taken off the live debt: no separate return credit");

  const part = await deliveredOrder(5); // 50,000
  await returnAndApprove(part, 2); // 20,000 back
  assert.equal(await liveBalance(pool, customer.id), 577500);
  c = await card();
  assert.equal(c.live_debt.orders_not_in_excel_amd, 30000);

  // the Excel has booked the return (the sync found its negative lines) but the order never matched: the sale and its return sit under
  // one Excel order (nets to 0 / to the rest, never the app total), so the Excel debt already holds both. The order adds nothing
  // (owner, 2026-12-08 evening: after the sync recorded the return, the fully returned 780,500 order was back on the debt).
  await pool.query("UPDATE order_returns SET recorded_at = now() WHERE order_id = ANY($1)", [[full, part]]);
  assert.equal(await liveBalance(pool, customer.id), 547500, "a booked return: the Excel holds the order, the Excel figure alone");
  c = await card();
  assert.equal(c.live_debt.debt_amd, 547500);
  assert.equal(c.live_debt.orders_not_in_excel_amd, 0);
  await pool.query("UPDATE order_returns SET recorded_at = NULL WHERE order_id = $1", [part]);

  // once the Excel holds the order (matched), its return is a credit the Excel has not booked yet: shown on the card again
  await pool.query("UPDATE orders SET erp_matched_order_id = 'X-1' WHERE id = $1", [part]);
  assert.equal((await pendingCreditFor(customer.id)).amd, 20000);
});
