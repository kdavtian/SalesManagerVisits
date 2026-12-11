// The customer card says what its sheets say (owner, 2026-12-11, customer 10399): the "last payment" is the newest row of the
// "Payments received" sheet (the Excel cashflow copy), never a sum of the Cashflow module's ledger, where a hand-typed or bank row can
// repeat an Excel one; and the app's orders that the Excel does not have yet reach the card (app_orders_not_in_excel).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder, trackPayment } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const ERP = `ICF${Date.now().toString(36)}`;
let admin, rep, cookie, customer, accountId;

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  cookie = await loginAs(admin.email);
  customer = await createCustomer({ created_by: rep.id, erp_customer_id: ERP });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, synced_at) VALUES ($1, 'x', 0, now())", [ERP]);
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, '2026-10-01', 930000), ($1, '2026-12-01', 500000)", [ERP]);
  // the Cashflow ledger holds the same 1 Dec payment twice (the Excel row and a hand-typed one)
  accountId = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`ITEST CF ${Date.now()}`])).rows[0].id;
  const oil = (await pool.query("SELECT id FROM cash_categories WHERE name = 'Oil order'")).rows[0].id;
  for (const origin of ["excel", "manual"]) {
    await pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, account_id, category_id, erp_customer_id, origin) VALUES ('2026-12-01', 500000, 500000, $1, $2, $3, $4)", [accountId, oil, ERP, origin]);
  }
});
test.after(async () => {
  await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [accountId]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [accountId]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = $1", [ERP]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [ERP]);
  await cleanupAll();
  await stopTestServer();
});

test("the last payment is the sheet's newest row (500,000), not the ledger's day sum (1,000,000)", async () => {
  const card = await apiRequest(`/api/customers/${customer.id}`, { cookie });
  assert.equal(card.status, 200);
  assert.deepEqual(card.data.last_payment, { date: "2026-12-01", amount_amd: 500000 });
  const sheet = await apiRequest(`/api/customers/${customer.id}/payments-received`, { cookie });
  assert.equal(sheet.data.rows[0].amount_amd, card.data.last_payment.amount_amd);
});

test("a payment recorded in the app after the Excel's newest line is the last payment until the Excel has it", async () => {
  trackPayment(
    (await pool.query(
      `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
       VALUES ($1, 'x', 70000, '2026-12-05T10:00:00+04:00', $2, 'Rep', 'pending', $2, $2) RETURNING id`,
      [customer.id, rep.id]
    )).rows[0].id
  );
  let card = await apiRequest(`/api/customers/${customer.id}`, { cookie });
  assert.deepEqual(card.data.last_payment, { date: "2026-12-05", amount_amd: 70000 });
  // an earlier payment of the same day recorded afterwards (a higher id) does not take its place (Codex review of #773)
  trackPayment(
    (await pool.query(
      `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
       VALUES ($1, 'x', 15000, '2026-12-05T08:00:00+04:00', $2, 'Rep', 'pending', $2, $2) RETURNING id`,
      [customer.id, rep.id]
    )).rows[0].id
  );
  card = await apiRequest(`/api/customers/${customer.id}`, { cookie });
  assert.deepEqual(card.data.last_payment, { date: "2026-12-05", amount_amd: 70000 });
  const sheet = await apiRequest(`/api/customers/${customer.id}/payments-received`, { cookie });
  assert.equal(sheet.data.rows[0].amount_amd, 70000);
});

test("app orders the Excel does not have yet reach the card; drafts, recorded and linked ones do not", async () => {
  const add = async (status, extra = "") =>
    trackOrder((await pool.query(`INSERT INTO orders (customer_id, user_id, status, total_amd, order_code${extra ? ", erp_matched_order_id" : ""}) VALUES ($1, $2, $3, 480000, $4${extra ? ", $5" : ""}) RETURNING id`, [customer.id, rep.id, status, `CF-${status}-${ERP}${extra}`, ...(extra ? [extra] : [])])).rows[0].id);
  const packed = await add("packed_stock_out");
  await add("draft");
  await add("recorded");
  await add("delivered", "X-1");
  const card = await apiRequest(`/api/customers/${customer.id}`, { cookie });
  assert.deepEqual(card.data.app_orders_not_in_excel.map((o) => [o.id, o.status, o.total_amd]), [[packed, "packed_stock_out", 480000]]);
  // a rep who does not own the customer sees none of it (like the debt)
  const other = await createUser("sales_manager");
  const theirs = await apiRequest(`/api/customers/${customer.id}`, { cookie: await loginAs(other.email) });
  assert.deepEqual(theirs.data.app_orders_not_in_excel ?? [], []);
});
