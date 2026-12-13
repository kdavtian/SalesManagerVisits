// One search rule everywhere (owner, 2026-12-13: "If user types a 5-digit id (10001), search should bring exact ERP id matches only. No
// approximate matches for search by id. Everywhere."; shared/searchQuery.js). A 5-digit search finds only the customer with exactly that
// Excel / ERP ID -- not a 6-digit ID that contains it, a phone or TIN with those digits, a name with the number -- and in the Orders,
// Excel-only orders and Payments searches it means that customer's rows only, not order codes that contain the digits. 4 and 6+ digits
// keep working as before (a phone is still found from 6 digits).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder, trackPayment } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const stamp = Date.now();
const tag = `Eid${stamp.toString(36).replace(/\d/g, "")}`;
// a 5-digit ERP ID of its own (other tests use 70000-89999 and 10000-ish), and 3 digits that make order codes / phones unique
const ID = String(30000 + (stamp % 39000));
const tail = String(stamp % 1000).padStart(3, "0");
let cookie;
let admin;
let exact; // erp ID exactly ID
let longer; // erp ID ID + "2": contains the typed number
let byPhone; // a phone with the digits in it
let byTin; // a TIN that starts with them
let byName; // the number in its name
const orders = {};
const payments = {};

async function order(customer, code, productName = "Oil") {
  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, payment_method)
     VALUES ($1, $2, 'submitted', 1000, $3, 'cash') RETURNING id`,
    [customer.id, admin.id, code]
  );
  trackOrder(rows[0].id);
  await pool.query("INSERT INTO order_items (order_id, product_name, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, 100, 1, 100)", [rows[0].id, productName]);
  return rows[0].id;
}

async function pay(customer, note = null, amount = 5000) {
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, erp_customer_id_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id, note)
     VALUES ($1, $2, $3, $6, now(), $4, 'Fixture Rep', 'pending', $4, $4, $5) RETURNING id`,
    [customer.id, customer.name, customer.erp_customer_id, admin.id, note, amount]
  );
  trackPayment(rows[0].id);
  return rows[0].id;
}

async function excelLine(erpCustomerId, orderId) {
  await pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, sales_rep)
     VALUES ($1, $2, '2031-07-15', 'Castrol', 'EDGE 4L', '4', 1, 1000, 1000, 'SM YVN')`,
    [erpCustomerId, orderId]
  );
}

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  cookie = await loginAs(admin.email);
  // a stale customer left by an interrupted run must not take the ID
  await pool.query("UPDATE customers SET erp_customer_id = NULL WHERE erp_customer_id IN ($1, $2, $3)", [ID, `${ID}2`, `${ID}9`]);
  exact = await createCustomer({ name: `${tag} Exact`, created_by: admin.id, erp_customer_id: ID });
  longer = await createCustomer({ name: `${tag} Longer`, created_by: admin.id, erp_customer_id: `${ID}2` });
  byPhone = await createCustomer({ name: `${tag} Phone`, created_by: admin.id });
  await pool.query("UPDATE customers SET phone = $1 WHERE id = $2", [`+37499${ID}1`, byPhone.id]);
  byTin = await createCustomer({ name: `${tag} Tin`, created_by: admin.id });
  await pool.query("UPDATE customers SET tin = $1 WHERE id = $2", [`${ID}000`, byTin.id]);
  byName = await createCustomer({ name: `${tag} Shop ${ID}`, created_by: admin.id });

  orders.exact = await order(exact, `9${tail}${ID.slice(0, 4)}`);
  orders.longer = await order(longer, `8${tail}${ID.slice(0, 4)}`);
  orders.codeHasId = await order(byName, `${ID}${tail}`); // an 8-digit order code containing the 5 digits
  orders.productHasId = await order(byPhone, `7${tail}${ID.slice(0, 4)}`, `Filter ${ID}`);

  payments.exact = await pay(exact);
  payments.longer = await pay(longer);
  payments.noteHasId = await pay(byName, `cash for ${ID}`);
  payments.amountIsId = await pay(byTin, null, Number(ID)); // the amount is exactly the number typed
  payments.biggerAmount = await pay(byTin, null, Number(`1${ID}`)); // 1 + the digits: a bigger amount that contains them

  await excelLine(ID, `${tag}-X1`);
  await excelLine(`${ID}2`, `${tag}-X2`);
  await excelLine(`${ID}9`, `${tag}-${ID}`); // an ERP order number that contains the digits
});
test.after(async () => {
  await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE $1", [`${tag}-%`]);
  await cleanupAll();
  await stopTestServer();
});

const get = async (path) => {
  const res = await apiRequest(path, { cookie });
  assert.equal(res.status, 200, path);
  return res.data;
};
const customerIds = async (search) => (await get(`/api/customers?search=${encodeURIComponent(search)}`)).map((c) => c.id);
const mine = (ids) => ids.filter((id) => [exact, longer, byPhone, byTin, byName].some((c) => c.id === id));

test("customers: a 5-digit search finds only the exact ERP ID (no longer ID, phone, TIN or name hits), spaces around it ignored", async () => {
  assert.deepEqual(await customerIds(ID), [exact.id]);
  assert.deepEqual(await customerIds(` ${ID} `), [exact.id]);
});

test("customers: a 5-digit ID nobody has finds nothing (the screen then says 'No customer with ID ...')", async () => {
  const unused = ID.endsWith("0") ? `${ID.slice(0, 4)}1` : `${ID.slice(0, 4)}0`;
  const ids = mine(await customerIds(unused));
  assert.deepEqual(ids, []);
});

test("customers: 4 and 6+ digits search as before -- a phone is still found from 6 digits, a TIN and a longer ID by their digits", async () => {
  const four = mine(await customerIds(ID.slice(0, 4)));
  for (const c of [exact, longer, byPhone, byTin, byName]) assert.ok(four.includes(c.id), `4 digits still find ${c.name}`);
  assert.deepEqual(mine(await customerIds(`9${ID}`)), [byPhone.id], "6 digits of a phone find it");
  assert.deepEqual(mine(await customerIds(`099 ${ID}1`)), [byPhone.id], "a whole phone typed with a space finds it");
  assert.deepEqual(mine(await customerIds(`${ID}2`)), [longer.id], "a 6-digit ID is found too");
  assert.deepEqual(mine(await customerIds(`${ID}000`)), [byTin.id], "an 8-digit TIN");
});

test("orders: a 5-digit search is that customer's orders only, not order codes or products containing the digits", async () => {
  const rows = (await get(`/api/orders?q=${ID}`)).rows;
  assert.deepEqual(rows.map((r) => r.id), [orders.exact]);
  assert.equal(rows[0].matched_products, null, "found by the customer, not by a product line");
  // the 8-digit order code still finds its order
  assert.deepEqual((await get(`/api/orders?q=${ID}${tail}`)).rows.map((r) => r.id), [orders.codeHasId]);
  // the region list answers the same search
  const meta = await get(`/api/order-meta/list?q=${ID}`);
  assert.deepEqual(meta.rows.map((r) => r.id), [orders.exact]);
});

test("Excel-only orders: a 5-digit search is that ERP customer's orders, not a 6-digit ID or an order number containing it", async () => {
  const res = await get(`/api/orders/excel-only?from=2031-07-01&to=2031-08-01&q=${ID}`);
  assert.deepEqual(res.rows.map((r) => r.erp_order_id), [`${tag}-X1`]);
});

test("payments: a 5-digit search is that customer's payments or the amount exactly, not a longer ID, a bigger amount or a note", async () => {
  const { rows } = await get(`/api/payments?q=${ID}&status=pending`);
  const ids = rows.map((p) => p.id).filter((id) => Object.values(payments).includes(id));
  assert.deepEqual(ids.sort((a, b) => a - b), [payments.exact, payments.amountIsId].sort((a, b) => a - b));
});

// Review follow-up: only a WHOLE query of exactly 5 digits is an ERP ID. "<5 digits> <name>" in Orders is searched word by word as before,
// and finds the orders of exactly the customers the Customers list finds for the same text.
test("orders: '<5 digits> <name>' is not an ID search -- the same customers as the Customers list, their orders", async () => {
  const q = `${ID} ${tag}`;
  const customers = mine(await customerIds(q));
  assert.ok(customers.length > 1, "the Customers list searches the words, not the ID");
  const withOrders = new Set([exact.id, longer.id, byName.id, byPhone.id]);
  const rows = (await get(`/api/orders?q=${encodeURIComponent(q)}`)).rows;
  const orderCustomers = [...new Set(rows.map((r) => r.customer_id))].sort((a, b) => a - b);
  assert.deepEqual(orderCustomers, customers.filter((id) => withOrders.has(id)).sort((a, b) => a - b));
  assert.ok(orderCustomers.length > 1, "not narrowed to the exact ID");
});
