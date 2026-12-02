// What a return does to the money (owner, 2026-12-02, migration 236): "reduce the total" shows the returned amount and the net on the order;
// "send a replacement" makes exactly one new order of the same goods at the return's own price when the return is approved.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { decideReturn } from "../../src/orders/orderReturns.js";
import { createReplacementOrder } from "../../src/orders/returnReplacement.js";

let rep, director, warehouse, cookies = {}, customer, product, product2;
test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  director = await createUser("sales_director");
  warehouse = await createUser("warehouse_manager");
  for (const [k, u] of Object.entries({ rep, director, warehouse })) cookies[k] = await loginAs(u.email);
  customer = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: `RR-${Date.now()}` });
  product = await createProduct({ unit: "4L", unit_price_amd: 10000 });
  product2 = await createProduct({ unit: "1L", unit_price_amd: 2000 });
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});

const call = (who, path, method = "GET", body) => apiRequest(`/api/returns${path}`, { method, cookie: cookies[who], body });
const getOrder = async (id, who = "rep") => (await apiRequest(`/api/orders/${id}`, { cookie: cookies[who] })).data;
// a delivered order of 10 x 10,000 + 5 x 2,000 = 110,000 (optionally with an order discount spread over the lines)
async function deliveredOrder(discountPct = 0) {
  const res = await apiRequest("/api/orders", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, payment_method: "cash", payment_term_days: 7, items: [{ product_id: product.id, quantity: 10 }, { product_id: product2.id, quantity: 5 }] } });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackOrder(res.data.id);
  await pool.query("UPDATE orders SET status = 'delivered', discount_pct = $2, total_amd = total_amd * (1 - $2::numeric / 100) WHERE id = $1", [res.data.id, discountPct]);
  return res.data.id;
}
const lines = async (orderId) => (await pool.query("SELECT id, product_id, quantity::float8 AS q FROM order_items WHERE order_id = $1 ORDER BY id", [orderId])).rows;
const replacementsOf = async (returnId) => (await pool.query("SELECT * FROM orders WHERE replacement_for_return_id = $1", [returnId])).rows;

test("reduce the total (the default): the order sheet shows total, returned and net; a waiting return is shown apart; the total itself never changes", async () => {
  const orderId = await deliveredOrder();
  const [a, b] = await lines(orderId);
  const made = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", items: [{ order_item_id: a.id, quantity: 1 }] });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  let o = await getOrder(orderId);
  assert.equal(Number(o.total_amd), 110000);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.pending_amd, o.returns_summary.net_amd], [0, 10000, 110000], "waiting: not in the net yet");
  assert.equal((await call("rep", `/?order_id=${orderId}`)).data[0].resolution, "credit");

  assert.equal((await call("director", `/${made.data.id}/approve`, "POST", {})).status, 200);
  o = await getOrder(orderId);
  assert.equal(Number(o.total_amd), 110000, "orders.total_amd is never changed (Excel / ERP match)");
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.pending_amd, o.returns_summary.net_amd], [10000, 0, 100000]);
  assert.deepEqual(o.returns_summary.replacements, []);
  assert.equal(await replacementsOf(made.data.id).then((r) => r.length), 0, "a credit return makes no order");

  // a second return, rejected: it changes nothing
  const second = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", items: [{ order_item_id: b.id, quantity: 2 }] });
  assert.equal((await call("director", `/${second.data.id}/reject`, "POST", { note: "no" })).status, 200);
  o = await getOrder(orderId);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.pending_amd, o.returns_summary.net_amd], [10000, 0, 100000]);

  // the customer's credit is the approved credit return (as before)
  const c = (await apiRequest(`/api/customers/${customer.id}`, { cookie: cookies.rep })).data;
  assert.ok(c.pending_return_credit.amd >= 10000);
});

test("send a replacement: approval makes exactly one order of the returned lines at the return's price, linked both ways; a retry makes no second", async () => {
  const orderId = await deliveredOrder(10); // 99,000: the credit is the price the customer paid (9,000 / 1,800 per unit)
  const [a, b] = await lines(orderId);
  const made = await call("rep", "/", "POST", { order_id: orderId, reason: "wrong_product", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 2 }, { order_item_id: b.id, quantity: 1 }] });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const id = made.data.id;
  assert.equal(made.data.status, "requested");
  assert.equal(await replacementsOf(id).then((r) => r.length), 0, "nothing is made before the approval");
  let o = await getOrder(orderId);
  assert.equal(o.returns_summary.replacements.length, 1);
  assert.equal(o.returns_summary.replacements[0].order_id, null, "waiting: no order yet");
  assert.equal(o.returns_summary.pending_amd, 0, "a replacement does not reduce the total");

  const approved = await call("director", `/${id}/approve`, "POST", {});
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const [repl] = await replacementsOf(id);
  assert.ok(repl, "the replacement order exists");
  trackOrder(repl.id);
  assert.equal(approved.data.replacement_order.id, repl.id);
  const ret = (await pool.query("SELECT * FROM order_returns WHERE id = $1", [id])).rows[0];
  assert.equal(ret.replacement_order_id, repl.id);
  assert.equal(ret.status, "approved");
  // same customer, the original order's rep and payment terms, no discount, normal office queue, nothing waiting for approval
  assert.equal(repl.customer_id, customer.id);
  assert.equal(repl.user_id, rep.id);
  assert.equal(repl.status, "submitted");
  assert.deepEqual([repl.payment_method, repl.payment_term_days], ["cash", 7]);
  assert.deepEqual([Number(repl.discount_pct), Number(repl.discount_amd), repl.approval_status, repl.credit_status], [0, 0, "not_required", "not_required"]);
  assert.equal(Number(repl.total_amd), Number(ret.credit_amd));
  assert.equal(Number(repl.total_amd), 2 * 9000 + 1800);
  assert.match(repl.note, new RegExp(`^Replacement for return #${id} of order `));
  assert.ok(repl.order_code);
  const replLines = (await pool.query("SELECT product_id, product_name, quantity::float8 AS q, unit_price_amd::float8 AS unit, line_total_amd::float8 AS total FROM order_items WHERE order_id = $1 ORDER BY id", [repl.id])).rows;
  assert.deepEqual(replLines.map((l) => [l.product_id, l.q, l.unit, l.total]), [[product.id, 2, 9000, 18000], [product2.id, 1, 1800, 1800]]);
  const hist = (await pool.query("SELECT new_status, reason FROM order_status_history WHERE order_id = $1", [repl.id])).rows;
  assert.deepEqual(hist.map((h) => h.new_status), ["submitted"]);

  // both sheets say it: the original links its replacement, the replacement names the original; the original's total is not reduced
  o = await getOrder(orderId);
  assert.deepEqual(o.returns_summary.replacements.map((r) => [r.order_id, r.order_code, r.amount_amd]), [[repl.id, repl.order_code, 19800]]);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.net_amd], [0, Number(o.total_amd)]);
  const ro = await getOrder(repl.id);
  assert.deepEqual(ro.returns_summary.replacement_for, { return_id: id, order_id: orderId, order_code: o.order_code });
  assert.equal(ro.replacement_for_return_id, id);
  const listed = (await call("rep", `/?order_id=${orderId}`)).data[0];
  assert.deepEqual([listed.resolution, listed.replacement_order_id, listed.replacement_order_code], ["replacement", repl.id, repl.order_code]);

  // approving again: refused, still one order
  assert.equal((await call("director", `/${id}/approve`, "POST", {})).status, 409);
  // a retry of the creation itself (same return): the same order back, nothing new
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const again = await createReplacementOrder(client, ret, { id: orderId, customer_id: customer.id, user_id: rep.id }, director.id);
    await client.query("COMMIT");
    assert.deepEqual([again.id, again.created], [repl.id, false]);
  } finally {
    client.release();
  }
  assert.equal((await replacementsOf(id)).length, 1);
  // and the database refuses a second order pointing at the same return
  await assert.rejects(pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, replacement_for_return_id) VALUES ($1, $2, 'draft', 1, $3)", [customer.id, rep.id, id]), /orders_replacement_for_return_uidx/);

  // the warehouse takes the goods back as before; the replacement order is untouched by it
  const detail = (await call("warehouse", "/?status=approved")).data.find((r) => r.id === id);
  assert.equal((await call("warehouse", `/${id}/receive`, "POST", { items: detail.items.map((i) => ({ id: i.id, condition: "good" })) })).status, 200);
  assert.equal((await pool.query("SELECT status FROM orders WHERE id = $1", [repl.id])).rows[0].status, "submitted");

  // the replacement order is in the normal confirm queue (Requests / Orders), visible to its rep
  const mine = (await apiRequest(`/api/orders?customer_id=${customer.id}`, { cookie: cookies.rep })).data;
  const rows = Array.isArray(mine) ? mine : mine.orders ?? mine.rows ?? [];
  assert.ok(rows.some((r) => r.id === repl.id), "the rep sees the replacement order in their list");
});

test("the approver may change the outcome while approving; a rejected replacement return makes nothing", async () => {
  const orderId = await deliveredOrder();
  const [a] = await lines(orderId);
  // asked as a credit, approved as a replacement
  const one = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", items: [{ order_item_id: a.id, quantity: 1 }] });
  assert.equal((await call("director", `/${one.data.id}/approve`, "POST", { resolution: "nonsense" })).status, 400);
  const ok = await call("director", `/${one.data.id}/approve`, "POST", { resolution: "replacement" });
  assert.equal(ok.status, 200);
  const [made] = await replacementsOf(one.data.id);
  trackOrder(made.id);
  assert.equal(Number(made.total_amd), 10000);

  // asked as a replacement, approved as a credit: no order
  const two = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 1 }] });
  assert.equal((await call("director", `/${two.data.id}/approve`, "POST", { resolution: "credit" })).status, 200);
  assert.equal((await replacementsOf(two.data.id)).length, 0);
  assert.equal((await pool.query("SELECT resolution FROM order_returns WHERE id = $1", [two.data.id])).rows[0].resolution, "credit");

  // a replacement return rejected: nothing made, ever
  const three = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 1 }] });
  assert.equal((await call("director", `/${three.data.id}/reject`, "POST", { note: "no" })).status, 200);
  assert.equal((await replacementsOf(three.data.id)).length, 0);
  await assert.rejects(decideReturn(director, three.data.id, { approve: true }), /Already decided/);
  assert.equal((await replacementsOf(three.data.id)).length, 0);

  const o = await getOrder(orderId);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.net_amd], [10000, 100000], "only the credit return reduces the total");
  assert.deepEqual(o.returns_summary.replacements.map((r) => r.order_id), [made.id], "the rejected one is not listed");
});

test("a director's own replacement return is approved at once and makes the order; a cancellation ignores the choice", async () => {
  const orderId = await deliveredOrder();
  const [a] = await lines(orderId);
  const res = await call("director", "/", "POST", { order_id: orderId, reason: "quality", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 3 }] });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.status, "approved");
  assert.ok(res.data.replacement_order?.id);
  trackOrder(res.data.replacement_order.id);
  assert.equal((await replacementsOf(res.data.id)).length, 1);

  // a cancellation (order not delivered): unchanged, always "credit", never an order
  const sub = await apiRequest("/api/orders", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, payment_method: "cash", items: [{ product_id: product.id, quantity: 1 }] } });
  trackOrder(sub.data.id);
  await pool.query("UPDATE orders SET status = 'confirmed' WHERE id = $1", [sub.data.id]);
  const cancel = await call("rep", "/", "POST", { order_id: sub.data.id, reason: "changed_mind", resolution: "replacement" });
  assert.equal(cancel.data.status, "requested");
  assert.equal((await pool.query("SELECT resolution FROM order_returns WHERE id = $1", [cancel.data.id])).rows[0].resolution, "credit");
  assert.equal((await call("director", `/${cancel.data.id}/approve`, "POST", {})).status, 200);
  assert.equal((await replacementsOf(cancel.data.id)).length, 0);
  const c = (await pool.query("SELECT status, cancelled_at FROM orders WHERE id = $1", [sub.data.id])).rows[0];
  assert.deepEqual([c.status, Boolean(c.cancelled_at)], ["draft", true]);
});

test("the request card shows the outcome and, after approval, the replacement order", async () => {
  const orderId = await deliveredOrder();
  const [a] = await lines(orderId);
  const made = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 1 }] });
  let card = (await apiRequest(`/api/requests/return/${made.data.id}`, { cookie: cookies.director })).data;
  assert.equal(card.details.resolution, "replacement");
  assert.equal(card.details.replacement_order, null);
  await call("director", `/${made.data.id}/approve`, "POST", {});
  const [repl] = await replacementsOf(made.data.id);
  trackOrder(repl.id);
  card = (await apiRequest(`/api/requests/return/${made.data.id}`, { cookie: cookies.director })).data;
  assert.deepEqual(card.details.replacement_order, { id: repl.id, order_code: repl.order_code });
});
