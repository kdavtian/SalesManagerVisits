// Plan item D1c (d), docs/data-simplification-plan.md: a sales rep may not act on another rep's customer by sending that customer's id. Every
// route that takes one is checked with the owner switch (app_settings.channel_owner_live) off (his = the assigned rep) and on (his = the
// channel he holds): refused writes answer 403 customer_not_assigned (a queued save then stays on the phone, offlineQueue.js), refused
// reads 404. Also: what must keep working (own customers, offices, orders placed before the customer moved, resends of what was saved) and
// every other role. It switches a company-wide setting: an isolated file (test/isolated-tests.txt). Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import {
  startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, apiFormRequest, loginAs, giveChannel, trackCheckin,
  trackCustomer, trackOrder, trackPayment,
} from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { setOwnerLiveForTests } from "../../src/customers/owner.js";
import { forgetPartnerCache } from "../../src/orders/appOrders.js";

const stamp = `${Date.now()}${process.pid}`.slice(-8);
const CA = `ITRCH A${stamp}`; // rep A's channel
const CB = `ITRCH B${stamp}`; // rep B's
const MANAGEMENT = ["admin", "ceo", "operations_director", "sales_director", "accountant"];
const STORES = ["warehouse_manager", "delivery_manager"];
const users = {};
const cookies = {};
let product;
let mine; // rep A's customer
let theirs; // rep B's
let office; // every rep checks in there
let nobodys; // no rep, no channel
let ref = 0;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const nextRef = () => `itrch-${stamp}-${(ref += 1)}`;
const call = (who, path, method = "GET", body) => apiRequest(path, { method, cookie: cookies[who], body });
const count = async (table, customerId) => (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE customer_id = $1`, [customerId])).rows[0].n;

async function shop(owner, channel, extra = {}) {
  return createCustomer({ created_by: users.admin.id, assigned_manager_id: owner?.id, sales_channel: channel, ...extra });
}
const orderBody = (customerId, extra = {}) => ({ customer_id: customerId, items: [{ product_id: product.id, quantity: 1 }], payment_method: "cash", ...extra });
async function order(who, customerId, extra) {
  const r = await call(who, "/api/orders", "POST", orderBody(customerId, extra));
  if (r.status === 201) trackOrder(r.data.id);
  return r;
}
async function pay(who, customerId, extra = {}) {
  const r = await call(who, "/api/payments", "POST", { customer_id: customerId, amount_amd: 1000 + (ref += 1), confirm_duplicate: true, ...extra });
  if (r.status === 201) trackPayment(r.data.id);
  return r;
}
// what the phone's queue sends (offlineQueue.js paymentForm): multipart, "amount", with a slip photo
async function payQueued(who, customerId, amount, clientRef) {
  const form = new FormData();
  form.set("customer_id", String(customerId));
  form.set("amount", String(amount));
  form.set("client_ref", clientRef);
  form.set("confirm_duplicate", "true");
  form.append("payment_slip_photos", new Blob([PNG], { type: "image/png" }), "slip.png");
  const r = await apiFormRequest("/api/payments", { form, cookie: cookies[who] });
  if (r.status === 201) trackPayment(r.data.id);
  return r;
}
async function addFile(who, customerId, orderIds) {
  const form = new FormData();
  form.set("kind", "other");
  if (orderIds) form.set("order_ids", JSON.stringify(orderIds));
  form.append("file", new Blob([PNG], { type: "image/png" }), "paper.png");
  return apiFormRequest(`/api/files/customer/${customerId}`, { form, cookie: cookies[who] });
}
const wish = (who, customerId) => call(who, "/api/wishes", "POST", { customer_id: customerId, custom_name: "ITRCH wished oil" });
const edit = (who, customerId, changes) => call(who, "/api/edit-requests", "POST", { customer_id: customerId, changes });
/** The customer goes from rep A to rep B: by assignment while the switch is off, by channel while it is on (only that field moves). */
const move = (live, customerId) =>
  live
    ? pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [customerId, CB])
    : pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customerId, users.repB.id]);
async function signDocument(customerId) {
  const { rows } = await pool.query(
    "INSERT INTO partner_documents (customer_id, kind, number, title, content, fingerprint) VALUES ($1, 'agreement', $2, 'ITRCH agreement', '{\"summary\": [], \"lines\": [], \"totals\": []}', 'x') RETURNING id",
    [customerId, `ITRCH-${stamp}-${customerId}`]
  );
  return rows[0].id;
}

test.before(async () => {
  await startTestServer();
  for (const role of [...MANAGEMENT, ...STORES]) users[role] = await createUser(role, { name: `ITRCH ${role}` });
  users.repA = await createUser("sales_manager", { name: "ITRCH rep A" });
  users.repB = await createUser("sales_manager", { name: "ITRCH rep B" });
  users.kados = await createUser("sales_manager", { name: "ITRCH KAD OS" });
  for (const [k, u] of Object.entries(users)) cookies[k] = await loginAs(u.email);
  await giveChannel(users.repA.id, CA);
  await giveChannel(users.repB.id, CB);
  product = await createProduct({ name: `ITRCH oil ${stamp}` });
  await pool.query("UPDATE products SET stock_qty = 1000 WHERE id = $1", [product.id]); // a KAD OS order needs known stock
  mine = await shop(users.repA, CA);
  theirs = await shop(users.repB, CB);
  office = await shop(users.admin, CB);
  await pool.query("UPDATE customers SET checkin_for_all = true WHERE id = $1", [office.id]);
  nobodys = await shop(users.admin, CA);
  await pool.query("UPDATE customers SET assigned_manager_id = NULL, sales_channel = NULL WHERE id = $1", [nobodys.id]);
});
test.after(async () => {
  await setOwnerLiveForTests(false);
  await cleanupAll();
  await stopTestServer();
});

for (const live of [false, true]) {
  const state = `owner by channel ${live ? "ON" : "OFF"}`;
  const suite = (name, fn) =>
    test(`${state}: ${name}`, async () => {
      await setOwnerLiveForTests(live);
      await fn();
    });

  suite("a rep's writes for another rep's customer, and for nobody's, are refused and save nothing", async () => {
    for (const [label, c] of [["rep B's", theirs], ["nobody's", nobodys]]) {
      const tables = ["orders", "payments", "product_wishes", "customer_edit_requests", "customer_files", "checkin_far_attempts"];
      const before = await Promise.all(tables.map((t) => count(t, c.id)));
      const writes = {
        order: await order("repA", c.id),
        payment: await pay("repA", c.id),
        "queued payment": await payQueued("repA", c.id, 7000, nextRef()),
        wish: await wish("repA", c.id),
        "edit request": await edit("repA", c.id, { notes: "ITRCH note" }),
        "pin correction": await edit("repA", c.id, { lat: 40.2, lng: 44.5 }),
        document: await addFile("repA", c.id),
        "far attempt": await call("repA", "/api/checkins/far-attempt", "POST", { customer_id: c.id, lat: 40.9, lng: 44.9 }),
      };
      // compared as one list, so a failure names every route that lets it through
      const answers = Object.fromEntries(Object.entries(writes).map(([what, r]) => [what, [r.status, r.data?.code]]));
      assert.deepEqual(answers, Object.fromEntries(Object.keys(writes).map((what) => [what, [403, "customer_not_assigned"]])), label);
      assert.deepEqual(await Promise.all(tables.map((t) => count(t, c.id))), before, `nothing saved, ${label}`);
      const { rows: [pin] } = await pool.query("SELECT lat::float8 AS lat FROM customers WHERE id = $1", [c.id]);
      assert.equal(pin.lat, 40.18, "the pin did not move");
    }
  });

  suite("a rep's reads about another rep's customer answer 404; his own still open", async () => {
    const docs = { theirs: await signDocument(theirs.id), mine: await signDocument(mine.id) };
    try {
      const reads = (c, doc) => [
        ["GET", `/api/wishes?customer_id=${c.id}`],
        ["GET", `/api/edit-requests?customer_id=${c.id}`],
        ["POST", "/api/orders/price-check", { customer_id: c.id, items: [{ product_id: product.id, quantity: 1 }] }],
        ["GET", `/api/sign-documents/customer/${c.id}`],
        ["GET", `/api/sign-documents/${doc}`],
      ];
      const others = [...reads(theirs, docs.theirs), ["GET", `/api/sign-documents/${docs.theirs}/pdf`]];
      const statuses = async (who) => Object.fromEntries(await Promise.all(others.map(async ([method, path, body]) => [path, (await call(who, path, method, body)).status])));
      const all = (status) => Object.fromEntries(others.map(([, path]) => [path, status]));
      assert.deepEqual(await statuses("repA"), all(404), "rep A");
      const odd = `${String(theirs.id).padStart(2, "0").replace(/^(.)/, "$1_")}`; // "1_2": Postgres reads it as 12, JavaScript does not
      assert.equal((await call("repA", `/api/edit-requests?customer_id=${odd}`)).status, 404, "an id only Postgres can read");
      assert.deepEqual(await statuses("repB"), all(200), "rep B, whose customer it is");
      assert.deepEqual(await statuses("sales_director"), all(200), "director");
      for (const [method, path, body] of reads(mine, docs.mine)) assert.equal((await call("repA", path, method, body)).status, 200, `own ${path}`);
    } finally {
      await pool.query("DELETE FROM partner_documents WHERE id = ANY($1)", [Object.values(docs)]);
    }
  });

  suite("a rep's own customer and the offices take everything as before", async () => {
    for (const [label, c] of [["own", mine], ["office", office]]) {
      assert.equal((await order("repA", c.id)).status, 201, `order, ${label}`);
      assert.equal((await pay("repA", c.id)).status, 201, `payment, ${label}`);
      assert.equal((await wish("repA", c.id)).status, 201, `wish, ${label}`);
      assert.equal((await edit("repA", c.id, { notes: `ITRCH ${label} ${live}` })).status, 201, `edit request, ${label}`);
      assert.equal((await addFile("repA", c.id)).status, 201, `document, ${label}`);
    }
    const pin = await edit("repA", mine.id, { lat: live ? 40.19 : 40.185, lng: 44.51 });
    assert.equal(pin.data.status, "approved", "his own pin is corrected at once");
    const officePin = await edit("repA", office.id, { lat: 40.2, lng: 44.51 });
    assert.equal(officePin.data.status, "pending", "the office pin still waits for review");
  });

  suite("a customer the rep has just created takes an order and a payment at once", async () => {
    const made = await call("repA", "/api/customers", "POST", { name: `ITRCH new ${stamp} ${live}`, lat: live ? 40.3 : 40.4, lng: 44.6, sales_channel: CA, confirm_duplicate: true });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    trackCustomer(made.data.id);
    const placed = await order("repA", made.data.id);
    assert.equal(placed.status, 201);
    assert.equal(placed.data.status, "draft", "no Excel code yet");
    assert.equal((await pay("repA", made.data.id)).status, 201);
  });

  suite("a resend of what was saved returns it after the customer moved; a first send after the move is refused", async () => {
    const c = await shop(users.repA, CA);
    const [orderRef, jsonRef, formRef] = [nextRef(), nextRef(), nextRef()];
    const placed = await order("repA", c.id, { client_ref: orderRef });
    const paid = await pay("repA", c.id, { amount_amd: 41000, client_ref: jsonRef });
    const paidQueued = await payQueued("repA", c.id, 42000, formRef);
    assert.deepEqual([placed.status, paid.status, paidQueued.status], [201, 201, 201]);
    await move(live, c.id);
    const again = [await order("repA", c.id, { client_ref: orderRef }), await pay("repA", c.id, { amount_amd: 41000, client_ref: jsonRef }), await payQueued("repA", c.id, 42000, formRef)];
    assert.deepEqual(again.map((r) => [r.status, r.data.id]), [[201, placed.data.id], [201, paid.data.id], [201, paidQueued.data.id]]);
    // never saved, and he was not its rep in the last days (off: the hand-over was long ago; on: the channel is the other rep's today; what
    // he collected while it was his is in lateMoney.test.js): refused with 403 (not 404 / 2xx), so the phone keeps it and says why
    await pool.query("UPDATE customer_manager_changes SET changed_at = now() - interval '30 days' WHERE customer_id = $1", [c.id]);
    for (const r of [await order("repA", c.id, { client_ref: nextRef() }), await payQueued("repA", c.id, 43000, nextRef())]) {
      assert.equal(r.status, 403);
      assert.equal(r.data.code, "customer_not_assigned");
    }
    assert.deepEqual([await count("orders", c.id), await count("payments", c.id)], [1, 2]);
    // the money is not lost to the books: the office records it in the rep's name
    const byOffice = await pay("accountant", c.id, { amount_amd: 43000, sales_manager_id: users.repA.id });
    assert.equal(byOffice.status, 201);
    assert.equal(byOffice.data.sales_manager_id, users.repA.id);
    // and the new rep works with the customer at once
    assert.equal((await order("repB", c.id)).status, 201);
  });

  suite("an order placed before the customer moved stays the rep's: edit, submit, its papers", async () => {
    const c = await shop(users.repA, CA, { erp_customer_id: `ITRCH-${stamp}-${live}` });
    const submitted = await order("repA", c.id);
    assert.equal(submitted.data.status, "submitted");
    const draftShop = await shop(users.repA, CA);
    const draft = await order("repA", draftShop.id);
    assert.equal(draft.data.status, "draft");
    await move(live, c.id);
    await move(live, draftShop.id);
    await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [draftShop.id, `ITRCH-${stamp}-d${live}`]);
    assert.equal((await call("repA", `/api/orders/${submitted.data.id}`, "PATCH", { items: [{ product_id: product.id, quantity: 3 }] })).status, 200);
    const sent = await call("repA", `/api/orders/${draft.data.id}/submit`, "POST", {});
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    assert.equal((await addFile("repA", c.id, [submitted.data.id])).status, 201, "a paper of his own order");
    assert.equal((await addFile("repA", c.id)).status, 403, "a paper of no order");
    const others = await order("repB", c.id);
    assert.equal((await addFile("repA", c.id, [submitted.data.id, others.data.id])).status, 403, "with another person's order among them");
  });

  suite("an id only Postgres can read (1_2 = 12) opens and changes nothing of another rep's customer", async () => {
    const id = `${String(theirs.id).padStart(2, "0").replace(/^(.)/, "$1_")}`;
    assert.equal((await pool.query("SELECT $1::int AS id", [id])).rows[0].id, theirs.id, "Postgres does read it");
    const ofCustomer = [
      "", "/documents", "/erp-orders", "/app-orders-paid", "/payments-received", "/erp-orders/1", "/product-prices", "/reorder-profile", "/recent-orders",
      "/ordered-product-ids", "/ordered-products", "/planned-visits", "/visit-schedule", "/map-facts", "/checkin-spots", "/order-defaults", "/credit-status",
      "/debt-statement", "/credit-history", "/photos", "/checkins", "/sign-statement", "/potential-history",
    ].map((path) => ["GET", `/api/customers/${id}${path}`]);
    const before = JSON.stringify((await pool.query("SELECT * FROM customers WHERE id = $1", [theirs.id])).rows[0]);
    const asked = [
      ...ofCustomer,
      ["PATCH", `/api/customers/${id}`, { notes: "ITRCH odd", phone: "+37491000009" }],
      ["PUT", `/api/customers/${id}/potential`, { level: "hot" }],
      ["POST", `/api/customers/${id}/erp-code`, { erp_customer_id: "10999" }],
      ["GET", `/api/customer-social/${id}`],
      ["PATCH", `/api/customer-social/${id}`, { instagram: "itrch_odd" }],
      ["GET", `/api/volume-potential/customers/${id}`],
      ["PUT", `/api/volume-potential/customers/${id}`, {}],
      ["GET", `/api/shelf/${id}`],
      ["GET", `/api/sales-points/${id}`],
      ["GET", `/api/files/customer/${id}`],
      ["GET", `/api/sign-documents/customer/${id}`],
      ["GET", `/api/wishes?customer_id=${id}`],
      ["GET", `/api/edit-requests?customer_id=${id}`],
      ["GET", `/api/checkins/deliverable-orders?customer_id=${id}`],
      ["GET", `/api/checkins/open?customer_id=${id}`],
      ["POST", "/api/wishes", { customer_id: id, custom_name: "ITRCH odd" }],
      ["POST", "/api/edit-requests", { customer_id: id, changes: { notes: "ITRCH odd" } }],
      ["POST", "/api/orders", orderBody(id)],
      ["POST", "/api/orders/price-check", { customer_id: id, items: [{ product_id: product.id, quantity: 1 }] }],
      ["POST", "/api/payments", { customer_id: id, amount_amd: 5000 }],
      ["POST", "/api/checkins/far-attempt", { customer_id: id, lat: 40.9, lng: 44.9 }],
    ];
    const open = [];
    for (const [method, path, body] of asked) {
      const r = await call("repA", path, method, body);
      if (r.status < 400 || r.status >= 500) open.push(`${method} ${path} -> ${r.status}`);
    }
    assert.deepEqual(open, [], "refused, and not by a database error");
    assert.equal(JSON.stringify((await pool.query("SELECT * FROM customers WHERE id = $1", [theirs.id])).rows[0]), before, "the customer is as it was");
    // a write the maker of a card may make on his own customers (its sales direction), on one that went to the other rep
    const gone = await createCustomer({ created_by: users.repA.id, sales_channel: CA });
    await move(live, gone.id);
    const was = (await pool.query("SELECT sales_channel FROM customers WHERE id = $1", [gone.id])).rows[0].sales_channel;
    for (const sales_channel of [CA, CB]) {
      assert.equal((await call("repA", `/api/customers/${String(gone.id).padStart(2, "0").replace(/^(.)/, "$1_")}`, "PATCH", { sales_channel })).status, 404);
    }
    assert.equal((await pool.query("SELECT sales_channel FROM customers WHERE id = $1", [gone.id])).rows[0].sales_channel, was);
    // his order / payment / visit by such an id: another person's stays closed as well (the row itself is checked there)
    const others = await order("repB", theirs.id);
    const paid = await pay("repB", theirs.id);
    const odd = (n) => String(n).padStart(2, "0").replace(/^(.)/, "$1_");
    for (const [method, path, body] of [
      ["GET", `/api/orders/${odd(others.data.id)}`], ["GET", `/api/orders/${odd(others.data.id)}/documents`], ["PATCH", `/api/orders/${odd(others.data.id)}`, { note: "odd" }],
      ["POST", `/api/orders/${odd(others.data.id)}/submit`, {}], ["DELETE", `/api/orders/${odd(others.data.id)}`], ["GET", `/api/payments/${odd(paid.data.id)}`],
      ["POST", `/api/payments/${odd(paid.data.id)}/amount`, { amount_amd: 1, reason: "odd" }],
    ]) {
      const r = await call("repA", path, method, body);
      assert.ok([400, 403, 404].includes(r.status), `${method} ${path} -> ${r.status}`);
    }
  });

  suite("submitting his own older order may not give the customer its Excel code once it is another rep's", async () => {
    // the rep made the card himself: that is what lets him give a code at all
    const c = await createCustomer({ created_by: users.repA.id, sales_channel: CA });
    const draft = await order("repA", c.id);
    assert.equal(draft.data.status, "draft");
    await move(live, c.id);
    const code = live ? "10881" : "10882";
    const r = await call("repA", `/api/orders/${draft.data.id}/submit`, "POST", { erp_customer_id: code });
    assert.equal(r.status, 403, JSON.stringify(r.data));
    assert.equal(r.data.code, "customer_not_assigned");
    assert.equal((await pool.query("SELECT erp_customer_id FROM customers WHERE id = $1", [c.id])).rows[0].erp_customer_id, null);
    // nor its social pages, which the maker of a card could still edit
    assert.equal((await call("repA", `/api/customer-social/${c.id}`, "PATCH", { instagram: "itrch_mine" })).status, 404);
    // the office gives the code; then his order goes
    await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [c.id, code]);
    assert.equal((await call("repA", `/api/orders/${draft.data.id}/submit`, "POST", {})).status, 200);
  });

  suite("every other role is unchanged on any customer", async () => {
    for (const role of [...MANAGEMENT, ...STORES]) {
      assert.equal((await order(role, theirs.id)).status, 201, `${role} order`);
      assert.equal((await wish(role, theirs.id)).status, 201, `${role} wish`);
      assert.equal((await call(role, `/api/wishes?customer_id=${nobodys.id}`)).status, 200, `${role} wishes`);
      const e = await edit(role, theirs.id, { notes: `ITRCH ${role} ${live}` });
      assert.equal(e.status, 201, `${role} edit request`);
      assert.equal((await call(role, `/api/edit-requests?customer_id=${theirs.id}`)).status, 200, `${role} edit requests`);
      const p = await pay(role, nobodys.id, { sales_manager_id: MANAGEMENT.includes(role) ? users.repA.id : undefined });
      assert.equal(p.status, MANAGEMENT.includes(role) ? 201 : 403, `${role} payment`);
      if (STORES.includes(role)) assert.equal(p.data.error, "Not allowed to submit payments", "the old reason, not the reach check");
    }
    // the driver still adds a paper at any stop
    assert.equal((await addFile("delivery_manager", theirs.id)).status, 201);
  });

  suite("a KAD OS account orders for its own customer, whatever its role or the id it sends", async () => {
    const linked = await shop(users.repB, CB);
    await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2)", [users.kados.id, linked.id]);
    forgetPartnerCache();
    try {
      for (const path of ["/api/orders", "/api/partner/orders"]) {
        const r = await call("kados", path, "POST", orderBody(mine.id));
        assert.equal(r.status, 201, `${path}: ${JSON.stringify(r.data)}`);
        trackOrder(r.data.id);
        assert.equal(r.data.customer_id, linked.id);
      }
      assert.equal((await call("kados", "/api/partner/wishes", "POST", { custom_name: "ITRCH KAD OS wish" })).status, 201);
    } finally {
      await pool.query("DELETE FROM partner_links WHERE user_id = $1", [users.kados.id]);
      forgetPartnerCache();
    }
  });

  suite("a check-in follows the same rule with the same answer", async () => {
    const send = async (id) => {
      const form = new FormData();
      form.set("customer_id", String(id));
      form.set("lat", "40.18");
      form.set("lng", "44.51");
      form.set("outcomes", JSON.stringify(["payment_collected"]));
      form.set("amount_collected_amd", "5000");
      const r = await apiFormRequest("/api/checkins", { form, cookie: cookies.repA });
      if (r.status === 201) {
        trackCheckin(r.data.id);
        const { rows } = await pool.query("SELECT id FROM payments WHERE client_ref = $1", [`checkin-${r.data.id}`]);
        rows.forEach((p) => trackPayment(p.id));
      }
      return r;
    };
    const refused = await send(theirs.id);
    assert.equal(refused.status, 403, JSON.stringify(refused.data));
    assert.equal(refused.data.code, "customer_not_assigned");
    assert.equal((await send(office.id)).status, 201);
  });
}

test("a payment with the customer sent twice, as an object or as no plain number answers 400, not a database error", async () => {
  await setOwnerLiveForTests(false);
  for (const who of ["repA", "accountant"]) {
    for (const customer_id of [[mine.id, mine.id], { id: mine.id }, `${mine.id}x`, "0x1", 1.5, true, "99999999999"]) {
      assert.equal((await pay(who, customer_id)).status, 400, `${who} ${JSON.stringify(customer_id)}`);
    }
  }
  const form = new FormData();
  form.append("customer_id", String(mine.id));
  form.append("customer_id", String(theirs.id));
  form.set("amount", "5000");
  assert.equal((await apiFormRequest("/api/payments", { form, cookie: cookies.repA })).status, 400);
});

test("a check-in with a customer id that is no plain number answers 400", async () => {
  for (const id of ["1.5", `${mine.id}.0`, "0x1", "1_2", "-1", ""]) {
    const form = new FormData();
    form.set("customer_id", id);
    form.set("lat", "40.18");
    form.set("lng", "44.51");
    form.set("outcomes", JSON.stringify(["follow_up_required"]));
    assert.equal((await apiFormRequest("/api/checkins", { form, cookie: cookies.admin })).status, 400, id);
  }
});

test("a customer that does not exist answers as before", async () => {
  await setOwnerLiveForTests(false);
  const none = 2147480000;
  assert.equal((await order("repA", none)).status, 404);
  assert.equal((await pay("repA", none)).status, 400);
  assert.equal((await wish("repA", none)).status, 404);
  assert.equal((await edit("repA", none, { notes: "x" })).status, 404);
});
