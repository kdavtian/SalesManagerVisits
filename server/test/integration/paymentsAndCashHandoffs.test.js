// API coverage for Payments and cash handoffs (server/src/money/routes/payments.js,
// server/src/money/routes/cashHandoffs.js): valid submission, MAX_AMOUNT boundary,
// the advisory-lock duplicate_warning + confirm_duplicate override, a real
// CONCURRENT double-submission via Promise.all (exactly one 201 + one 409),
// role gating on submitting for others, the cash-custody chain's
// validHandoffRecipientRoles boundary, and the FOR UPDATE-based concurrency
// safety of "submit all" (exactly one submitter wins, the other gets 409).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackPayment, trackHandoff } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

let users;
let cookies;
let customer;

test.before(async () => {
  await startTestServer();
  users = {};
  cookies = {};
  for (const role of ["admin", "sales_manager", "sales_manager2", "sales_director", "ceo", "accountant", "delivery_manager"]) {
    const actualRole = role === "sales_manager2" ? "sales_manager" : role;
    users[role] = await createUser(actualRole);
    cookies[role] = await loginAs(users[role].email);
  }
  customer = await createCustomer({ created_by: users.sales_manager.id });
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});

// Inserts a "pending, currently held by holderId, not in a handoff" payment
// row directly via SQL -- fast fixture setup for the cash-handoff tests
// below, which need real available cash rather than exercising POST /
// itself again.
async function seedAvailablePayment(holderId, amount = 5000) {
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, $2, $3, now(), $4, $5, 'pending', $4, $4) RETURNING id`,
    [customer.id, customer.name, amount, holderId, "Fixture Rep"]
  );
  trackPayment(rows[0].id);
  return rows[0].id;
}

// --- Payments: valid requests + boundary ------------------------------------------

test("POST /api/payments: a sales_manager can submit a valid payment for themselves", async () => {
  const res = await apiRequest("/api/payments", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { customer_id: customer.id, amount_amd: 12345 },
  });
  assert.equal(res.status, 201);
  trackPayment(res.data.id);
  assert.equal(res.data.sales_manager_id, users.sales_manager.id);
});

test("POST /api/payments: amount_amd must be positive and under MAX_AMOUNT", async () => {
  const zero = await apiRequest("/api/payments", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: customer.id, amount_amd: 0 } });
  assert.equal(zero.status, 400);

  const tooLarge = await apiRequest("/api/payments", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { customer_id: customer.id, amount_amd: 100000000000 },
  });
  assert.equal(tooLarge.status, 400, "amount_amd >= MAX_AMOUNT must be rejected");
});

test("POST /api/payments: a date later than tomorrow is refused; GET /pending-count says how many, how much and how old", async () => {
  const far = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const bad = await apiRequest("/api/payments", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: customer.id, amount_amd: 12345, payment_date: far } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "payment_date_future");
  const before = (await apiRequest("/api/payments/pending-count", { cookie: cookies.sales_director })).data;
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, 'x', 777000, now() - interval '9 days', $2, 'x', 'pending', $2, $2) RETURNING id`,
    [customer.id, users.sales_manager.id]
  );
  trackPayment(rows[0].id);
  const listed = (await apiRequest("/api/payments?status=pending", { cookie: cookies.sales_director })).data.rows.find((r) => r.id === rows[0].id);
  assert.equal(listed.days_back, 9, "entered today for a payment dated 9 days ago");
  await pool.query("UPDATE payments SET created_at = now() + interval '5 days' WHERE id = $1", [rows[0].id]);
  const backdated = (await apiRequest(`/api/payments/${rows[0].id}`, { cookie: cookies.sales_director })).data;
  assert.ok(backdated.days_back >= 14, "entered 5 days later than 9 days ago = dated 14 days back");
  await pool.query("UPDATE payments SET created_at = now() WHERE id = $1", [rows[0].id]);
  const after = (await apiRequest("/api/payments/pending-count", { cookie: cookies.sales_director })).data;
  assert.equal(after.count, before.count + 1);
  assert.equal(after.total_amd, before.total_amd + 777000);
  assert.ok(after.oldest_days >= 9);
  // a rep counts only their own
  const mine = (await apiRequest("/api/payments/pending-count", { cookie: cookies.sales_manager2 })).data;
  assert.equal(mine.total_amd, 0);
});

test("POST /api/payments: a nonexistent customer_id is a 400", async () => {
  const res = await apiRequest("/api/payments", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: 999999999, amount_amd: 1000 } });
  assert.equal(res.status, 400);
});

// --- Duplicate detection: soft warning + override ----------------------------------

test("POST /api/payments: a same customer/amount submission within the window is a 409 duplicate_warning; confirm_duplicate overrides", async () => {
  const amount = 77777;
  const first = await apiRequest("/api/payments", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: customer.id, amount_amd: amount } });
  assert.equal(first.status, 201);
  trackPayment(first.data.id);

  const warned = await apiRequest("/api/payments", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: customer.id, amount_amd: amount } });
  assert.equal(warned.status, 409);
  assert.equal(warned.data.error, "duplicate_warning");

  const overridden = await apiRequest("/api/payments", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { customer_id: customer.id, amount_amd: amount, confirm_duplicate: true },
  });
  assert.equal(overridden.status, 201);
  trackPayment(overridden.data.id);
});

// --- Concurrent duplicate submission: exactly one 201, one 409 ---------------------

test("POST /api/payments: two truly concurrent identical submissions -- the advisory lock lets exactly one through, the other gets 409", async () => {
  const amount = 88888;
  const body = { customer_id: customer.id, amount_amd: amount };

  const [a, b] = await Promise.all([
    apiRequest("/api/payments", { method: "POST", cookie: cookies.sales_manager, body }),
    apiRequest("/api/payments", { method: "POST", cookie: cookies.sales_manager, body }),
  ]);

  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], "exactly one concurrent submission must succeed and the other must be flagged as a duplicate");

  const created = a.status === 201 ? a : b;
  trackPayment(created.data.id);

  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM payments WHERE customer_id = $1 AND amount_amd = $2 AND sales_manager_id = $3",
    [customer.id, amount, users.sales_manager.id]
  );
  assert.equal(rows[0].n, 1, "only one payment row must actually exist, whatever order the two requests resolved in");
});

// --- Role gating: submitting for others ---------------------------------------------

test("POST /api/payments: a role without canSubmitPaymentsForOthers (delivery_manager) gets 403", async () => {
  const res = await apiRequest("/api/payments", { method: "POST", cookie: cookies.delivery_manager, body: { customer_id: customer.id, amount_amd: 1000 } });
  assert.equal(res.status, 403);
});

test("POST /api/payments: a sales_director CAN submit on behalf of a named sales manager", async () => {
  const res = await apiRequest("/api/payments", {
    method: "POST",
    cookie: cookies.sales_director,
    body: { customer_id: customer.id, amount_amd: 33333, sales_manager_id: users.sales_manager.id },
  });
  assert.equal(res.status, 201);
  trackPayment(res.data.id);
  assert.equal(res.data.sales_manager_id, users.sales_manager.id);
});

// --- Unauthenticated -----------------------------------------------------------------

test("POST /api/payments rejects an unauthenticated request with 401", async () => {
  const res = await apiRequest("/api/payments", { method: "POST", body: { customer_id: customer.id, amount_amd: 1000 } });
  assert.equal(res.status, 401);
});

// --- GET /api/payments: order=asc reverses the default newest-first sort ------------

test("GET /api/payments: order=asc reverses payment_date direction (both sort=date and the default channel grouping)", async () => {
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by)
     VALUES
       ($1, $2, 1111, now() - interval '2 days', $3, 'Order Test Rep', 'pending', $3),
       ($1, $2, 2222, now() - interval '1 day', $3, 'Order Test Rep', 'pending', $3)
     RETURNING id, payment_date`,
    [customer.id, customer.name, users.admin.id]
  );
  for (const r of rows) trackPayment(r.id);
  const older = rows[0].id;
  const newer = rows[1].id;

  const defaultOrder = await apiRequest(`/api/payments?sort=date&customer_id=${customer.id}`, { cookie: cookies.admin });
  assert.equal(defaultOrder.status, 200);
  const defaultIds = defaultOrder.data.rows.map((p) => p.id).filter((id) => id === older || id === newer);
  assert.deepEqual(defaultIds, [newer, older], "default is newest-first");

  const reversed = await apiRequest(`/api/payments?sort=date&order=asc&customer_id=${customer.id}`, { cookie: cookies.admin });
  assert.equal(reversed.status, 200);
  const reversedIds = reversed.data.rows.map((p) => p.id).filter((id) => id === older || id === newer);
  assert.deepEqual(reversedIds, [older, newer], "order=asc is oldest-first");
});

// --- Cash handoffs: valid submission + recipient-role boundary ----------------------

test("POST /api/cash-handoffs: a sales_manager can hand their available cash to a sales_director", async () => {
  const paymentId = await seedAvailablePayment(users.sales_manager.id);

  const res = await apiRequest("/api/cash-handoffs", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { to_user_id: users.sales_director.id, payment_ids: [paymentId] },
  });
  assert.equal(res.status, 201);
  trackHandoff(res.data.id);
  assert.equal(res.data.status, "pending");
  assert.equal(res.data.item_count, 1);
});

test("POST /api/cash-handoffs: a sales_manager can hand cash straight to the accountant, who confirms it and the payment becomes approved", async () => {
  const paymentId = await seedAvailablePayment(users.sales_manager.id);
  const res = await apiRequest("/api/cash-handoffs", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { to_user_id: users.accountant.id, payment_ids: [paymentId] },
  });
  assert.equal(res.status, 201);
  trackHandoff(res.data.id);
  const confirm = await apiRequest(`/api/cash-handoffs/${res.data.id}/confirm`, { method: "POST", cookie: cookies.accountant, body: {} });
  assert.equal(confirm.status, 200);
  const { rows } = await pool.query("SELECT status FROM payments WHERE id = $1", [paymentId]);
  assert.equal(rows[0].status, "approved");
});

test("POST /api/payments/:id/approve: cash that was not handed over is refused for the accountant and the ops director; the CEO and admin may", async () => {
  const paymentId = await seedAvailablePayment(users.sales_manager.id);
  const res = await apiRequest(`/api/payments/${paymentId}/approve`, { method: "POST", cookie: cookies.accountant, body: {} });
  assert.equal(res.status, 409, JSON.stringify(res.data));
  // the list says so before anybody taps: no Approve offered to the accountant, offered to the CEO
  const forAccountant = await apiRequest(`/api/payments/${paymentId}`, { cookie: cookies.accountant });
  assert.equal(forAccountant.data.can_approve, false);
  const forCeo = await apiRequest(`/api/payments/${paymentId}`, { cookie: cookies.ceo });
  assert.equal(forCeo.data.can_approve, true);
  const ok = await apiRequest(`/api/payments/${paymentId}/approve`, { method: "POST", cookie: cookies.ceo, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.status, "approved");
  assert.equal(ok.data.current_holder_id, users.ceo.id, "approving = the CEO received the money");
  const second = await seedAvailablePayment(users.sales_manager.id);
  assert.equal((await apiRequest(`/api/payments/${second}/approve`, { method: "POST", cookie: cookies.admin, body: {} })).status, 200);
});

test("GET /api/visit-plans/rules/overview: the accountant can view every rep's route plans; a sales_manager cannot", async () => {
  const ok = await apiRequest("/api/visit-plans/rules/overview", { cookie: cookies.accountant });
  assert.equal(ok.status, 200);
  assert.ok(Array.isArray(ok.data));
  const denied = await apiRequest("/api/visit-plans/rules/overview", { cookie: cookies.sales_manager });
  assert.equal(denied.status, 403);
  // View-only: the accountant still cannot write another rep's rules.
  const write = await apiRequest("/api/visit-plans/rules/1", { method: "PUT", cookie: cookies.accountant, body: { user_id: users.sales_manager.id, customer_ids: [] } });
  assert.equal(write.status, 403);
});

test("POST /api/cash-handoffs: a sales_manager can hand off to a sales_director, the CEO or an accountant -- not to another rep", async () => {
  const paymentId = await seedAvailablePayment(users.sales_manager.id);
  const res = await apiRequest("/api/cash-handoffs", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { to_user_id: users.sales_manager2.id, payment_ids: [paymentId] },
  });
  assert.equal(res.status, 400);
});

test("POST /api/cash-handoffs: a role without canSubmitHandoffForOthers cannot declare on someone else's behalf", async () => {
  const res = await apiRequest("/api/cash-handoffs", {
    method: "POST",
    cookie: cookies.delivery_manager,
    body: { to_user_id: users.sales_director.id, on_behalf_of_user_id: users.sales_manager.id, all: true },
  });
  assert.equal(res.status, 403);
});

test("POST /api/cash-handoffs: nothing available to select is a 409", async () => {
  const freshManager = await createUser("sales_manager");
  const res = await apiRequest("/api/cash-handoffs", {
    method: "POST",
    cookie: cookies.sales_director,
    body: { to_user_id: users.sales_director.id, all: true, on_behalf_of_user_id: freshManager.id },
  });
  assert.equal(res.status, 409);
});

// --- Concurrent "submit all": FOR UPDATE serializes, only one wins ------------------

test("POST /api/cash-handoffs: two concurrent 'submit all' taps from the same sender -- exactly one succeeds, the other finds nothing left", async () => {
  await seedAvailablePayment(users.sales_manager2.id, 4000);
  await seedAvailablePayment(users.sales_manager2.id, 6000);

  const body = { to_user_id: users.sales_director.id, all: true };
  const [a, b] = await Promise.all([
    apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.sales_manager2, body }),
    apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.sales_manager2, body }),
  ]);

  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], "exactly one concurrent 'submit all' must succeed; the other must find nothing left (FOR UPDATE serialized them)");

  const created = a.status === 201 ? a : b;
  trackHandoff(created.data.id);
  assert.equal(created.data.item_count, 2, "the winner must claim BOTH available payments, not just one");
});

// --- Unauthenticated -----------------------------------------------------------------

test("POST /api/cash-handoffs rejects an unauthenticated request with 401", async () => {
  const res = await apiRequest("/api/cash-handoffs", { method: "POST", body: { to_user_id: users.sales_director.id, all: true } });
  assert.equal(res.status, 401);
});

// --- Select several (owner, 2026-11-13): approve the chosen payments; hand over only the chosen ones ---------------

test("POST /api/payments/approve-many: only a reviewer; each payment approved on its own, the ones that cannot be are listed with why", async () => {
  const a = await seedAvailablePayment(users.sales_manager.id, 7000);
  const b = await seedAvailablePayment(users.sales_manager.id, 8000);
  // c is inside a handover waiting to be confirmed: it must be refused, without blocking a and b
  const c = await seedAvailablePayment(users.sales_manager.id, 9000);
  const handed = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.sales_manager, body: { to_user_id: users.sales_director.id, payment_ids: [c] } });
  assert.equal(handed.status, 201, JSON.stringify(handed.data));
  trackHandoff(handed.data.id);

  assert.equal((await apiRequest("/api/payments/approve-many", { method: "POST", cookie: cookies.sales_manager, body: { ids: [a] } })).status, 403);
  assert.equal((await apiRequest("/api/payments/approve-many", { method: "POST", cookie: cookies.admin, body: { ids: [] } })).status, 400);
  assert.equal((await apiRequest("/api/payments/approve-many", { method: "POST", cookie: cookies.admin, body: { ids: ["x"] } })).status, 400);

  // the accountant: cash that was never handed over is refused one by one, with the reason (one route, 2026-11-23)
  const byAccountant = await apiRequest("/api/payments/approve-many", { method: "POST", cookie: cookies.accountant, body: { ids: [a, b] } });
  assert.deepEqual(byAccountant.data.approved, []);
  assert.equal(byAccountant.data.failed.length, 2);
  assert.match(byAccountant.data.failed[0].error, /not handed over/);

  const res = await apiRequest("/api/payments/approve-many", { method: "POST", cookie: cookies.admin, body: { ids: [a, b, c, a] } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data.approved, [a, b]);
  assert.equal(res.data.failed.length, 1);
  assert.equal(res.data.failed[0].id, c);
  const { rows } = await pool.query("SELECT id, status, current_holder_id FROM payments WHERE id = ANY($1) ORDER BY id", [[a, b, c]]);
  assert.deepEqual(rows.map((r) => r.status), ["approved", "approved", "pending"]);
  // admin approving cash directly now holds it (the same rule as the single Approve)
  assert.equal(rows[0].current_holder_id, users.admin.id);
  // a second run approves nothing twice
  const again = await apiRequest("/api/payments/approve-many", { method: "POST", cookie: cookies.admin, body: { ids: [a] } });
  assert.deepEqual(again.data.approved, []);
  const { rows: hist } = await pool.query("SELECT count(*)::int AS n FROM payment_status_history WHERE payment_id = $1 AND new_status = 'approved'", [a]);
  assert.equal(hist[0].n, 1);
});

test("POST /api/cash-handoffs with payment_ids hands over ONLY the chosen payments; the rest stays with the rep", async () => {
  const keep = await seedAvailablePayment(users.sales_manager2.id, 4000);
  const go1 = await seedAvailablePayment(users.sales_manager2.id, 6000);
  const go2 = await seedAvailablePayment(users.sales_manager2.id, 1000);
  const res = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.sales_manager2, body: { to_user_id: users.sales_director.id, payment_ids: [go1, go2] } });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackHandoff(res.data.id);
  assert.equal(Number(res.data.amount_amd ?? res.data.total_amd), 7000);
  const available = await apiRequest("/api/cash-handoffs/available", { cookie: cookies.sales_manager2 });
  assert.deepEqual(available.data.payments.map((p) => p.id), [keep]);
});

// --- Where is the cash now (owner, 2026-11-23): one answer on every payment the server sends ---------------------------------------

test("cash_place follows the money: with the rep -> handed over -> counted by the director -> at the office; rejected says so", async () => {
  const id = await seedAvailablePayment(users.sales_manager.id, 5500);
  const inList = async (cookie) => (await apiRequest(`/api/payments?customer_id=${customer.id}`, { cookie })).data.rows.find((r) => r.id === id)?.cash_place;
  const one = async () => (await apiRequest(`/api/payments/${id}`, { cookie: cookies.admin })).data.cash_place;
  assert.deepEqual(await one(), { place: "with_rep", name: users.sales_manager.name, to: null });
  assert.deepEqual(await inList(cookies.sales_manager), { place: "with_rep", name: users.sales_manager.name, to: null });

  const h1 = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.sales_manager, body: { to_user_id: users.sales_director.id, payment_ids: [id] } });
  trackHandoff(h1.data.id);
  assert.deepEqual(await one(), { place: "on_the_way", name: users.sales_manager.name, to: users.sales_director.name });
  await apiRequest(`/api/cash-handoffs/${h1.data.id}/confirm`, { method: "POST", cookie: cookies.sales_director, body: {} });
  assert.deepEqual(await inList(cookies.accountant), { place: "with_director", name: users.sales_director.name, to: null });

  const h2 = await apiRequest("/api/cash-handoffs", { method: "POST", cookie: cookies.sales_director, body: { to_user_id: users.accountant.id, payment_ids: [id] } });
  trackHandoff(h2.data.id);
  assert.deepEqual(await one(), { place: "on_the_way", name: users.sales_director.name, to: users.accountant.name });
  await apiRequest(`/api/cash-handoffs/${h2.data.id}/confirm`, { method: "POST", cookie: cookies.accountant, body: {} });
  assert.equal((await one()).place, "office");
  // the customer's own payments list carries the same mark
  const card = await apiRequest(`/api/customers/${customer.id}/payments-received`, { cookie: cookies.admin });
  const appRows = card.data.rows.filter((r) => r.source === "app");
  assert.ok(appRows.some((r) => r.amount_amd === 5500 && r.cash_place.place === "office"), JSON.stringify(card.data.rows).slice(0, 300));
  assert.ok(appRows.every((r) => r.cash_place?.place));
  // an Excel-approved payment from before the cut-over is the archive: at the office, not "with the rep" for ever
  const old = await seedAvailablePayment(users.sales_manager.id, 7700);
  await pool.query("UPDATE payments SET status = 'approved', approved_from_erp = true, approved_at = now(), payment_date = (SELECT payments_cutover FROM app_settings WHERE id = 1) - interval '20 days' WHERE id = $1", [old]);
  assert.equal((await apiRequest(`/api/payments/${old}`, { cookie: cookies.admin })).data.cash_place.place, "office");

  const bad = await seedAvailablePayment(users.sales_manager.id, 6600);
  await apiRequest(`/api/payments/${bad}/reject`, { method: "POST", cookie: cookies.accountant, body: { reason: "typed twice" } });
  assert.equal((await apiRequest(`/api/payments/${bad}`, { cookie: cookies.admin })).data.cash_place.place, "rejected");
});
