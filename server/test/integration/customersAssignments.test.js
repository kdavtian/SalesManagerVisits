// API coverage for Customers and assignments (server/src/customers/routes/customers.js):
// valid create, Armenia-bounds/tier/payment-method/credit-term boundary
// validation, the soft near-duplicate warning + confirm_duplicate override,
// the hard erp_customer_id uniqueness conflict, reassignment/finance-field
// role gating on PATCH, unauthenticated access, and the payments
// ON DELETE RESTRICT surfacing as a clean 409 instead of a raw FK error.
//
// Real logins are cached once in test.before() and reused, the same
// IP-rate-limit-budget pattern established in auth.test.js/usersRoles.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackPayment, trackCustomer } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

let cookies;
let users;

// A point safely inside the app's Armenia bounding box (central Yerevan).
const YEREVAN = { lat: 40.18, lng: 44.51 };
// Well outside it (Tbilisi, Georgia).
const OUTSIDE_ARMENIA = { lat: 41.72, lng: 44.79 };

test.before(async () => {
  await startTestServer();
  users = {};
  cookies = {};
  for (const role of ["admin", "sales_manager", "sales_director", "accountant"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
});
test.after(async () => {
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id LIKE 'ITEST-ERP-%'");
  await cleanupAll();
  await stopTestServer();
});

// --- Valid requests -----------------------------------------------------------

test("POST /api/customers: a valid submission creates a customer, defaulting assigned_manager_id to the creator", async () => {
  const res = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest Valid Shop ${Date.now()}`, ...YEREVAN },
  });
  assert.equal(res.status, 201);
  trackCustomer(res.data.id);
  assert.equal(res.data.assigned_manager_id, users.sales_manager.id);
  assert.equal(res.data.customer_tier, "potential");
});

// --- Invalid / boundary input --------------------------------------------------

test("POST /api/customers: missing name/lat/lng is a 400", async () => {
  const res = await apiRequest("/api/customers", { method: "POST", cookie: cookies.sales_manager, body: { name: "No Coords" } });
  assert.equal(res.status, 400);
});

test("POST /api/customers: lat/lng outside Armenia is rejected", async () => {
  const res = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest Outside ${Date.now()}`, ...OUTSIDE_ARMENIA },
  });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /outside Armenia/);
});

test("POST /api/customers: an invalid customer_tier is a 400", async () => {
  // normalizeCustomerPortfolio (app.js, ahead of this router) silently
  // coerces customer_tier to "potential" whenever no erp_customer_id is
  // given -- an erp_customer_id must be present here for an explicit
  // (invalid) tier to actually reach this router's own CUSTOMER_TIERS check.
  const res = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest Badtier ${Date.now()}`, ...YEREVAN, customer_tier: "platinum", erp_customer_id: `ITEST-BADTIER-${Date.now()}` },
  });
  assert.equal(res.status, 400);
});

test("POST /api/customers: an invalid payment_method is a 400", async () => {
  const res = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest Badpay ${Date.now()}`, ...YEREVAN, payment_method: "crypto" },
  });
  assert.equal(res.status, 400);
});

test("POST /api/customers: credit_term_days must be a positive whole number", async () => {
  const res = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest Badcredit ${Date.now()}`, ...YEREVAN, credit_term_days: 0 },
  });
  assert.equal(res.status, 400);
});

// --- Duplicate detection (soft warning + override) -----------------------------

test("POST /api/customers: a near-duplicate name+location is a 409 duplicate_warning; confirm_duplicate overrides it", async () => {
  const name = `Itest Dup Shop ${Date.now()}`;
  const first = await apiRequest("/api/customers", { method: "POST", cookie: cookies.sales_manager, body: { name, ...YEREVAN } });
  assert.equal(first.status, 201);
  trackCustomer(first.data.id);

  const warned = await apiRequest("/api/customers", { method: "POST", cookie: cookies.sales_manager, body: { name, ...YEREVAN } });
  assert.equal(warned.status, 409);
  assert.equal(warned.data.error, "duplicate_warning");
  assert.equal(warned.data.similar_customer.id, first.data.id);

  const overridden = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name, ...YEREVAN, confirm_duplicate: true },
  });
  assert.equal(overridden.status, 201, "confirm_duplicate must bypass the soft warning");
  trackCustomer(overridden.data.id);
});

// --- Hard erp_customer_id uniqueness conflict -----------------------------------

test("POST /api/customers: a duplicate erp_customer_id is a clean 409, not a raw DB error", async () => {
  const erpId = `ITEST-ERP-${Date.now()}`;
  // a code the Excel already has (plan X3b: a code is 5 digits or known to the Excel; text codes keep this file clear of other files' codes)
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id) VALUES ($1)", [erpId]);
  const first = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest ERP A ${Date.now()}`, ...YEREVAN, erp_customer_id: erpId },
  });
  assert.equal(first.status, 201);
  trackCustomer(first.data.id);
  assert.equal(first.data.customer_tier, "bronze", "an ERP id at creation auto-starts the customer at Bronze");

  const conflict = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest ERP B ${Date.now()}`, lat: YEREVAN.lat + 0.5, lng: YEREVAN.lng + 0.5, erp_customer_id: erpId },
  });
  assert.equal(conflict.status, 409);
});

test("POST /api/customers: an ERP id already assigned to ANOTHER sales manager says whose it is and to contact management", async () => {
  const erpId = `ITEST-ERP-OWNED-${Date.now()}`;
  // a code the Excel already has (plan X3b: a code is 5 digits or known to the Excel; text codes keep this file clear of other files' codes)
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id) VALUES ($1)", [erpId]);
  const owner = await createUser("sales_manager");
  const mine = await createCustomer({ created_by: owner.id, assigned_manager_id: owner.id, erp_customer_id: erpId });
  const conflict = await apiRequest("/api/customers", {
    method: "POST",
    cookie: cookies.sales_manager,
    body: { name: `Itest ERP C ${Date.now()}`, lat: YEREVAN.lat + 0.4, lng: YEREVAN.lng + 0.4, erp_customer_id: erpId },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, "erp_id_assigned");
  assert.equal(conflict.data.assigned_manager_name, owner.name);
  assert.match(conflict.data.error, /already assigned to .* Please contact management/);
  // the owner themselves just gets the plain "already linked" error
  const own = await apiRequest("/api/customers", {
    method: "POST",
    cookie: await loginAs(owner.email),
    body: { name: `Itest ERP D ${Date.now()}`, lat: YEREVAN.lat + 0.3, lng: YEREVAN.lng + 0.3, erp_customer_id: erpId },
  });
  assert.equal(own.status, 409);
  assert.equal(own.data.code, undefined);
  assert.ok(mine.id);
});

// --- Pin corrections are auto-approved ------------------------------------------

test("POST /api/edit-requests: a rep's pin correction on their OWN customer is applied at once; someone else's customer is refused", async () => {
  const mineC = await createCustomer({ created_by: users.sales_director.id, assigned_manager_id: users.sales_manager.id });
  const next = { lat: YEREVAN.lat + 0.01, lng: YEREVAN.lng + 0.01 };
  const res = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: mineC.id, changes: next } });
  assert.equal(res.status, 201);
  assert.equal(res.data.status, "approved");
  assert.match(res.data.note, /Auto-approved pin correction \(moved \d+ m\)/);
  const { rows } = await pool.query("SELECT lat, lng FROM customers WHERE id = $1", [mineC.id]);
  assert.equal(rows[0].lat, next.lat);
  assert.equal(rows[0].lng, next.lng);

  const otherRep = await createUser("sales_manager");
  const theirs = await createCustomer({ created_by: otherRep.id, assigned_manager_id: otherRep.id });
  // refused since plan D1c (d) (owner, 2026-12-28); before, such a request waited for review
  const refused = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: theirs.id, changes: next } });
  assert.equal(refused.status, 403);
  assert.equal(refused.data.code, "customer_not_assigned");
  const unchanged = await pool.query("SELECT lat FROM customers WHERE id = $1", [theirs.id]);
  assert.notEqual(unchanged.rows[0].lat, next.lat);

  // a pin plus any other field is not a plain pin correction: needs review; a pin outside Armenia too
  const mixed = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: mineC.id, changes: { ...next, notes: "x" } } });
  assert.equal(mixed.data.status, "pending");
  const outside = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: mineC.id, changes: OUTSIDE_ARMENIA } });
  assert.equal(outside.data.status, "pending");

  // management corrects any customer's pin at once
  const byDirector = await apiRequest("/api/edit-requests", { method: "POST", cookie: cookies.sales_director, body: { customer_id: theirs.id, changes: next } });
  assert.equal(byDirector.data.status, "approved");
});

// --- Reassignment / finance-field role gating on PATCH --------------------------

test("PATCH /api/customers/:id: reassigning region/manager requires canReassignCustomers -- sales_manager is 403, sales_director succeeds", async () => {
  const customer = await createCustomer({ created_by: users.sales_manager.id });
  const other = await createUser("sales_manager");

  const denied = await apiRequest(`/api/customers/${customer.id}`, {
    method: "PATCH",
    cookie: cookies.sales_manager,
    body: { assigned_manager_id: other.id },
  });
  assert.equal(denied.status, 403);

  const allowed = await apiRequest(`/api/customers/${customer.id}`, {
    method: "PATCH",
    cookie: cookies.sales_director,
    body: { assigned_manager_id: other.id },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.assigned_manager_id, other.id);
});

test("PATCH /api/customers/:id: a sales_manager CAN edit their own customer's sales_channel", async () => {
  const customer = await createCustomer({ created_by: users.sales_manager.id });
  const res = await apiRequest(`/api/customers/${customer.id}`, {
    method: "PATCH",
    cookie: cookies.sales_manager,
    body: { sales_channel: "retail" },
  });
  assert.equal(res.status, 200);
});

test("PATCH /api/customers/:id: finance fields (credit_term_days/payment_method) require seesFinancialExports -- sales_manager is 403, accountant succeeds", async () => {
  const customer = await createCustomer({ created_by: users.sales_manager.id });

  const denied = await apiRequest(`/api/customers/${customer.id}`, {
    method: "PATCH",
    cookie: cookies.sales_manager,
    body: { credit_term_days: 60 },
  });
  assert.equal(denied.status, 403);

  const allowed = await apiRequest(`/api/customers/${customer.id}`, {
    method: "PATCH",
    cookie: cookies.accountant,
    body: { credit_term_days: 60 },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.credit_term_days, 60);
});

test("PATCH /api/customers/:id: a nonexistent id is a 404", async () => {
  const res = await apiRequest("/api/customers/999999999", { method: "PATCH", cookie: cookies.admin, body: { sales_channel: "retail" } });
  assert.equal(res.status, 404);
});

// --- List scoping ------------------------------------------------------------

test("GET /api/customers: a sales_manager only ever sees their own assigned book, even asking for someone else's or none at all", async () => {
  const own = await createCustomer({ created_by: users.sales_manager.id, assigned_manager_id: users.sales_manager.id });
  const other = await createCustomer({ created_by: users.admin.id, assigned_manager_id: users.admin.id });

  const noFilter = await apiRequest("/api/customers", { cookie: cookies.sales_manager });
  assert.equal(noFilter.status, 200);
  assert.ok(noFilter.data.some((c) => c.id === own.id));
  assert.ok(!noFilter.data.some((c) => c.id === other.id));

  // Explicitly asking for another manager's book is silently overridden
  // to their own -- never honored, not even a 403 (the id in the URL is
  // never trusted for this role, same as orders.js's GET / for user_id).
  const askingForOther = await apiRequest(`/api/customers?assigned_manager_id=${users.admin.id}`, { cookie: cookies.sales_manager });
  assert.equal(askingForOther.status, 200);
  assert.ok(!askingForOther.data.some((c) => c.id === other.id));

  // A role that does see all activity gets the real company-wide list,
  // filterable by whichever assigned_manager_id it actually asks for.
  const asAdmin = await apiRequest("/api/customers", { cookie: cookies.admin });
  assert.ok(asAdmin.data.some((c) => c.id === own.id));
  assert.ok(asAdmin.data.some((c) => c.id === other.id));
});

// --- Unauthenticated ------------------------------------------------------------

test("GET and POST /api/customers reject an unauthenticated request with 401", async () => {
  const getRes = await apiRequest("/api/customers");
  assert.equal(getRes.status, 401);
  const postRes = await apiRequest("/api/customers", { method: "POST", body: { name: "X", ...YEREVAN } });
  assert.equal(postRes.status, 401);
});

// --- DB constraint failures -------------------------------------------------------

test("DELETE /api/customers/:id: a customer with recorded payments can't be deleted -- clean 409, not a raw FK error", async () => {
  const customer = await createCustomer({ created_by: users.admin.id });
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by)
     VALUES ($1, $2, 1000, now(), $3, $4, 'pending', $3) RETURNING id`,
    [customer.id, customer.name, users.admin.id, users.admin.name]
  );
  trackPayment(rows[0].id);

  const res = await apiRequest(`/api/customers/${customer.id}`, { method: "DELETE", cookie: cookies.admin });
  assert.equal(res.status, 409);
  // names the blocker with numbers, so the admin knows what to clear (the app shows it in hy / en from the code)
  assert.equal(res.data.code, "customer_has_records");
  assert.equal(res.data.payments, 1);
  assert.equal(res.data.payments_amd, 1000);
  assert.deepEqual(res.data.kad_os_accounts, []);
});

test("DELETE /api/customers/:id: a customer linked to a KAD OS account is refused with the account named, not as 'payments'", async () => {
  const customer = await createCustomer({ created_by: users.admin.id });
  const account = await createUser("sales_manager", { name: "KAD OS test account" });
  await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2)", [account.id, customer.id]);
  try {
    const res = await apiRequest(`/api/customers/${customer.id}`, { method: "DELETE", cookie: cookies.admin });
    assert.equal(res.status, 409);
    assert.equal(res.data.code, "customer_has_records");
    assert.equal(res.data.payments, 0);
    assert.deepEqual(res.data.kad_os_accounts, ["KAD OS test account"]);
    assert.match(res.data.error, /KAD OS/);
    assert.doesNotMatch(res.data.error, /payment/);
  } finally {
    await pool.query("DELETE FROM partner_links WHERE user_id = $1", [account.id]);
  }
  // with the link gone the delete goes through
  const res = await apiRequest(`/api/customers/${customer.id}`, { method: "DELETE", cookie: cookies.admin });
  assert.equal(res.status, 204);
});

test("DELETE /api/customers/:id: a nonexistent id is a 404", async () => {
  const res = await apiRequest("/api/customers/999999999", { method: "DELETE", cookie: cookies.admin });
  assert.equal(res.status, 404);
});

test("DELETE /api/customers/:id: only admin (requireAdmin) may delete -- sales_director is 403", async () => {
  const customer = await createCustomer({ created_by: users.admin.id });
  const res = await apiRequest(`/api/customers/${customer.id}`, { method: "DELETE", cookie: cookies.sales_director });
  assert.equal(res.status, 403);
});
