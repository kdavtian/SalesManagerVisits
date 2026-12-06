// Owner, 2026-11-05: the sales director reviews customer card edit requests, tier changes included (it was admin only).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, loginAs, apiRequest } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

let rep;
let director;
let accountant;
let cookies;
let customer;

test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  director = await createUser("sales_director");
  accountant = await createUser("accountant");
  cookies = { rep: await loginAs(rep.email), director: await loginAs(director.email), accountant: await loginAs(accountant.email) };
  customer = await createCustomer({ created_by: director.id, assigned_manager_id: rep.id, erp_customer_id: `ITEST-CER-${Date.now()}` });
});
test.after(async () => {
  await pool.query("DELETE FROM customer_edit_requests WHERE customer_id = $1", [customer.id]);
  await cleanupAll();
  await stopTestServer();
});

test("a rep proposes a tier change; the sales director sees the queue and approves it; a rep or the accountant cannot review", async () => {
  const proposed = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, changes: { customer_tier: "silver" } } });
  assert.equal(proposed.status, 201, JSON.stringify(proposed.data));
  const id = proposed.data.id;

  // the queue is for reviewers only
  assert.equal((await apiRequest("/api/edit-requests?status=pending", { cookie: cookies.rep })).status, 403);
  assert.equal((await apiRequest("/api/edit-requests?status=pending", { cookie: cookies.accountant })).status, 403);
  const queue = await apiRequest("/api/edit-requests?status=pending", { cookie: cookies.director });
  assert.equal(queue.status, 200);
  assert.ok(queue.data.some((r) => r.id === id));
  assert.equal(queue.data.find((r) => r.id === id).current.customer_tier, customer.customer_tier ?? "potential", "the reviewer sees what the field holds now");
  const own = await apiRequest(`/api/edit-requests?customer_id=${customer.id}&status=pending`, { cookie: cookies.rep });
  assert.equal(own.data[0].current, undefined, "the proposer only gets the banner, no current values");
  const badge = await apiRequest("/api/badges", { cookie: cookies.director });
  assert.ok(badge.data.editRequests >= 1);

  assert.equal((await apiRequest(`/api/edit-requests/${id}`, { method: "PATCH", cookie: cookies.rep, body: { action: "approve" } })).status, 403);
  assert.equal((await apiRequest(`/api/edit-requests/${id}`, { method: "PATCH", cookie: cookies.accountant, body: { action: "approve" } })).status, 403);
  const ok = await apiRequest(`/api/edit-requests/${id}`, { method: "PATCH", cookie: cookies.director, body: { action: "approve" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.status, "approved");
  const { rows } = await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [customer.id]);
  assert.equal(rows[0].customer_tier, "silver");
  assert.equal((await apiRequest(`/api/edit-requests/${id}`, { method: "PATCH", cookie: cookies.director, body: { action: "approve" } })).status, 409, "already reviewed");
});

test("the sales director can reject too", async () => {
  const proposed = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, changes: { notes: "new note" } } });
  const rejected = await apiRequest(`/api/edit-requests/${proposed.data.id}`, { method: "PATCH", cookie: cookies.director, body: { action: "reject", reason: "wrong phone" } });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.status, "rejected");
});

// Owner, 2026-12-05: "Show only CHANGED fields. So that user understands what exactly needs change approval." The edit sheet sends every
// field of the card; only the ones that differ are asked for, stored, shown and (on approval) written.
test("a request holds only the fields that differ from the card; nothing differs = no request; an older full request is shown trimmed", async () => {
  await pool.query("UPDATE customers SET name = 'Gavar Shop', phone = '+37499451338', address = 'Gavar 13', notes = NULL, tin = NULL, lat = 40.35, lng = 45.12 WHERE id = $1", [customer.id]);
  const sheet = { name: "Gavar Shop", phone: "+374 99 451338", address: "Gavar 13", notes: "", tin: null, lat: 40.35, lng: 45.12 };
  const send = (changes) => apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.rep, body: { customer_id: customer.id, changes } });
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM customer_edit_requests WHERE customer_id = $1", [customer.id])).rows[0].n;

  const before = await count();
  const same = await send(sheet);
  assert.equal(same.status, 200, JSON.stringify(same.data));
  assert.equal(same.data.unchanged, true);
  assert.equal(await count(), before, "nothing to approve, nothing stored");

  const made = await send({ ...sheet, address: "Gavar 15" });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.deepEqual(made.data.changes, { address: "Gavar 15" });
  const card = await apiRequest(`/api/requests/customer_edit/${made.data.id}`, { cookie: cookies.director });
  assert.deepEqual(card.data.details.changes, [{ field: "address", old: "Gavar 13", new: "Gavar 15" }]);
  // the card moves on while the request waits: approving it writes the address only
  await pool.query("UPDATE customers SET name = 'Gavar Shop 2' WHERE id = $1", [customer.id]);
  assert.equal((await apiRequest(`/api/edit-requests/${made.data.id}`, { method: "PATCH", cookie: cookies.director, body: { action: "approve" } })).status, 200);
  assert.deepEqual((await pool.query("SELECT name, address FROM customers WHERE id = $1", [customer.id])).rows[0], { name: "Gavar Shop 2", address: "Gavar 15" });
  // once decided, the card shows what the request held
  const done = await apiRequest(`/api/requests/customer_edit/${made.data.id}`, { cookie: cookies.director });
  assert.deepEqual(done.data.details.changes.map((c) => c.field), ["address"]);

  // a moved pin keeps both numbers although one of them is the same
  const pin = await send({ ...sheet, name: "Gavar Shop 2", address: "Gavar 15", lat: 40.36, notes: "call first" });
  assert.deepEqual(pin.data.changes, { notes: "call first", lat: 40.36, lng: 45.12 });
  await pool.query("DELETE FROM customer_edit_requests WHERE id = $1", [pin.data.id]);

  // a waiting request stored the old way (every field): the request card and the review list show only what differs
  const { rows: [old] } = await pool.query("INSERT INTO customer_edit_requests (customer_id, requested_by, changes) VALUES ($1, $2, $3) RETURNING id", [
    customer.id, rep.id, JSON.stringify({ name: "Gavar Shop 2", phone: "+37499451338", address: "Gavar 15", notes: null, tin: "01234567" }),
  ]);
  const oldCard = await apiRequest(`/api/requests/customer_edit/${old.id}`, { cookie: cookies.director });
  assert.deepEqual(oldCard.data.details.changes, [{ field: "tin", old: null, new: "01234567" }]);
  const queue = await apiRequest("/api/edit-requests?status=pending", { cookie: cookies.director });
  assert.deepEqual(queue.data.find((r) => r.id === old.id).changes, { tin: "01234567" });
  // ... and so does its line in the requests inbox
  const inbox = await apiRequest("/api/requests?kind=customer_edit", { cookie: cookies.director });
  const line = (inbox.data.items ?? inbox.data.rows ?? inbox.data).find((r) => r.kind === "customer_edit" && r.id === old.id);
  assert.equal(line.extra, "tin");
  await pool.query("DELETE FROM customer_edit_requests WHERE id = $1", [old.id]);

  // a waiting request where nothing differs any more (owner, 2026-12-06: every field showed "same -> same"): an empty list, said plainly
  const { rows: [same2] } = await pool.query("INSERT INTO customer_edit_requests (customer_id, requested_by, changes) VALUES ($1, $2, $3) RETURNING id", [
    customer.id, rep.id, JSON.stringify({ name: "Gavar Shop 2", phone: "+37499451338", address: "Gavar 15", notes: null, tin: "" }),
  ]);
  const sameCard = await apiRequest(`/api/requests/customer_edit/${same2.id}`, { cookie: cookies.director });
  assert.deepEqual(sameCard.data.details.changes, []);
  assert.equal(sameCard.data.details.nothing_changes, true);
  const sameRow = (await apiRequest("/api/edit-requests?status=pending", { cookie: cookies.director })).data.find((r) => r.id === same2.id);
  assert.deepEqual(sameRow.changes, {});
  assert.equal(sameRow.nothing_changes, true);
  const sameLine = (await apiRequest("/api/requests?kind=customer_edit", { cookie: cookies.director })).data;
  assert.equal((sameLine.items ?? sameLine.rows ?? sameLine).find((r) => r.kind === "customer_edit" && r.id === same2.id).extra, "—");
  assert.equal((await apiRequest(`/api/edit-requests/${same2.id}`, { method: "PATCH", cookie: cookies.director, body: { action: "approve" } })).status, 200, "approving it is harmless");
  assert.equal((await pool.query("SELECT name FROM customers WHERE id = $1", [customer.id])).rows[0].name, "Gavar Shop 2");

  // a text field is compared as text: a TIN that gains its leading zero is a real change, not "the same number"
  await pool.query("UPDATE customers SET tin = '1234567' WHERE id = $1", [customer.id]);
  const zero = await send({ ...sheet, name: "Gavar Shop 2", address: "Gavar 15", tin: "01234567" });
  assert.equal(zero.status, 201, JSON.stringify(zero.data));
  assert.deepEqual(zero.data.changes, { tin: "01234567" });
});
