// What a return does to the money (owner, 2026-12-02, migration 236): "reduce the total" shows the returned amount and the net on the order;
// "send a replacement" makes exactly one new order of the same goods at the return's own price when the return is approved.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { decideReturn } from "../../src/orders/orderReturns.js";
import { createReplacementOrder } from "../../src/orders/returnReplacement.js";

let rep, director, warehouse, admin, accountant, cookies = {}, customer, product, product2;
test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  director = await createUser("sales_director");
  warehouse = await createUser("warehouse_manager");
  admin = await createUser("admin");
  accountant = await createUser("accountant");
  for (const [k, u] of Object.entries({ rep, director, warehouse, admin, accountant })) cookies[k] = await loginAs(u.email);
  customer = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: `RR-${Date.now()}` });
  product = await createProduct({ unit: "4L", unit_price_amd: 10000 });
  product2 = await createProduct({ unit: "1L", unit_price_amd: 2000 });
});
// every order made here (also those deleted on the way): the accountants' group posts they left go with them, or another file's
// group-post job would find them (orderGroupPost.test.js)
const orderIds = [];
const track = (id) => {
  orderIds.push(id);
  trackOrder(id);
};
test.after(async () => {
  await pool.query("DELETE FROM group_posts WHERE ref_id = ANY($1)", [orderIds]);
  await cleanupAll();
  await stopTestServer();
});

const call = (who, path, method = "GET", body) => apiRequest(`/api/returns${path}`, { method, cookie: cookies[who], body });
const getOrder = async (id, who = "rep") => (await apiRequest(`/api/orders/${id}`, { cookie: cookies[who] })).data;
// a delivered order of 10 x 10,000 + 5 x 2,000 = 110,000 (optionally with an order discount spread over the lines)
async function deliveredOrder(discountPct = 0) {
  const res = await apiRequest("/api/orders", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, payment_method: "cash", payment_term_days: 7, items: [{ product_id: product.id, quantity: 10 }, { product_id: product2.id, quantity: 5 }] } });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  track(res.data.id);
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
  track(repl.id);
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
  track(made.id);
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
  track(res.data.replacement_order.id);
  assert.equal((await replacementsOf(res.data.id)).length, 1);

  // a cancellation (order not delivered): unchanged, always "credit", never an order
  const sub = await apiRequest("/api/orders", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, payment_method: "cash", items: [{ product_id: product.id, quantity: 1 }] } });
  track(sub.data.id);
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
  track(repl.id);
  card = (await apiRequest(`/api/requests/return/${made.data.id}`, { cookie: cookies.director })).data;
  assert.deepEqual(card.details.replacement_order, { id: repl.id, order_code: repl.order_code });
});

// ---- independent review 2026-12-02 ----

// the rep's delivered order of `customerId`, made through the API, then moved to delivered (optionally as a KAD OS order of `appUser`)
async function deliveredOrderOf(customerId, items, { total = null, appUser = null } = {}) {
  const res = await apiRequest("/api/orders", { method: "POST", cookie: cookies.rep, body: { customer_id: customerId, payment_method: "cash", items } });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  track(res.data.id);
  await pool.query(
    "UPDATE orders SET status = 'delivered', total_amd = COALESCE($2, total_amd), user_id = COALESCE($3, user_id), placed_via_app = $4 WHERE id = $1",
    [res.data.id, total, appUser?.id ?? null, Boolean(appUser)]
  );
  return res.data.id;
}
// a replacement return of the order's first line (approved by the director); returns { returnId, repl }
async function approvedReplacement(orderId, quantity = 1) {
  const [a] = await lines(orderId);
  const made = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity }] });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const ok = await call("director", `/${made.data.id}/approve`, "POST", {});
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const [repl] = await replacementsOf(made.data.id);
  assert.ok(repl);
  track(repl.id);
  return { returnId: made.data.id, repl, approval: ok.data };
}
const notesOf = (userId, orderId) => pool.query("SELECT title FROM notifications WHERE user_id = $1 AND type = 'order_placed' AND url = $2", [userId, `/#/orders?open=${orderId}`]).then((r) => r.rows);
async function waitFor(fn, ms = 3000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > until) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a KAD OS order's replacement belongs to the customer's sales manager (else the approver), who sees it and is told; the customer's login is not", async () => {
  const appUser = await createUser("sales_manager", { name: "KAD OS - Replacement Shop" });
  const shop = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: `RR-APP-${Date.now()}` });
  const orderId = await deliveredOrderOf(shop.id, [{ product_id: product.id, quantity: 2 }], { appUser });
  const { repl } = await approvedReplacement(orderId);
  assert.equal(repl.user_id, rep.id, "the customer's sales manager owns it, not the KAD OS login");
  assert.equal(repl.placed_via_app, false);
  assert.equal((await apiRequest(`/api/orders/${repl.id}`, { cookie: cookies.rep })).status, 200, "the rep opens it");
  assert.ok((await waitFor(() => notesOf(rep.id, repl.id).then((n) => n.length))) > 0, "the rep is told");
  assert.equal((await notesOf(appUser.id, repl.id)).length, 0, "the customer's login is not");

  // a customer with no sales manager: the person who approved the return
  const orphan = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: `RR-APP2-${Date.now()}` });
  const order2 = await deliveredOrderOf(orphan.id, [{ product_id: product.id, quantity: 1 }], { appUser });
  await pool.query("UPDATE customers SET assigned_manager_id = NULL WHERE id = $1", [orphan.id]);
  const [a] = await lines(order2);
  const made = await call("admin", "/", "POST", { order_id: order2, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 1 }] });
  assert.equal(made.data.status, "approved", JSON.stringify(made.data));
  track(made.data.replacement_order.id);
  const [repl2] = await replacementsOf(made.data.id);
  assert.equal(repl2.user_id, admin.id);
});

test("a rep cannot cancel or delete a replacement order alone: the cancellation waits for a decision; once cancelled the original's sheet reduces the total", async () => {
  const orderId = await deliveredOrderOf(customer.id, [{ product_id: product.id, quantity: 4 }]);
  const { returnId, repl } = await approvedReplacement(orderId, 2);
  assert.deepEqual([repl.user_id, repl.status], [rep.id, "submitted"], "the rep's own, never confirmed: the shortcut would apply to any other order");

  assert.equal((await apiRequest(`/api/orders/${repl.id}`, { method: "DELETE", cookie: cookies.rep })).status, 409, "no delete by the rep");
  const cancel = await call("rep", "/", "POST", { order_id: repl.id, reason: "changed_mind" });
  assert.equal(cancel.status, 201, JSON.stringify(cancel.data));
  assert.equal(cancel.data.status, "requested", "no self-decided cancel");
  assert.equal((await pool.query("SELECT cancelled_at FROM orders WHERE id = $1", [repl.id])).rows[0].cancelled_at, null);
  let o = await getOrder(orderId);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.replacement_cancelled], [0, false], "the replacement is alive: no reduction");

  // the normal approved path cancels it; the original's sheet then counts the credit
  assert.equal((await call("director", `/${cancel.data.id}/approve`, "POST", {})).status, 200);
  assert.ok((await pool.query("SELECT cancelled_at FROM orders WHERE id = $1", [repl.id])).rows[0].cancelled_at);
  o = await getOrder(orderId);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.net_amd, o.returns_summary.replacement_cancelled], [20000, Number(o.total_amd) - 20000, true]);
  assert.deepEqual(o.returns_summary.replacements.map((r) => [r.return_id, r.cancelled]), [[returnId, true]]);
});

test("a deleted replacement order: its return's credit reduces the original's total", async () => {
  const orderId = await deliveredOrderOf(customer.id, [{ product_id: product.id, quantity: 3 }]);
  const { returnId, repl } = await approvedReplacement(orderId, 1);
  assert.equal((await apiRequest(`/api/orders/${repl.id}`, { method: "DELETE", cookie: cookies.admin })).status, 204, "the admin may still delete it");
  assert.equal((await pool.query("SELECT replacement_order_id FROM order_returns WHERE id = $1", [returnId])).rows[0].replacement_order_id, null);
  const o = await getOrder(orderId);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.net_amd, o.returns_summary.replacement_cancelled], [10000, 20000, true]);
});

test("rounding: every replacement line is unit x quantity and the order totals the return's credit, also with a discount that makes the unit price a fraction", async () => {
  const big = await createProduct({ unit: "20L", unit_price_amd: 100000 });
  const orderId = await deliveredOrderOf(customer.id, [{ product_id: big.id, quantity: 3 }], { total: 250000 }); // 83,333.33 a piece
  const { returnId, repl } = await approvedReplacement(orderId, 3);
  const ret = (await pool.query("SELECT credit_amd::float8 AS credit FROM order_returns WHERE id = $1", [returnId])).rows[0];
  const retLines = (await pool.query("SELECT unit_credit_amd::float8 AS unit, quantity::float8 AS q, line_credit_amd::float8 AS line FROM order_return_items WHERE return_id = $1", [returnId])).rows;
  assert.deepEqual(retLines, [{ unit: 83333, q: 3, line: 249999 }], "the return line is unit x quantity too");
  assert.equal(ret.credit, 249999);
  const replLines = (await pool.query("SELECT unit_price_amd::float8 AS unit, quantity::float8 AS q, line_total_amd::float8 AS line FROM order_items WHERE order_id = $1", [repl.id])).rows;
  for (const l of replLines) assert.equal(l.unit * l.q, l.line);
  assert.equal(replLines.reduce((s, l) => s + l.line, 0), Number(repl.total_amd));
  assert.equal(Number(repl.total_amd), ret.credit);

  // a return asked before this rule (line rounded on its own: 250,000): brought onto it when the replacement is made, credit = order total
  const order2 = await deliveredOrderOf(customer.id, [{ product_id: big.id, quantity: 3 }], { total: 250000 });
  const [a] = await lines(order2);
  const made = await call("rep", "/", "POST", { order_id: order2, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 3 }] });
  await pool.query("UPDATE order_return_items SET line_credit_amd = 250000 WHERE return_id = $1", [made.data.id]);
  await pool.query("UPDATE order_returns SET credit_amd = 250000 WHERE id = $1", [made.data.id]);
  assert.equal((await call("director", `/${made.data.id}/approve`, "POST", {})).status, 200);
  const [repl2] = await replacementsOf(made.data.id);
  track(repl2.id);
  const after = (await pool.query("SELECT credit_amd::float8 AS credit FROM order_returns WHERE id = $1", [made.data.id])).rows[0];
  assert.deepEqual([Number(repl2.total_amd), after.credit], [249999, 249999]);
  assert.equal((await pool.query("SELECT line_credit_amd::float8 AS l FROM order_return_items WHERE return_id = $1", [made.data.id])).rows[0].l, 249999);
});

test("a closed customer: the replacement is approved as a credit (no order) and the answer says so", async () => {
  const shut = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: `RR-CL-${Date.now()}` });
  const orderId = await deliveredOrderOf(shut.id, [{ product_id: product.id, quantity: 2 }]);
  const [a] = await lines(orderId);
  const made = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 1 }] });
  await pool.query("UPDATE customers SET closed_at = now() WHERE id = $1", [shut.id]);
  const ok = await call("director", `/${made.data.id}/approve`, "POST", {});
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual([ok.data.status, ok.data.resolution, ok.data.replacement_skipped, ok.data.replacement_order], ["approved", "credit", "customer_closed", undefined]);
  assert.equal((await replacementsOf(made.data.id)).length, 0);
  assert.equal((await pool.query("SELECT resolution FROM order_returns WHERE id = $1", [made.data.id])).rows[0].resolution, "credit");
  const o = await getOrder(orderId);
  assert.deepEqual([o.returns_summary.returned_amd, o.returns_summary.net_amd], [10000, 10000]);

  // a director's own request is decided at once: same fallback, said in the answer
  const own = await call("director", "/", "POST", { order_id: orderId, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 1 }] });
  assert.equal(own.status, 201, JSON.stringify(own.data));
  assert.deepEqual([own.data.status, own.data.resolution, own.data.replacement_skipped], ["approved", "credit", "customer_closed"]);
  assert.equal((await replacementsOf(own.data.id)).length, 0);
});

test("a replacement order's lines and prices are locked: edit and correction refused (409), note and status still change", async () => {
  const orderId = await deliveredOrderOf(customer.id, [{ product_id: product.id, quantity: 2 }]);
  const { repl } = await approvedReplacement(orderId, 1);
  const patch = (body, who = "director") => apiRequest(`/api/orders/${repl.id}`, { method: "PATCH", cookie: cookies[who], body });
  for (const body of [{ items: [{ product_id: product.id, quantity: 5 }] }, { discount_pct: 5 }, { discount_amd: 100 }]) {
    const res = await patch(body);
    assert.equal(res.status, 409, JSON.stringify(body));
    assert.equal(res.data.code, "replacement_locked");
  }
  assert.equal((await patch({ items: [{ product_id: product.id, quantity: 5 }] }, "rep")).status, 409, "its rep neither");
  assert.equal((await patch({ note: "deliver in the morning" })).status, 200);
  const confirmed = await patch({ status: "confirmed" });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const corr = await apiRequest(`/api/orders/${repl.id}/correct`, { method: "POST", cookie: cookies.accountant, body: { reason: "wrong qty", items: [{ product_id: product.id, quantity: 3 }] } });
  assert.equal(corr.status, 409);
  assert.equal(corr.data.code, "replacement_locked");
  const lns = (await pool.query("SELECT quantity::float8 AS q, unit_price_amd::float8 AS u FROM order_items WHERE order_id = $1", [repl.id])).rows;
  assert.deepEqual(lns, [{ q: 1, u: 10000 }], "the lines are as made");
});

test("a delivered replacement order earns no delivery bonus point of its own (owner 2026-12-02)", async () => {
  const { orderStillEarnsDelivery } = await import("../../src/bonus/bonusSourceIngest.js");
  const orderId = await deliveredOrder(10);
  const [a] = await lines(orderId);
  const made = await call("rep", "/", "POST", { order_id: orderId, reason: "damaged", resolution: "replacement", items: [{ order_item_id: a.id, quantity: 1 }] });
  assert.equal((await call("director", `/${made.data.id}/approve`, "POST", {})).status, 200);
  const [repl] = await replacementsOf(made.data.id);
  track(repl.id);
  await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [repl.id]);
  assert.equal(await orderStillEarnsDelivery(repl.id), false, "the replacement earns no point");
  assert.equal(await orderStillEarnsDelivery(orderId), true, "the original keeps its point after a partial return");
  await pool.query("UPDATE orders SET replacement_for_return_id = NULL WHERE id = $1", [repl.id]);
  assert.equal(await orderStillEarnsDelivery(repl.id), true, "the same order without the link would earn one");
});
