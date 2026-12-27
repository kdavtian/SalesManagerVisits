// Money paid to the driver at delivery (improvement plan 1.5, owner's decision 2026-11-29): the delivery itself makes ONE pending payment,
// credited to the customer's rep and held by the driver; a retry cannot double it; the customer's live debt drops at once; the driver hands
// the cash over like a rep; the accountant's "Create payment record" stays for old proofs and credits the driver too; the payments v2 copy
// names the driver as the collector.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, apiFormRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { balanceBeforeVisit } from "../../src/orders/signedActs.js";
import { runBridge } from "../../src/money/payments2/bridge.js";
import { parseCollectedAmount, MAX_DELIVERY_COLLECTION_AMD } from "../../src/orders/deliveryCollection.js";

const ERP = `DLC${process.pid}`;
let users;
let cookies;
let customer;
let product;

test.before(async () => {
  await startTestServer();
  users = {};
  cookies = {};
  for (const role of ["sales_manager", "delivery_manager", "sales_director", "accountant"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
  customer = await createCustomer({ created_by: users.sales_manager.id, assigned_manager_id: users.sales_manager.id, erp_customer_id: ERP });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, debt_amd) VALUES ($1, 100000)", [ERP]);
  product = await createProduct();
});
test.after(async () => {
  try {
    await cleanUp();
  } finally {
    // a clean-up error must not leave the server and the pool open: the file would never end (a CI shard waited 20 minutes)
    await stopTestServer();
  }
});
async function cleanUp() {
  const ids = (await pool.query("SELECT id FROM payments WHERE customer_id = $1", [customer.id])).rows.map((r) => r.id);
  await pool.query("DELETE FROM customer_payments WHERE legacy_payment_id = ANY($1) OR customer_id = $2", [ids, customer.id]);
  const mine = Object.values(users).map((u) => u.id);
  const handoffs = (await pool.query("SELECT id FROM cash_handoffs WHERE from_user_id = ANY($1) OR to_user_id = ANY($1)", [mine])).rows.map((r) => r.id);
  await pool.query("DELETE FROM cash_sheets WHERE handoff_id = ANY($1)", [handoffs]);
  await pool.query("DELETE FROM cash_shortfalls WHERE handoff_id = ANY($1)", [handoffs]);
  await pool.query("UPDATE payments SET pending_handoff_id = NULL WHERE id = ANY($1) OR pending_handoff_id = ANY($2)", [ids, handoffs]);
  await pool.query("DELETE FROM cash_handoff_items WHERE payment_id = ANY($1) OR handoff_id = ANY($2)", [ids, handoffs]);
  await pool.query("DELETE FROM cash_handoffs WHERE id = ANY($1)", [handoffs]);
  await pool.query("UPDATE pod_records SET payment_id = NULL WHERE payment_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM payment_status_history WHERE payment_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM payments WHERE id = ANY($1)", [ids]);
  await pool.query("DELETE FROM customer_files WHERE customer_id = $1", [customer.id]);
  await pool.query("DELETE FROM pod_records WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1)", [customer.id]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [ERP]);
  await cleanupAll();
}

async function packedOrder(total = 1000) {
  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, discount_pct, discount_amd, approval_status, order_code, payment_method)
     VALUES ($1, $2, 'packed_stock_out', $3, 0, 0, 'not_required', $4, 'cash') RETURNING id`,
    [customer.id, users.sales_manager.id, total, `ITEST-DLC-${Date.now()}-${Math.random().toString(36).slice(2)}`]
  );
  trackOrder(rows[0].id);
  await pool.query(
    "INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, $3, NULL, $4, 1, $4)",
    [rows[0].id, product.id, product.name, total]
  );
  return rows[0].id;
}

function deliver(orderId, amount, method = "cash") {
  const form = new FormData();
  form.append("signature", new Blob([Buffer.from("iVBORw0KGgo=", "base64")], { type: "image/png" }), "sig.png");
  if (amount !== undefined) form.append("amount_collected_amd", String(amount));
  form.append("payment_method", method);
  return apiFormRequest(`/api/delivery/orders/${orderId}/confirm`, { cookie: cookies.delivery_manager, form });
}

const paymentsOfOrder = async (orderId) =>
  (
    await pool.query(
      "SELECT p.* FROM payments p JOIN pod_records pod ON pod.payment_id = p.id WHERE pod.order_id = $1 UNION SELECT p.* FROM payments p WHERE p.client_ref IN (SELECT 'pod-' || id FROM pod_records WHERE order_id = $1)",
      [orderId]
    )
  ).rows;

test("parseCollectedAmount: empty = 0, rounds, refuses negative / non-numeric / absurd", () => {
  assert.deepEqual(parseCollectedAmount(""), { amount: 0 });
  assert.deepEqual(parseCollectedAmount(undefined), { amount: 0 });
  assert.deepEqual(parseCollectedAmount("1500.4"), { amount: 1500 });
  assert.ok(parseCollectedAmount("-5").error);
  assert.ok(parseCollectedAmount("abc").error);
  assert.ok(parseCollectedAmount(String(MAX_DELIVERY_COLLECTION_AMD + 1)).error);
  assert.deepEqual(parseCollectedAmount(String(MAX_DELIVERY_COLLECTION_AMD)), { amount: MAX_DELIVERY_COLLECTION_AMD });
});

test("negative or absurd amounts are refused and the order stays packed", async () => {
  const orderId = await packedOrder();
  for (const bad of ["-500", "abc", String(MAX_DELIVERY_COLLECTION_AMD * 10)]) {
    const res = await deliver(orderId, bad);
    assert.equal(res.status, 400, `amount ${bad}`);
  }
  assert.equal((await pool.query("SELECT status FROM orders WHERE id = $1", [orderId])).rows[0].status, "packed_stock_out");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pod_records WHERE order_id = $1", [orderId])).rows[0].n, 0);
});

test("delivery with cash -> one pending payment held by the driver, credited to the rep; retry -> still one; live debt drops", async () => {
  const orderId = await packedOrder(1000);
  const before = await balanceBeforeVisit(pool, customer.id);
  const res = await deliver(orderId, 600);
  assert.equal(res.status, 200);
  assert.equal(res.data.status, "delivered");
  assert.ok(res.data.payment_id);

  const pays = await paymentsOfOrder(orderId);
  assert.equal(pays.length, 1);
  const p = pays[0];
  assert.equal(p.status, "pending");
  assert.equal(Number(p.amount_amd), 600);
  assert.equal(p.current_holder_id, users.delivery_manager.id, "the driver holds the notes");
  assert.equal(p.created_by, users.delivery_manager.id, "the driver collected it");
  assert.equal(p.sales_manager_id, users.sales_manager.id, "the customer's rep is credited");
  assert.equal(p.client_ref, `pod-${(await pool.query("SELECT id FROM pod_records WHERE order_id = $1", [orderId])).rows[0].id}`);
  assert.equal((await pool.query("SELECT payment_id FROM pod_records WHERE order_id = $1", [orderId])).rows[0].payment_id, p.id);

  // a retry (lost response, double tap) cannot deliver twice nor make a second payment
  const retry = await deliver(orderId, 600);
  assert.equal(retry.status, 409);
  assert.equal((await paymentsOfOrder(orderId)).length, 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM payments WHERE customer_id = $1 AND amount_amd = 600", [customer.id])).rows[0].n, 1);

  // live debt: the money paid at the door counts at once (it used to wait for the accountant's button)
  const now = await balanceBeforeVisit(pool, customer.id);
  const withoutIt = await balanceBeforeVisit(pool, customer.id, { excludePaymentIds: [p.id] });
  assert.ok(before != null && now != null);
  assert.equal(withoutIt - now, 600);

  // the driver's Home shows the cash in hand
  const home = await apiRequest("/api/delivery/home", { cookie: cookies.delivery_manager });
  assert.equal(home.status, 200);
  assert.equal(home.data.cash.amd, 600);
  assert.equal(home.data.cash.n, 1);
  assert.equal(home.data.cash.can_hand_over, true);

  // the accountant may not approve it before it is handed over (it is the driver's cash, not her own entry)
  const approve = await apiRequest(`/api/payments/${p.id}/approve`, { method: "POST", cookie: cookies.accountant, body: {} });
  assert.notEqual(approve.status, 200);
});

test("a delivery without money makes no payment", async () => {
  const orderId = await packedOrder(800);
  const res = await deliver(orderId, 0);
  assert.equal(res.status, 200);
  assert.equal(res.data.payment_id, null);
  assert.equal((await paymentsOfOrder(orderId)).length, 0);
});

test("'Other' (card / transfer) at delivery makes no driver-held cash: the accountant records it, and then it is hers", async () => {
  const orderId = await packedOrder(1200);
  const res = await deliver(orderId, 1200, "other");
  assert.equal(res.status, 200);
  assert.equal(res.data.payment_id, null);
  assert.equal((await paymentsOfOrder(orderId)).length, 0);
  const podId = (await pool.query("SELECT id FROM pod_records WHERE order_id = $1", [orderId])).rows[0].id;
  const made = await apiRequest(`/api/delivery/pod-records/${podId}/create-payment`, { method: "POST", cookie: cookies.accountant });
  assert.equal(made.status, 201);
  const p = (await pool.query("SELECT current_holder_id, sales_manager_id FROM payments WHERE id = $1", [made.data.payment_id])).rows[0];
  assert.equal(p.current_holder_id, users.accountant.id);
  assert.equal(p.sales_manager_id, users.sales_manager.id);
});

test("driver hand-over -> custody moves to the sales director (no cash sheet); the director passes it on to the accountant", async () => {
  const avail = await apiRequest("/api/cash-handoffs/available", { cookie: cookies.delivery_manager });
  assert.equal(avail.status, 200);
  assert.deepEqual(avail.data.recipient_roles, ["sales_director", "ceo", "accountant"]);
  assert.ok(avail.data.payments.length >= 1);
  const ids = avail.data.payments.map((p) => p.id);

  // only a director / accountant can receive it
  const wrong = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.delivery_manager, body: { to_user_id: users.sales_manager.id, all: true } });
  assert.equal(wrong.status, 400);

  const sent = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.delivery_manager, body: { to_user_id: users.sales_director.id, payment_ids: ids } });
  assert.equal(sent.status, 201);
  const home = await apiRequest("/api/delivery/home", { cookie: cookies.delivery_manager });
  assert.equal(home.data.cash.amd, 0);
  assert.equal(home.data.cash.waiting.length, 1);
  assert.equal(home.data.cash.shortfall_amd, 0);

  const confirmed = await apiRequest(`/api/cash-handoffs/${sent.data.id}/confirm`, { method: "POST", cookie: cookies.sales_director, body: {} });
  assert.equal(confirmed.status, 200);
  const held = await pool.query("SELECT DISTINCT current_holder_id, status FROM payments WHERE id = ANY($1)", [ids]);
  assert.deepEqual(held.rows, [{ current_holder_id: users.sales_director.id, status: "pending" }]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_sheets WHERE handoff_id = $1", [sent.data.id])).rows[0].n, 0, "no cash sheet: its Sales part would list the driver's whole route");

  // the director lists the driver among the people whose cash he can declare only while the driver holds some
  const senders = await apiRequest("/api/cash-handoffs/senders", { cookie: cookies.sales_director });
  assert.equal(senders.data.some((s) => s.id === users.delivery_manager.id), false);

  const onward = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.sales_director, body: { to_user_id: users.accountant.id, payment_ids: ids } });
  assert.equal(onward.status, 201);
  const done = await apiRequest(`/api/cash-handoffs/${onward.data.id}/confirm`, { method: "POST", cookie: cookies.accountant, body: {} });
  assert.equal(done.status, 200);
  const end = await pool.query("SELECT DISTINCT current_holder_id, status FROM payments WHERE id = ANY($1)", [ids]);
  assert.deepEqual(end.rows, [{ current_holder_id: users.accountant.id, status: "approved" }]);
});

test("a director declares a driver's hand-over on his behalf; the driver is offered in /senders while he holds cash", async () => {
  const orderId = await packedOrder(500);
  assert.equal((await deliver(orderId, 500)).status, 200);
  const senders = await apiRequest("/api/cash-handoffs/senders", { cookie: cookies.sales_director });
  const me = senders.data.find((s) => s.id === users.delivery_manager.id);
  assert.ok(me);
  assert.equal(me.available_amd, 500);
  const res = await apiRequest("/api/cash-handoffs", {
    method: "POST",
    cookie: cookies.sales_director,
    body: { to_user_id: users.sales_director.id, all: true, on_behalf_of_user_id: users.delivery_manager.id },
  });
  assert.equal(res.status, 201);
});

test("old proof without a payment: the accountant's button still works, credits the rep, the driver holds it; a second tap is refused", async () => {
  const orderId = await packedOrder(900);
  await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [orderId]);
  const { rows } = await pool.query(
    `INSERT INTO pod_records (order_id, driver_id, driver_name_snapshot, signature_path, order_amount_amd, amount_collected_amd, payment_method)
     VALUES ($1, $2, 'D', 'signatures/x.png', 900, 400, 'cash') RETURNING id`,
    [orderId, users.delivery_manager.id]
  );
  const podId = rows[0].id;
  const denied = await apiRequest(`/api/delivery/pod-records/${podId}/create-payment`, { method: "POST", cookie: cookies.delivery_manager });
  assert.equal(denied.status, 403);
  const res = await apiRequest(`/api/delivery/pod-records/${podId}/create-payment`, { method: "POST", cookie: cookies.accountant });
  assert.equal(res.status, 201);
  const p = (await pool.query("SELECT * FROM payments WHERE id = $1", [res.data.payment_id])).rows[0];
  assert.equal(p.current_holder_id, users.delivery_manager.id);
  assert.equal(p.sales_manager_id, users.sales_manager.id);
  assert.equal(p.status, "pending");
  const again = await apiRequest(`/api/delivery/pod-records/${podId}/create-payment`, { method: "POST", cookie: cookies.accountant });
  assert.equal(again.status, 409);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM payments WHERE client_ref = $1", [`pod-${podId}`])).rows[0].n, 1);
});

test("payments v2 bridge copies a delivery payment: collected by the driver, held by him, credited to the rep", async () => {
  const orderId = await packedOrder(700);
  const res = await deliver(orderId, 300);
  assert.equal(res.status, 200);
  const cutover = (await pool.query("SELECT to_char(payments_cutover, 'YYYY-MM-DD') AS d FROM app_settings WHERE id = 1")).rows[0]?.d ?? "2026-11-01";
  const today = (await pool.query("SELECT to_char((now() AT TIME ZONE 'Asia/Yerevan')::date, 'YYYY-MM-DD') AS d")).rows[0].d;
  await runBridge(pool);
  const copy = (await pool.query("SELECT * FROM customer_payments WHERE legacy_payment_id = $1", [res.data.payment_id])).rows[0];
  if (today < cutover) {
    assert.equal(copy, undefined);
    return;
  }
  assert.ok(copy, "the bridge copies it like any other payment");
  assert.equal(copy.collected_by, users.delivery_manager.id);
  assert.equal(copy.holder_id, users.delivery_manager.id);
  assert.equal(copy.sales_manager_id, users.sales_manager.id);
  assert.equal(copy.cash_state, "collected");
});
