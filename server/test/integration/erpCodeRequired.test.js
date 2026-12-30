// Plan step X3b (owner 2026-12-25): every customer with an order needs an ERP (Excel) code. While the Excel is stopped the app suggests the
// next free 5-digit code (after the highest code in the app, the Excel's customer list and its order history; never 10000 or the office
// code); while it runs no code is suggested (the Excel numbers its own customers). Every code the app saves goes through one check
// (5 digits, or a code the Excel already knows), giving a code submits the customer's drafts that waited for it, and an order cannot be
// confirmed (one by one or in a bulk confirm, which is the same call per order) while its customer has no code. Made-up data only.
// Isolated (test/isolated-tests.txt): the next free code is the highest code of the WHOLE database, and the file stops / restarts the Excel.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, loginAs, apiRequest, trackOrder, trackCustomer } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { nextFreeErpId } from "../../src/customers/erpCode.js";
import { mayGiveErpCodes } from "../../src/shared/roles.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";

// one login per person for the whole file (the login limit is 10 per 15 minutes)
const U = {};
const C = {};
let settingsBefore;

async function excelStop(on) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '1 day', excel_last_order_day = CURRENT_DATE - 2, excel_stopped_set_at = now() - interval '1 day' WHERE id = 1");
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
}

test.before(async () => {
  await startTestServer();
  settingsBefore = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  for (const [key, role] of [["admin", "admin"], ["rep", "sales_manager"], ["otherRep", "sales_manager"], ["accountant", "accountant"], ["director", "sales_director"], ["wh", "warehouse_manager"], ["ceo", "ceo"]]) {
    U[key] = await createUser(role);
    C[key] = await loginAs(U[key].email);
  }
  await excelStop(true);
});
test.after(async () => {
  await pool.query(
    "UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1",
    [settingsBefore.excel_stopped_at, settingsBefore.excel_last_order_day, settingsBefore.excel_stopped_set_at]
  );
  forgetExcelStopped();
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id LIKE 'x3b-%' OR btrim(erp_customer_id) IN ('10250', '10555')");
  await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE 'X3B-%'");
  await pool.query("DELETE FROM notifications WHERE type = 'erp_code_needed'");
  await cleanupAll();
  await stopTestServer();
});

async function order(cookie, customerId, productId) {
  const res = await apiRequest("/api/orders", { method: "POST", cookie, body: { customer_id: customerId, items: [{ product_id: productId, quantity: 1 }], payment_method: "cash" } });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackOrder(res.data.id);
  return res.data;
}
// an order the other rep placed while the customer was still his (a rep orders only for his own customers, plan D1c (d))
async function orderBeforeMove(customerId, productId) {
  const { rows: [c] } = await pool.query("SELECT assigned_manager_id FROM customers WHERE id = $1", [customerId]);
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customerId, U.otherRep.id]);
  const placed = await order(C.otherRep, customerId, productId);
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customerId, c.assigned_manager_id]);
  return placed;
}
const give = (cookie, customerId, body) => apiRequest(`/api/customers/${customerId}/erp-code`, { method: "POST", cookie, body });

test("the next free code: max + 1 over 5-digit codes of customers, the Excel's list and its order history (trimmed); skips 10000 and the office code", async () => {
  const admin = U.admin;
  // a fresh database has no 5-digit code: the first is 10001
  await pool.query("UPDATE customers SET erp_customer_id = NULL WHERE btrim(erp_customer_id) ~ '^[0-9]+$'");
  assert.equal(await nextFreeErpId(pool), "10001");

  await createCustomer({ created_by: admin.id, erp_customer_id: "09999" });
  await createCustomer({ created_by: admin.id, erp_customer_id: "ZZ-99999" }); // not numeric: ignored
  await createCustomer({ created_by: admin.id, erp_customer_id: "374911234567" }); // a phone typed by mistake: ignored
  await createCustomer({ created_by: admin.id, erp_customer_id: "130010" }); // six digits: ignored (codes are 5 digits)
  assert.equal(await nextFreeErpId(pool), "10001", "09999 + 1 is 10000, the company's own account: skipped");

  await pool.query("INSERT INTO erp_customer_data (erp_customer_id) VALUES (' 10250 ')"); // a code with spaces, as the Excel may hold it
  assert.equal(await nextFreeErpId(pool), "10251", "an Excel customer no app customer links is still in use (trimmed)");

  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date) VALUES ('10300', 'X3B-1', '2026-01-15'), ('99-ABCDE', 'X3B-2', '2026-01-15')");
  assert.equal(await nextFreeErpId(pool), "10301", "a code only the Excel's order history has is never given again");

  const { rows: [s] } = await pool.query("SELECT bonus_office_erp_customer_id FROM app_settings WHERE id = 1");
  await pool.query("UPDATE app_settings SET bonus_office_erp_customer_id = '10301' WHERE id = 1");
  try {
    assert.equal(await nextFreeErpId(pool), "10302", "the office code (Settings) is skipped too");
  } finally {
    await pool.query("UPDATE app_settings SET bonus_office_erp_customer_id = $1 WHERE id = 1", [s.bonus_office_erp_customer_id]);
  }

  const res = await apiRequest("/api/customers/next-erp-id", { cookie: C.admin });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { erp_customer_id: "10301", excel_stopped: true });
});

test("M1: no suggestion while the Excel runs (the Excel numbers its own customers); a taken code then carries no suggestion either", async () => {
  await excelStop(false);
  try {
    const res = await apiRequest("/api/customers/next-erp-id", { cookie: C.admin });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { erp_customer_id: null, excel_stopped: false });
    const target = await createCustomer({ created_by: U.admin.id });
    const taken = await give(C.admin, target.id, { erp_customer_id: "09999" });
    assert.equal(taken.status, 409);
    assert.equal(taken.data.code, "erp_id_taken");
    assert.equal(taken.data.suggestion, null);
    // typing the Excel's own code still works while it runs
    const ok = await give(C.admin, target.id, { erp_customer_id: "10444" });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  } finally {
    await excelStop(true);
  }
  const again = await apiRequest("/api/customers/next-erp-id", { cookie: C.admin });
  assert.match(again.data.erp_customer_id, /^[0-9]{5}$/);
});

test("next-erp-id: the roles that may give codes; a warehouse manager and a delivery manager may not", async () => {
  for (const role of ["admin", "ceo", "operations_director", "accountant", "sales_director", "sales_manager"]) assert.equal(mayGiveErpCodes(role), true, role);
  for (const role of ["warehouse_manager", "delivery_manager"]) assert.equal(mayGiveErpCodes(role), false, role);
  for (const key of ["admin", "rep", "accountant", "director"]) assert.equal((await apiRequest("/api/customers/next-erp-id", { cookie: C[key] })).status, 200, key);
  assert.equal((await apiRequest("/api/customers/next-erp-id", { cookie: C.wh })).status, 403);
});

test("M2: codes are 5 digits or known to the Excel; a refused 130010 leaves the suggestion 5 digits", async () => {
  const target = await createCustomer({ created_by: U.admin.id });
  const six = await give(C.admin, target.id, { erp_customer_id: "130010" });
  assert.equal(six.status, 400);
  assert.equal(six.data.code, "erp_id_format");
  assert.match(six.data.suggestion, /^[0-9]{5}$/);
  assert.match((await apiRequest("/api/customers/next-erp-id", { cookie: C.admin })).data.erp_customer_id, /^[0-9]{5}$/);
  for (const bad of ["ABC", "1234", "12a45"]) assert.equal((await give(C.admin, target.id, { erp_customer_id: bad })).data.code, "erp_id_format", bad);
  // a code the Excel already has is linked whatever its shape (the deliberate "link a known Excel customer" case)
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id) VALUES ('x3b-known')");
  const known = await give(C.admin, target.id, { erp_customer_id: "  x3b-known " });
  assert.equal(known.status, 200, JSON.stringify(known.data));
  assert.equal(known.data.erp_customer_id, "x3b-known", "saved trimmed");
});

test("give a code: allowed roles, refused roles, a taken code answers 409 erp_id_taken with a fresh suggestion, every code logged", async () => {
  const { rep, otherRep } = U;
  const own = await createCustomer({ created_by: rep.id });
  const notOwn = await createCustomer({ created_by: otherRep.id, assigned_manager_id: rep.id });

  // a rep may not give a code to a customer somebody else created (canAssignErpCustomerId, unchanged)
  assert.equal((await give(C.rep, notOwn.id, { erp_customer_id: "10400" })).status, 403);

  const next = (await apiRequest("/api/customers/next-erp-id", { cookie: C.rep })).data.erp_customer_id;
  const given = await give(C.rep, own.id, { erp_customer_id: next, suggested: next });
  assert.equal(given.status, 200, JSON.stringify(given.data));
  assert.equal(given.data.erp_customer_id, next);
  assert.equal(given.data.customer_tier, "bronze", "an ERP code makes a Potential customer Bronze, as in the customer edit");
  assert.deepEqual(given.data.submitted_drafts, []);
  const { rows: log } = await pool.query("SELECT old_code, new_code, source, suggested, changed_by FROM customer_erp_code_log WHERE customer_id = $1", [own.id]);
  assert.deepEqual(log, [{ old_code: null, new_code: next, source: "card", suggested: next, changed_by: rep.id }]);
  const { rows: audit } = await pool.query("SELECT new_tier FROM customer_level_audit WHERE customer_id = $1", [own.id]);
  assert.deepEqual(audit.map((a) => a.new_tier), ["bronze"]);

  // the same code for another customer: taken, with the next free one to offer
  const taken = await give(C.accountant, notOwn.id, { erp_customer_id: next });
  assert.equal(taken.status, 409);
  assert.equal(taken.data.code, "erp_id_taken");
  assert.equal(taken.data.suggestion, String(Number(next) + 1).padStart(5, "0"));
  const reserved = await give(C.accountant, notOwn.id, { erp_customer_id: "10000" });
  assert.equal(reserved.status, 409);
  assert.equal(reserved.data.code, "erp_id_reserved");
  const again = await give(C.rep, own.id, { erp_customer_id: "10999" });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "erp_id_already_set");
  assert.equal((await give(C.accountant, notOwn.id, { erp_customer_id: "  " })).status, 400);
  // the order_id must be an order of this customer
  assert.equal((await give(C.accountant, notOwn.id, { erp_customer_id: "10998", order_id: 2147483000 })).status, 400);
});

test("L2: the customer edit and a new customer: same trim / format / reserved check, logged, rights unchanged", async () => {
  const { rep } = U;
  const own = await createCustomer({ created_by: rep.id, erp_customer_id: "x3b-legacy" });
  const patch = (body) => apiRequest(`/api/customers/${own.id}`, { method: "PATCH", cookie: C.rep, body });
  // re-saving the code it already has (an old, non-5-digit one) is no change and passes
  assert.equal((await patch({ erp_customer_id: "x3b-legacy" })).status, 200);
  assert.equal((await patch({ erp_customer_id: "abc" })).data.code, "erp_id_format");
  assert.equal((await patch({ erp_customer_id: "10000" })).data.code, "erp_id_reserved");
  const changed = await patch({ erp_customer_id: " 10777 " });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal(changed.data.erp_customer_id, "10777", "saved trimmed");
  const cleared = await patch({ erp_customer_id: "" });
  assert.equal(cleared.status, 200, "removing a code stays the rep's right on their own customer");
  assert.equal(cleared.data.erp_customer_id, null);
  const { rows: log } = await pool.query("SELECT old_code, new_code, source FROM customer_erp_code_log WHERE customer_id = $1 ORDER BY id", [own.id]);
  assert.deepEqual(log, [
    { old_code: "x3b-legacy", new_code: "10777", source: "customer_edit" },
    { old_code: "10777", new_code: null, source: "customer_edit" },
  ]);
  // the edit and its Bronze step-up / log are one transaction: a link from Potential writes both
  const p2 = await patch({ erp_customer_id: "10778" });
  assert.equal(p2.status, 200);

  // a new customer with a code
  const create = (code) =>
    apiRequest("/api/customers", { method: "POST", cookie: C.rep, body: { name: `X3b New ${code} ${Date.now()}`, lat: 40.1 + Math.random() / 10, lng: 44.4 + Math.random() / 10, erp_customer_id: code, confirm_duplicate: true } });
  assert.equal((await create("1234")).data.code, "erp_id_format");
  const created = await create(" 10779 ");
  assert.equal(created.status, 201, JSON.stringify(created.data));
  trackCustomer(created.data.id);
  assert.equal(created.data.erp_customer_id, "10779");
  assert.equal(created.data.customer_tier, "bronze");
  const { rows: clog } = await pool.query("SELECT old_code, new_code, source, changed_by FROM customer_erp_code_log WHERE customer_id = $1", [created.data.id]);
  assert.deepEqual(clog, [{ old_code: null, new_code: "10779", source: "create", changed_by: rep.id }]);
});

test("an order for a customer without a code is a draft; giving the code with Submit submits it; the code is logged against the order", async () => {
  const { rep, director } = U;
  const customer = await createCustomer({ created_by: rep.id });
  const product = await createProduct({ unit_price_amd: 1200 });
  const draft = await order(C.rep, customer.id, product.id);
  assert.equal(draft.status, "draft", "the draft rule of orders.js stays");

  const noCode = await apiRequest(`/api/orders/${draft.id}/submit`, { method: "POST", cookie: C.rep });
  assert.equal(noCode.status, 400);
  assert.equal(noCode.data.code, "erp_id_required");

  // a taken code: 409 with a fresh suggestion, the draft stays a draft (it used to be a database error)
  await createCustomer({ created_by: director.id, erp_customer_id: "10555" });
  const taken = await apiRequest(`/api/orders/${draft.id}/submit`, { method: "POST", cookie: C.rep, body: { erp_customer_id: "10555" } });
  assert.equal(taken.status, 409);
  assert.equal(taken.data.code, "erp_id_taken");
  assert.match(taken.data.suggestion, /^[0-9]{5}$/);
  assert.equal((await pool.query("SELECT status FROM orders WHERE id = $1", [draft.id])).rows[0].status, "draft");

  const suggestion = taken.data.suggestion;
  const submitted = await apiRequest(`/api/orders/${draft.id}/submit`, { method: "POST", cookie: C.rep, body: { erp_customer_id: suggestion, suggested: suggestion } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  assert.equal(submitted.data.status, "submitted");
  assert.equal(submitted.data.erp_customer_id, suggestion, "the answer names the code the server saved (L4b)");
  const { rows: log } = await pool.query("SELECT new_code, source, order_id, suggested FROM customer_erp_code_log WHERE customer_id = $1", [customer.id]);
  assert.deepEqual(log, [{ new_code: suggestion, source: "order", order_id: draft.id, suggested: suggestion }]);

  const confirmed = await apiRequest(`/api/orders/${draft.id}`, { method: "PATCH", cookie: C.director, body: { status: "confirmed" } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
});

test("L3: the accountant gives the code: every waiting draft goes (over the limit -> credit pending, never self-approved); out of stock stays with why; the office is told once a day (active people only)", async () => {
  const { rep, otherRep, accountant } = U;
  // a customer the rep did not create: the rep may not give it a code ("the office will give it one")
  const customer = await createCustomer({ created_by: otherRep.id, assigned_manager_id: rep.id });
  await pool.query("UPDATE customers SET credit_limit_amd = 1000 WHERE id = $1", [customer.id]);
  const inStock = await createProduct({ unit_price_amd: 800 });
  const gone = await createProduct({ unit_price_amd: 800 });
  await pool.query("UPDATE products SET stock_qty = 50 WHERE id = $1", [inStock.id]);
  await pool.query("UPDATE products SET stock_qty = 5 WHERE id = $1", [gone.id]);
  // a paused accountant is not told
  const paused = await createUser("accountant");
  await pool.query("UPDATE users SET status = 'paused' WHERE id = $1", [paused.id]);
  const a = await order(C.rep, customer.id, inStock.id);
  const b = await orderBeforeMove(customer.id, gone.id);
  const a2 = await orderBeforeMove(customer.id, inStock.id); // otherRep's: 800 more = over the 1000 limit when it goes
  assert.deepEqual([a.status, b.status, a2.status], ["draft", "draft", "draft"]);
  // a draft that was submitted once and sent back, and one with a draft reason, are not "waiting for the code"
  const c = await order(C.rep, customer.id, inStock.id);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, 'draft', 'submitted', 'Submitted', $2), ($1, 'submitted', 'draft', 'Rejected', $2)", [c.id, rep.id]);
  const r = await order(C.rep, customer.id, inStock.id);
  await pool.query("UPDATE orders SET draft_reason = 'Customer asked to wait' WHERE id = $1", [r.id]);
  await pool.query("UPDATE products SET stock_qty = 0 WHERE id = $1", [gone.id]); // b's product ran out meanwhile

  await new Promise((res) => setTimeout(res, 300)); // the notification is sent after the answer
  const { rows: told } = await pool.query("SELECT user_id, count(*)::int AS n FROM notifications WHERE type = 'erp_code_needed' AND url = $1 GROUP BY user_id", [`/#/customers/${customer.id}`]);
  assert.equal(told.find((t) => t.user_id === accountant.id)?.n, 1, "the accountant is told once, not once per draft");
  assert.ok(!told.some((t) => t.user_id === rep.id), "the rep who cannot give a code is not told");
  assert.ok(!told.some((t) => t.user_id === paused.id), "a paused person is not told");

  const given = await give(C.accountant, customer.id, { erp_customer_id: "10601" });
  assert.equal(given.status, 200, JSON.stringify(given.data));
  const byId = Object.fromEntries(given.data.submitted_drafts.map((d) => [d.id, d]));
  assert.deepEqual(Object.keys(byId).map(Number).sort((x, y) => x - y), [a.id, b.id, a2.id].sort((x, y) => x - y), "only the drafts that waited for the code");
  assert.equal(byId[a.id].submitted, true);
  assert.equal(byId[a.id].credit_status, "not_required");
  assert.equal(byId[a2.id].submitted, true, "the accountant may submit others' drafts by hand, so this one goes too");
  assert.equal(byId[a2.id].credit_status, "pending", "over the limit: the credit queue, not approved by the giver");
  assert.equal(byId[a2.id].approval_status, "not_required");
  assert.equal(byId[b.id].submitted, false);
  assert.equal(byId[b.id].code, "out_of_stock");
  const { rows: st } = await pool.query("SELECT id, status, credit_status FROM orders WHERE id = ANY($1) ORDER BY id", [[a.id, b.id, a2.id, c.id, r.id]]);
  assert.deepEqual(st.map((x) => x.status), ["submitted", "draft", "submitted", "draft", "draft"]);
  const { rows: [h] } = await pool.query("SELECT changed_by FROM order_status_history WHERE order_id = $1 AND new_status = 'submitted'", [a2.id]);
  assert.equal(h.changed_by, accountant.id, "the history keeps who pressed it");
  // attribution: the placer is told theirs went, and the order notification names the placer and the giver
  await new Promise((res) => setTimeout(res, 300));
  const { rows: placerNote } = await pool.query("SELECT body FROM notifications WHERE user_id = $1 AND type = 'order_status_changed' AND url = $2", [otherRep.id, `/#/orders?open=${a2.id}`]);
  assert.equal(placerNote.length, 1);
  const { rows: placed } = await pool.query("SELECT body FROM notifications WHERE type = 'order_placed' AND url = $1 LIMIT 1", [`/#/orders?open=${a2.id}`]);
  assert.match(placed[0].body, new RegExp(`${otherRep.name}.*${accountant.name}`));

  // a customer whose drafts are by someone who MAY give a code: nobody is told
  const ownCustomer = await createCustomer({ created_by: rep.id });
  await order(C.rep, ownCustomer.id, inStock.id);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM notifications WHERE type = 'erp_code_needed' AND url = $1", [`/#/customers/${ownCustomer.id}`])).rows[0].n, 0);
});

test("X3b-final 1: the CEO gives a code: a rep's draft is NOT submitted (the CEO could not submit it by hand) and the rep is told", async () => {
  const { rep, otherRep } = U;
  const customer = await createCustomer({ created_by: otherRep.id, assigned_manager_id: otherRep.id });
  const product = await createProduct({ unit_price_amd: 700 });
  const d = await orderBeforeMove(customer.id, product.id);
  const given = await give(C.ceo, customer.id, { erp_customer_id: "10602" });
  assert.equal(given.status, 200, JSON.stringify(given.data));
  assert.equal(given.data.erp_customer_id, "10602", "the code itself is given");
  assert.deepEqual(given.data.submitted_drafts.map((x) => [x.id, x.submitted, x.waiting_for_placer]), [[d.id, false, true]]);
  assert.equal((await pool.query("SELECT status FROM orders WHERE id = $1", [d.id])).rows[0].status, "draft");
  await new Promise((res) => setTimeout(res, 300));
  const { rows } = await pool.query("SELECT body FROM notifications WHERE user_id = $1 AND type = 'order_status_changed' AND url = $2", [otherRep.id, `/#/orders?open=${d.id}`]);
  assert.equal(rows.length, 1, "rep2 is told the customer now has a code");
  assert.match(rows[0].body, /10602/);
  assert.ok(rep.id); // (the other rep is not involved)
  // the placer can now submit it by hand
  const sub = await apiRequest(`/api/orders/${d.id}/submit`, { method: "POST", cookie: C.otherRep });
  assert.equal(sub.status, 200, JSON.stringify(sub.data));
});

test("X3b-final 1: a rep giving the code at their own Submit sends only their own other drafts", async () => {
  const { rep, otherRep } = U;
  const customer = await createCustomer({ created_by: rep.id });
  const product = await createProduct({ unit_price_amd: 600 });
  const first = await order(C.rep, customer.id, product.id);
  const second = await order(C.rep, customer.id, product.id);
  const theirs = await orderBeforeMove(customer.id, product.id);
  const res = await apiRequest(`/api/orders/${first.id}/submit`, { method: "POST", cookie: C.rep, body: { erp_customer_id: "10603" } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const byId = Object.fromEntries(res.data.other_drafts.map((x) => [x.id, x]));
  assert.equal(byId[second.id].submitted, true);
  assert.equal(byId[theirs.id].submitted, false);
  assert.equal(byId[theirs.id].waiting_for_placer, true);
  const { rows } = await pool.query("SELECT id, status FROM orders WHERE id = ANY($1) ORDER BY id", [[first.id, second.id, theirs.id]]);
  assert.deepEqual(rows.map((x) => x.status), ["submitted", "submitted", "draft"]);
  assert.ok(otherRep.id);
});

test("X3b-final 5: a draft whose submit fails is reported submitted:false; the code is still given", async () => {
  const customer = await createCustomer({ created_by: U.rep.id });
  const product = await createProduct({ unit_price_amd: 500 });
  const d = await order(C.rep, customer.id, product.id);
  // a made-up database failure on this one order's submit
  await pool.query(`CREATE OR REPLACE FUNCTION x3b_fail_submit() RETURNS trigger AS $$ BEGIN
    IF NEW.id = ${Number(d.id)} AND NEW.status = 'submitted' THEN RAISE EXCEPTION 'made-up failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await pool.query("CREATE TRIGGER x3b_fail_submit BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION x3b_fail_submit()");
  try {
    const given = await give(C.accountant, customer.id, { erp_customer_id: "10604" });
    assert.equal(given.status, 200, JSON.stringify(given.data));
    assert.equal(given.data.erp_customer_id, "10604");
    assert.deepEqual(given.data.submitted_drafts.map((x) => [x.id, x.submitted, x.code]), [[d.id, false, "submit_failed"]]);
  } finally {
    await pool.query("DROP TRIGGER IF EXISTS x3b_fail_submit ON orders");
    await pool.query("DROP FUNCTION IF EXISTS x3b_fail_submit()");
  }
});

test("X3b-final 2: Account settings (PATCH) setting a first code: other-channel confirm (logged) and the waiting drafts go under the same rights", async () => {
  const { rep } = U;
  const customer = await createCustomer({ created_by: rep.id, sales_channel: "retail" });
  const product = await createProduct({ unit_price_amd: 400 });
  const d = await order(C.rep, customer.id, product.id);
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, assigned_sales_rep) VALUES ('x3b-patch-oc', 'OTHER-CH')");
  const patch = (body) => apiRequest(`/api/customers/${customer.id}`, { method: "PATCH", cookie: C.rep, body });
  const warn = await patch({ erp_customer_id: "x3b-patch-oc" });
  assert.equal(warn.status, 409);
  assert.equal(warn.data.code, "erp_id_other_channel");
  const ok = await patch({ erp_customer_id: "x3b-patch-oc", confirm_other_channel: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(ok.data.submitted_drafts.map((x) => [x.id, x.submitted]), [[d.id, true]]);
  const { rows: [log] } = await pool.query("SELECT new_code, source, other_channel FROM customer_erp_code_log WHERE customer_id = $1", [customer.id]);
  assert.deepEqual(log, { new_code: "x3b-patch-oc", source: "customer_edit", other_channel: "OTHER-CH" });
});

test("X3b-final 2: an approved edit request with an ERP code: checked, logged, and a first code sends the approver's waiting drafts", async () => {
  const { rep, director } = U;
  const customer = await createCustomer({ created_by: U.otherRep.id, assigned_manager_id: rep.id });
  const product = await createProduct({ unit_price_amd: 300 });
  const d = await order(C.director, customer.id, product.id); // the director's own draft
  const theirs = await order(C.rep, customer.id, product.id);
  // a bad code is refused when proposed
  const bad = await apiRequest("/api/edit-requests", { method: "POST", cookie: C.rep, body: { customer_id: customer.id, changes: { erp_customer_id: "12" } } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "erp_id_format");
  // a request made before the check (old row) is refused at approval, nothing saved
  const { rows: [old] } = await pool.query(
    "INSERT INTO customer_edit_requests (customer_id, requested_by, changes) VALUES ($1, $2, $3) RETURNING id",
    [customer.id, rep.id, JSON.stringify({ erp_customer_id: "ABC" })]
  );
  const refused = await apiRequest(`/api/edit-requests/${old.id}`, { method: "PATCH", cookie: C.director, body: { action: "approve" } });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, "erp_id_format");
  assert.equal((await pool.query("SELECT status FROM customer_edit_requests WHERE id = $1", [old.id])).rows[0].status, "pending");
  await pool.query("DELETE FROM customer_edit_requests WHERE id = $1", [old.id]);

  const proposed = await apiRequest("/api/edit-requests", { method: "POST", cookie: C.rep, body: { customer_id: customer.id, changes: { erp_customer_id: " 10605 " } } });
  assert.equal(proposed.status, 201, JSON.stringify(proposed.data));
  const approved = await apiRequest(`/api/edit-requests/${proposed.data.id}`, { method: "PATCH", cookie: C.director, body: { action: "approve" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal((await pool.query("SELECT erp_customer_id FROM customers WHERE id = $1", [customer.id])).rows[0].erp_customer_id, "10605");
  const byId = Object.fromEntries(approved.data.submitted_drafts.map((x) => [x.id, x]));
  assert.equal(byId[d.id].submitted, true, "the approver's own draft goes");
  assert.equal(byId[theirs.id].waiting_for_placer, true, "a director may not submit the rep's draft by hand: it waits for the rep");
  const { rows: [log] } = await pool.query("SELECT old_code, new_code, source, changed_by FROM customer_erp_code_log WHERE customer_id = $1", [customer.id]);
  assert.deepEqual(log, { old_code: null, new_code: "10605", source: "customer_edit", changed_by: director.id });
});

test("L6: an Excel customer of another channel needs a confirmed 'link anyway'", async () => {
  const customer = await createCustomer({ created_by: U.admin.id, sales_channel: "retail" });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, assigned_sales_rep) VALUES ('x3b-oc', 'OTHER-CH'), ('x3b-same', 'retail')");
  const warn = await give(C.admin, customer.id, { erp_customer_id: "x3b-oc" });
  assert.equal(warn.status, 409);
  assert.equal(warn.data.code, "erp_id_other_channel");
  assert.equal(warn.data.channel, "OTHER-CH");
  const linked = await give(C.admin, customer.id, { erp_customer_id: "x3b-oc", confirm_other_channel: true });
  assert.equal(linked.status, 200, "the right to link stays");
  const { rows: [l6] } = await pool.query("SELECT other_channel FROM customer_erp_code_log WHERE customer_id = $1", [customer.id]);
  assert.equal(l6.other_channel, "OTHER-CH", "a confirmed cross-channel link is logged with the Excel customer's channel");
  const sameCh = await createCustomer({ created_by: U.admin.id, sales_channel: "retail" });
  assert.equal((await give(C.admin, sameCh.id, { erp_customer_id: "x3b-same" })).status, 200, "the same channel needs no confirm");
});

test("confirm without a code: 409 erp_id_required (each order of a bulk confirm too); with the code given: confirmed", async () => {
  const { rep } = U;
  const customer = await createCustomer({ created_by: rep.id, erp_customer_id: "10620" });
  const product = await createProduct({ unit_price_amd: 900 });
  const a = await order(C.rep, customer.id, product.id);
  const b = await order(C.rep, customer.id, product.id);
  assert.equal(a.status, "submitted");
  await pool.query("UPDATE customers SET erp_customer_id = NULL WHERE id = $1", [customer.id]);

  for (const o of [a, b]) {
    const res = await apiRequest(`/api/orders/${o.id}`, { method: "PATCH", cookie: o === a ? C.director : C.accountant, body: { status: "confirmed" } });
    assert.equal(res.status, 409);
    assert.equal(res.data.code, "erp_id_required");
    assert.ok(res.data.error, "an old phone still gets its English text");
  }
  const { rows: st } = await pool.query("SELECT status FROM orders WHERE id = ANY($1) ORDER BY id", [[a.id, b.id]]);
  assert.deepEqual(st.map((r) => r.status), ["submitted", "submitted"]);

  const given = await give(C.accountant, customer.id, { erp_customer_id: "10621", order_id: a.id, source: "order" });
  assert.equal(given.status, 200, JSON.stringify(given.data));
  for (const o of [a, b]) {
    const res = await apiRequest(`/api/orders/${o.id}`, { method: "PATCH", cookie: C.director, body: { status: "confirmed" } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  }
  const { rows: [l] } = await pool.query("SELECT source, order_id FROM customer_erp_code_log WHERE customer_id = $1", [customer.id]);
  assert.deepEqual(l, { source: "order", order_id: a.id });
});

test("the customer card says when a customer with an order has no code", async () => {
  const customer = await createCustomer({ created_by: U.rep.id });
  const product = await createProduct();
  let card = await apiRequest(`/api/customers/${customer.id}`, { cookie: C.rep });
  assert.equal(card.data.needs_erp_code, false, "a prospect without orders needs no code yet");
  await order(C.rep, customer.id, product.id);
  card = await apiRequest(`/api/customers/${customer.id}`, { cookie: C.rep });
  assert.equal(card.data.needs_erp_code, true);
});
