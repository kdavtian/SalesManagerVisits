// Plan step X2 (owner decisions 2026-12-24): pay and commission once the Excel stopped, and the automatic Cashflow row of a rep's payment.
//   sales     = the Excel's lines up to its last order day + RECORDED app orders on their delivery day, returns in the return's month;
//   collected = the Cashflow "Oil order" rows only; a rep's payment writes its own row when it is approved (paymentCashRow.js).
// Made-up data only. Runs alone (isolated-tests.txt): it sets the one company-wide "Excel stopped" setting.
import test from "node:test";
import assert from "node:assert/strict";
import { pendingRows } from "../../src/reports/teamActuals.js";
import { readFileSync } from "node:fs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder, trackPayment, trackHandoff } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { MIGRATIONS_DIR } from "../../src/shared/paths.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { commissionSegmentsOf, commissionPartsOf } from "../../src/money/payroll.js";
import { unrecordOrder, recordOrder } from "../../src/orders/orderRecord.js";
import { confirmHandoffInTx } from "../../src/money/handoffConfirm.js";
import { ensurePaymentCashRow } from "../../src/money/paymentCashRow.js";
import { purgeUser } from "../../src/team/userPurge.js";
import { changeCash } from "../../src/money/purchaseCashLink.js";
import { CashRowRefused } from "../../src/money/cashEntryStore.js";
import { IN_EXCEL_SQL, EXCEL_MISSING_SQL } from "../../src/money/paymentExcelMatch.js";
import { liveAdjustments } from "../../src/money/liveDebt.js";
import { voidPayment } from "../../src/money/payments2/service.js";
import { refreshChannelRules, cashSourceOf } from "../../src/shared/salesChannelRules.js";

const stamp = Date.now().toString(36).slice(-6);
const CH_A = `X2A${stamp}`;
const CH_B = `X2B${stamp}`;
const DESK_A = `X2 Desk ${stamp}`;
const STOP_AT = "2026-12-11T06:00:00Z"; // 10:00 Yerevan
const LAST_DAY = "2026-12-09";
const DEC = "2026-12";
const JAN = "2027-01";
// replaying migration 267 on a database that has 278: its form of the function would stand next to the newer one
const DROP_NEWER = "DROP FUNCTION IF EXISTS payment_cash_row_ensure(INTEGER, INTEGER, BOOLEAN, BOOLEAN);";
const noon = (day) => `${day}T12:00:00+04:00`;

const users = {};
const cookies = {};
const cust = {};
const staff = {};
let oilCat;
let deskA;
let settingsBefore;
let seq = 0;

async function setStopped(on) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $1 WHERE id = 1", [STOP_AT, LAST_DAY]);
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
}

// an order delivered on `day` (noon, Yerevan), recorded unless told otherwise
async function order(customer, day, total, { status = "recorded", link = null, replaces = null } = {}) {
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, recorded, total_amd, order_code, updated_at, created_at, erp_matched_order_id, replacement_for_return_id)
     VALUES ($1, $2, $3, $3 = 'recorded', $4, $5, $6::timestamptz + interval '1 hour', $6::timestamptz - interval '1 day', $7, $8) RETURNING id`,
    [customer.id, users.rep.id, status, total, `X2-${stamp}-${(seq += 1)}`, noon(day), link, replaces]
  );
  trackOrder(o.id);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'on_the_way', 'delivered', $2)", [o.id, noon(day)]);
  if (status === "recorded") await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'delivered', 'recorded', $2::timestamptz + interval '1 day')", [o.id, noon(day)]);
  return o.id;
}
async function returnOf(orderId, customer, day, credit) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO order_returns (order_id, customer_id, kind, status, reason, order_status_at_request, credit_amd, requested_at, decided_at)
     VALUES ($1, $2, 'return', 'approved', 'other', 'recorded', $3, $4, $4) RETURNING id`,
    [orderId, customer.id, credit, noon(day)]
  );
  return r.id;
}
async function payment(customer, day, amount, { holder = null, status = "pending", createdBy = null } = {}) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by,
                           current_holder_id, erp_customer_id_snapshot, sales_channel)
     VALUES ($1, $2, $3, $4, $5, 'X2 Rep', $6, $7, $8, $9, $10) RETURNING id`,
    [customer.id, customer.name, amount, noon(day), users.rep.id, status, createdBy ?? users.rep.id, holder ?? users.rep.id, customer.erp_customer_id, customer.sales_channel]
  );
  trackPayment(p.id);
  return p.id;
}
// the Cashflow rows that record a payment (payment_cash_links), with the part of each
const rowsOf = async (paymentId) => (await pool.query(
  `SELECT e.id, e.origin, e.entry_date::text AS day, e.amount_amd::float8 AS amount, e.sales_rep, e.account_id, e.customer_id, e.info, l.how, l.amount_amd::float8 AS part
     FROM payment_cash_links l JOIN cash_entries e ON e.id = l.cash_entry_id WHERE l.payment_id = $1 ORDER BY e.id`, [paymentId])).rows;
// her own "Oil order" row, typed now (created_at = now, i.e. after any payment made before it in the test)
async function ownRow(customer, day, amount, { byCustomerId = false, createdAt = null } = {}) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, customer_id, origin, created_by, created_at)
     VALUES ($1, $2, 'AMD', $2, $3, $4, $5, 'manual', $6, COALESCE($7::timestamptz, now())) RETURNING id`,
    [day, amount, oilCat, byCustomerId ? null : customer.erp_customer_id, byCustomerId ? customer.id : null, users.accountant.id, createdAt]
  );
  return r.id;
}
let custSeq = 0;
async function newCustomer(erp = true) {
  custSeq += 1;
  const c = await createCustomer({ created_by: users.rep.id, sales_channel: CH_A, ...(erp ? { erp_customer_id: `X2N${custSeq}${stamp}` } : {}) });
  cust[`n${custSeq}`] = c;
  return c;
}
const approveAs = (role, id) => apiRequest(`/api/payments/${id}/approve`, { method: "POST", cookie: cookies[role] });
const debtPaid = async (c) => (await liveAdjustments(pool, [c.id])).get(c.id)?.payments_amd ?? 0;
const base = async (s, month) => (await commissionSegmentsOf(s, month, null, pool)).reduce((n, g) => n + g.base, 0);
async function staffMember(name, basis, { channel = null, client = null } = {}) {
  const { rows: [s] } = await pool.query(
    `INSERT INTO staff_members (name, position, kind, commission_basis, commission_pct, start_date)
     VALUES ($1, $1, 'rep', $2, 1, '2026-01-01') RETURNING *, start_date::text AS start_date, commission_pct::float8 AS commission_pct`,
    [`${name} ${stamp}`, basis]
  );
  if (channel) await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2026-01-01')", [s.id, channel]);
  if (client) await pool.query("INSERT INTO staff_assignments (staff_id, erp_customer_id, from_date) VALUES ($1, $2, '2026-01-01')", [s.id, client]);
  return s;
}

test.before(async () => {
  await startTestServer();
  settingsBefore = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  for (const role of ["admin", "ceo", "accountant", "sales_manager"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
  users.rep = users.sales_manager;
  await pool.query("INSERT INTO sales_channels (code, name, cash_source) VALUES ($1, $1, $2), ($3, $3, NULL)", [CH_A, DESK_A, CH_B]);
  await refreshChannelRules(pool);
  deskA = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [DESK_A])).rows[0].id;
  oilCat = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order'")).rows[0]?.id
    ?? (await pool.query("INSERT INTO cash_categories (name, kind) VALUES ('Oil order', 'income') RETURNING id")).rows[0].id;
  // customers: 1 (ERP, channel A), 2 (no ERP, channel A), 3 (moves A -> B on 20 Dec), 4 (given by name to rep C), 5 (ERP, A: live debt)
  cust.c1 = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X2E1${stamp}`, sales_channel: CH_A });
  cust.c2 = await createCustomer({ created_by: users.rep.id, sales_channel: CH_A });
  cust.c3 = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X2E3${stamp}`, sales_channel: CH_A });
  cust.c4 = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X2E4${stamp}`, sales_channel: CH_A });
  cust.c5 = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X2E5${stamp}`, sales_channel: CH_A });
  cust.c6 = await createCustomer({ created_by: users.rep.id, sales_channel: CH_A }); // no ERP id: live debt
  await pool.query("SELECT customer_channel_set($1, $2, '2026-12-20', 'X2 test', NULL)", [cust.c3.id, CH_B]);
  // the internal stock account: never a sale
  cust.stock = (await pool.query("SELECT * FROM customers WHERE erp_customer_id = '10000'")).rows[0] ?? (await createCustomer({ created_by: users.rep.id, erp_customer_id: "10000", sales_channel: CH_A }));
  staff.A = await staffMember("X2 Rep A", "sales", { channel: CH_A });
  staff.B = await staffMember("X2 Rep B", "sales", { channel: CH_B });
  staff.C = await staffMember("X2 Rep C", "sales", { client: cust.c4.erp_customer_id });
  staff.AC = { ...staff.A, commission_basis: "collected" }; // the same rep, paid on money collected
});

test.after(async () => {
  await pool.query("DELETE FROM cash_sheets WHERE rep_id = $1", [users.rep.id]).catch(() => {});
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [
    settingsBefore.excel_stopped_at, settingsBefore.excel_last_order_day, settingsBefore.excel_stopped_set_at,
  ]);
  forgetExcelStopped();
  await pool.query("DELETE FROM payment_cash_checks");
  await pool.query("DELETE FROM cash_entries WHERE customer_id = ANY($1) OR btrim(erp_customer_id) = ANY($2)", [
    Object.values(cust).map((c) => c.id), Object.values(cust).map((c) => c.erp_customer_id).filter((e) => e && e !== "10000"),
  ]);
  await cleanupAll();
  await stopTestServer();
  await pool.end();
});

test("sales: Excel lines up to the last day, recorded app orders on their delivery day, returns in their own month", async () => {
  // the Excel: one line before its last day, one stray line after it (never counted once stopped)
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd, sales_rep) VALUES ($1, $2, '2026-12-05', 50000, $3), ($1, $4, '2026-12-15', 9999, $3)", [
    cust.c1.erp_customer_id, `X2-XL1-${stamp}`, CH_A, `X2-XL2-${stamp}`,
  ]);
  // live: exactly the Excel lines, as before X2
  await setStopped(false);
  const liveA = await base(staff.A, DEC);
  const { rows: [old] } = await pool.query(
    `SELECT COALESCE(SUM(l.revenue_amd), 0)::float8 AS s FROM erp_order_lines l
      WHERE l.erp_customer_id <> '10000' AND l.order_date BETWEEN '2026-12-01' AND '2026-12-31' AND lower(trim(l.sales_rep)) = lower($1)`,
    [CH_A]
  );
  assert.equal(liveA, old.s, "Excel live: the same number as the old query");
  assert.equal(liveA, 59999);

  const o1 = await order(cust.c1, "2026-12-15", 100000);
  await order(cust.c1, "2026-12-16", 7000, { status: "delivered" }); // delivered, not recorded: not yet
  const o3 = await order(cust.c1, "2026-12-14", 11000, { link: `X2-XL1-${stamp}` }); // held by the Excel
  await order(cust.c1, "2026-12-14", 12000, { link: `excel-stop-${stamp}` }); // "Already in Excel"
  await order(cust.c2, "2026-12-17", 30000); // no ERP id: by channel
  await order(cust.c3, "2026-12-22", 40000); // after the move: rep B
  await order(cust.c3, "2026-12-19", 1000); // before the move: rep A
  await order(cust.c4, "2026-12-18", 20000); // given by name to rep C
  await order(cust.stock, "2026-12-18", 77000); // internal stock: never
  const o0 = await order(cust.c1, "2026-12-08", 3000); // delivered before the Excel's last day, nothing like it in the Excel: a sale, as on the Sales screen
  const oNot = await order(cust.c1, "2026-12-06", 4000); // ... but answered "Not in Excel" on the review card: counts on its day
  await pool.query("INSERT INTO excel_stop_reviews (order_id, decision) VALUES ($1, 'in_excel'), ($1, 'not_in_excel')", [oNot]);
  const o8 = await order(cust.c1, "2026-12-28", 60000);
  const r8 = await returnOf(o8, cust.c1, "2027-01-05", 10000); // the return comes off January
  await order(cust.c1, "2027-01-06", 12000, { replaces: r8 }); // a replacement for an app order's return: counts
  const r3 = await returnOf(o3, cust.c1, "2027-01-07", 5000); // a return decided after the stop on the Excel's order: comes off January too
  await order(cust.c1, "2027-01-08", 5000, { replaces: r3 }); // ... so its replacement counts
  await returnOf(o0, cust.c1, "2027-01-09", 1000); // a return on an order of the Excel's days, decided after the stop: off January
  // live: still only the Excel
  assert.equal(await base(staff.A, DEC), 59999, "nothing moves while the Excel is live");

  await setStopped(true);
  assert.equal(await base(staff.A, DEC), 50000 + 100000 + 30000 + 1000 + 60000 + 4000 + 3000, "December, rep A");
  assert.equal(await base(staff.A, JAN), -10000 + 12000 - 5000 + 5000 - 1000, "January, rep A: the returns in their month, the replacements");
  assert.equal(await base(staff.B, DEC), 40000, "rep B: the customer moved to B on the 20th");
  assert.equal(await base(staff.C, DEC), 20000, "rep C: the client given by name");
  const parts = await commissionPartsOf(staff.A, DEC, pool, null);
  assert.deepEqual(parts.map((p) => [p.channel, p.amd]), [[CH_A, 248000]], "the % line by channel adds up");

  // taken back to delivered: out; recorded again: back (no month lock); cancelled: out
  await unrecordOrder(pool, o1, { userId: users.accountant.id });
  assert.equal(await base(staff.A, DEC), 148000);
  await recordOrder(pool, o1, { userId: users.accountant.id, reason: "X2 test" });
  assert.equal(await base(staff.A, DEC), 248000);
  await pool.query("UPDATE orders SET cancelled_at = now() WHERE id = $1", [o1]);
  assert.equal(await base(staff.A, DEC), 148000);
  await pool.query("UPDATE orders SET cancelled_at = NULL WHERE id = $1", [o1]);
});

test("pay takes the Sales screen's own matching: an order typed in the Excel too is paid once; months before December keep the recorded rule", async () => {
  await setStopped(true);
  const before = await base(staff.A, DEC);
  const NOV = "2026-11";
  const nov = await base(staff.A, NOV);
  const c = await newCustomer();
  // the same sale in both, never linked: the Excel's line is the sale
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd, sales_rep) VALUES ($1, $2, '2026-12-09', 500000, $3)", [c.erp_customer_id, `X2-TW-${stamp}`, CH_A]);
  const twin = await order(c, "2026-12-12", 500000);
  assert.equal(await base(staff.A, DEC), before + 500000, "once, not twice");
  assert.equal((await pendingRows(pool, "sales_pending", `${DEC}-01`, CH_A)).some((x) => x.id === twin), false);
  // its return comes off: the Excel's negative line will never come
  const ret = await returnOf(twin, c, "2026-12-20", 100000);
  assert.equal(await base(staff.A, DEC), before + 400000);
  // ... also returned in full (Codex on #865: such an order left the matching and was paid beside the Excel's line)
  await pool.query("UPDATE order_returns SET credit_amd = 500000 WHERE id = $1", [ret]);
  assert.equal(await base(staff.A, DEC), before);
  await pool.query("UPDATE order_returns SET decided_at = '2027-01-10 12:00+04', requested_at = '2027-01-10 12:00+04' WHERE id = $1", [ret]);
  assert.equal(await base(staff.A, DEC), before + 500000, "a January return leaves December as it was");
  await pool.query("DELETE FROM order_returns WHERE id = $1", [ret]);
  // a person says the Excel does not hold it: two sales
  await pool.query("INSERT INTO excel_stop_reviews (order_id, decision) VALUES ($1, 'not_in_excel')", [twin]);
  assert.equal(await base(staff.A, DEC), before + 1000000);
  // November is paid: a delivered order nobody recorded does not move it, whatever the review said; nor any other month
  const late = await order(c, "2026-11-27", 300000, { status: "delivered" });
  await pool.query("INSERT INTO excel_stop_reviews (order_id, decision) VALUES ($1, 'not_in_excel')", [late]);
  assert.equal(await base(staff.A, NOV), nov);
  await pool.query("UPDATE orders SET cancelled_at = now() WHERE id = ANY($1)", [[twin, late]]);
  await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [`X2-TW-${stamp}`]);
  assert.equal(await base(staff.A, DEC), before);
});

test("returns, matches and replacements: a month already paid never moves, a return follows its order (review 2026-12-28)", async () => {
  await setStopped(true);
  const start = await base(staff.A, DEC);
  const jan = await base(staff.A, JAN);
  const line = (c, id, day, amd) => pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd, sales_rep) VALUES ($1, $2, $3, $4, $5)", [c.erp_customer_id, `X2-RM-${id}-${stamp}`, day, amd, CH_A]);
  // one app order typed as two Excel orders; one typed with another amount: the Excel's lines are the sales
  const two = await newCustomer();
  await line(two, "a", "2026-12-08", 300000);
  await line(two, "b", "2026-12-09", 200000);
  const o2 = await order(two, "2026-12-10", 500000);
  const near = await newCustomer();
  await line(near, "c", "2026-12-09", 500000);
  const o3 = await order(near, "2026-12-10", 480000);
  assert.equal(await base(staff.A, DEC), start + 1000000);
  await returnOf(o2, two, "2027-01-12", 50000); // a part comes back
  await returnOf(o3, near, "2027-01-12", 480000); // all of it comes back
  assert.equal(await base(staff.A, DEC), start + 1000000, "December stays matched after January's returns");
  assert.equal(await base(staff.A, JAN), jan - 530000);

  // delivered 5 December, not recorded, nothing like it in the Excel: not counted, and neither is its return
  const c = await newCustomer();
  const o5 = await order(c, "2026-12-05", 100000, { status: "delivered" });
  await returnOf(o5, c, "2026-12-20", 30000);
  assert.equal(await base(staff.A, DEC), start + 1000000);
  await recordOrder(pool, o5, { userId: users.accountant.id, reason: "X2 test" });
  assert.equal(await base(staff.A, DEC), start + 1070000, "recorded: the sale and its return");

  // the original returned in full and not recorded yet, its replacement recorded: the replacement is the sale; recording the original changes nothing
  const d = await newCustomer();
  const orig = await order(d, "2026-12-15", 50000, { status: "delivered" });
  const back = await returnOf(orig, d, "2026-12-16", 50000);
  await order(d, "2026-12-17", 50000, { replaces: back });
  assert.equal(await base(staff.A, DEC), start + 1120000);
  await recordOrder(pool, orig, { userId: users.accountant.id, reason: "X2 test" });
  assert.equal(await base(staff.A, DEC), start + 1120000);
  await pool.query("UPDATE orders SET cancelled_at = now() WHERE customer_id = ANY($1)", [[two.id, near.id, c.id, d.id]]);
  await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE $1", [`X2-RM-%-${stamp}`]);
  assert.equal(await base(staff.A, DEC), start);
});

test("cash desk: the SQL rule names the same Cashflow source as the app's channel rules", async () => {
  await refreshChannelRules(pool);
  const { rows } = await pool.query("SELECT code, payment_cash_source(code) AS src FROM sales_channels UNION ALL SELECT 'X2 unknown', payment_cash_source('X2 unknown')");
  for (const r of rows) assert.equal(r.src, cashSourceOf(r.code), r.code);
  assert.equal(rows.find((r) => r.code === CH_A).src, DESK_A);
});

test("collected: the automatic Cashflow row on every approval, once, and taken back with the payment", async () => {
  await setStopped(true);
  // 1. the accountant confirms the rep's hand-over
  const p1 = await payment(cust.c1, "2026-12-14", 50000);
  const { rows: [h] } = await pool.query(
    "INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, submitted_by) VALUES ($1, $2, 50000, $1) RETURNING *",
    [users.rep.id, users.accountant.id]
  );
  trackHandoff(h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, p1]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, p1]);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await confirmHandoffInTx(client, h, { confirmerId: users.accountant.id });
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  let rows = await rowsOf(p1);
  assert.equal(rows.length, 1, "hand-over confirm: one row");
  assert.deepEqual([rows[0].origin, rows[0].how, rows[0].day, rows[0].amount, rows[0].sales_rep, rows[0].account_id, rows[0].customer_id], ["app", "app", "2026-12-14", 50000, CH_A, deskA, cust.c1.id]);
  assert.match(rows[0].info, new RegExp(`app ${p1}$`));
  // idempotent: approving again / a retry adds nothing
  assert.equal((await ensurePaymentCashRow(pool, p1, users.accountant.id)).action, "exists");
  assert.equal((await approveAs("ceo", p1)).status, 409);
  assert.equal((await rowsOf(p1)).length, 1);

  // 2. the accountant approves cash she holds; a customer without an ERP id: by its channel
  const p2 = await payment(cust.c2, "2026-12-15", 30000, { holder: users.accountant.id });
  assert.equal((await approveAs("accountant", p2)).status, 200);
  rows = await rowsOf(p2);
  assert.deepEqual(rows.map((r) => [r.how, r.sales_rep]), [["app", CH_A]], "accountant approve: one row");

  // 3. the CEO approves; she had typed the same money herself after the payment, 2 days later: adopted, no second row
  const cAd = await newCustomer();
  const p3 = await payment(cAd, "2026-12-16", 25000);
  const own3 = await ownRow(cAd, "2026-12-18", 25000);
  assert.equal((await approveAs("ceo", p3)).status, 200);
  assert.deepEqual((await rowsOf(p3)).map((r) => [r.id, r.how]), [[own3, "adopted"]], "her own row is adopted");

  // 4. made before the stop, approved after it, not in the Excel: recorded now. One the Excel holds (cashflow line): nothing.
  const cPre = await newCustomer();
  const p4 = await payment(cPre, "2026-12-08", 8000);
  assert.equal((await approveAs("ceo", p4)).status, 200);
  assert.deepEqual((await rowsOf(p4)).map((r) => [r.how, r.day]), [["app", "2026-12-08"]]);
  const cPre2 = await newCustomer();
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, '2026-12-09', 9000)", [cPre2.erp_customer_id]);
  const p4b = await payment(cPre2, "2026-12-08", 9000);
  assert.equal((await approveAs("ceo", p4b)).status, 200);
  assert.equal((await rowsOf(p4b)).length, 0, "in the Excel already");

  // the Cashflow screen: read-only, 409 with the reason
  const r1 = (await rowsOf(p1))[0].id;
  const detail = await apiRequest(`/api/cashflow/entries/${r1}`, { cookie: cookies.accountant });
  assert.equal(detail.data.right, "none");
  assert.equal(detail.data.entry.payment_id, p1);
  const put = await apiRequest(`/api/cashflow/entries/${r1}`, { method: "PUT", cookie: cookies.accountant, body: { date: "2026-12-14", direction: "in", amount: 1, category_id: oilCat } });
  assert.equal(put.status, 409);
  assert.equal(put.data.code, "from_payment");
  assert.equal((await apiRequest(`/api/cashflow/entries/${own3}`, { method: "DELETE", cookie: cookies.admin })).data.code, "from_payment");
  const listed = await apiRequest(`/api/cashflow/entries?q=${encodeURIComponent(cust.c2.name)}`, { cookie: cookies.accountant });
  assert.ok(listed.data.entries.some((e) => e.payment_id === p2), "a customer without an ERP id is found by name, tagged with its payment");

  // return to pending: the app's row goes; approved again: back. Delete: her adopted row is only unlinked.
  assert.equal((await apiRequest(`/api/payments/${p1}/return-to-pending`, { method: "POST", cookie: cookies.admin, body: { reason: "X2 check" } })).status, 200);
  assert.equal((await pool.query("SELECT 1 FROM cash_entries WHERE id = $1", [r1])).rows.length, 0);
  assert.equal((await approveAs("ceo", p1)).status, 200);
  assert.equal((await rowsOf(p1)).length, 1);
  assert.equal((await apiRequest(`/api/payments/${p3}`, { method: "DELETE", cookie: cookies.admin, body: { reason: "X2 check" } })).status, 200);
  const kept = (await pool.query("SELECT origin, (SELECT count(*)::int FROM payment_cash_links WHERE cash_entry_id = $1) AS links FROM cash_entries WHERE id = $1", [own3])).rows[0];
  assert.deepEqual(kept, { origin: "manual", links: 0 }, "her own row stays, unlinked");
  const log = (await pool.query("SELECT note FROM cash_entry_log WHERE entry_id = $1 ORDER BY id", [own3])).rows.map((r) => r.note);
  assert.ok(log.some((n) => /Linked to app payment/.test(n ?? "")) && log.some((n) => /taken back/.test(n ?? "")), "both logged");

  // voiding only the new module's copy would leave the payment and its row standing: refused, it is taken back in Payments
  const { rows: [copy] } = await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, cash_state, collected_by, source, created_by, legacy_payment_id)
     VALUES ($1, 'x', 30000, $2, '2026-12-15', 'cash', 'collected', $3, 'bridge', $3, $4) RETURNING id`,
    [cust.c2.id, noon("2026-12-15"), users.rep.id, p2]
  );
  const voided = await voidPayment(pool, users.admin, copy.id, "X2 check");
  assert.equal(voided.status, 409);
  assert.equal(voided.code, "void_in_payments");
  assert.equal((await rowsOf(p2)).length, 1);
  await pool.query("DELETE FROM customer_payments WHERE id = $1", [copy.id]);
});

test("her rows: never a guess, never twice (cases A, B, the walk-in row, a customer without an ERP id)", async () => {
  await setStopped(true);
  // the walk-in row (review 2): her 25,000 from 13 Dec, typed before the rep's payment of 15 Dec existed -> not adopted, held
  const cW = await newCustomer();
  const walkIn = await ownRow(cW, "2026-12-13", 25000, { createdAt: "2026-12-13T15:00:00+04:00" });
  const pW = await payment(cW, "2026-12-15", 25000);
  const before = await base(staff.AC, DEC);
  assert.equal((await approveAs("ceo", pW)).status, 200);
  assert.equal((await rowsOf(pW)).length, 0, "held, nothing linked or made");
  assert.equal(await base(staff.AC, DEC), before, "pay counts her row only until she answers");
  let checks = (await apiRequest("/api/cashflow/payment-checks", { cookie: cookies.accountant })).data.checks;
  const cardW = checks.find((c) => c.id === pW);
  assert.deepEqual(cardW.rows.map((r) => r.id), [walkIn], "her candidate row is shown");
  assert.equal((await apiRequest("/api/cashflow/payment-checks", { cookie: cookies.sales_manager })).status, 403);
  // "Add a row": the walk-in money and the rep's money are two payments
  assert.equal((await apiRequest(`/api/cashflow/payment-checks/${pW}`, { method: "POST", cookie: cookies.accountant, body: { decision: "add_row" } })).status, 200);
  assert.deepEqual((await rowsOf(pW)).map((r) => r.how), ["app"]);
  assert.equal(await base(staff.AC, DEC), before + 25000);
  assert.equal(await debtPaid(cW), 50000);
  assert.equal((await apiRequest(`/api/cashflow/payment-checks/${pW}`, { method: "POST", cookie: cookies.accountant, body: { decision: "add_row" } })).status, 409, "decided once");

  // case A (backfill): payments 30,000 + 20,000, her one row of 50,000 -> both held; then "already in Cashflow" links both to her row
  const cA = await newCustomer();
  const pA1 = await payment(cA, "2026-12-14", 30000, { status: "approved" });
  const pA2 = await payment(cA, "2026-12-14", 20000, { status: "approved" });
  await pool.query("UPDATE payments SET approved_at = now() WHERE id = ANY($1)", [[pA1, pA2]]);
  const rowA = await ownRow(cA, "2026-12-15", 50000);
  const baseA = await base(staff.AC, DEC);
  await pool.query(DROP_NEWER);
  await pool.query(readFileSync(`${MIGRATIONS_DIR}/267_payment_cash_row.sql`, "utf8"));
  await pool.query(readFileSync(`${MIGRATIONS_DIR}/278_payment_recording.sql`, "utf8")); // its newer form of the same rule
  assert.equal((await rowsOf(pA1)).length + (await rowsOf(pA2)).length, 0, "nothing guessed");
  assert.equal(await debtPaid(cA), 50000, "the debt drops once");
  assert.equal(await base(staff.AC, DEC), baseA, "pay counts the 50,000 once");
  checks = (await apiRequest("/api/cashflow/payment-checks", { cookie: cookies.accountant })).data.checks;
  assert.ok(checks.some((c) => c.id === pA1) && checks.some((c) => c.id === pA2));
  const tooLittle = await apiRequest(`/api/cashflow/payment-checks/${pA1}`, { method: "POST", cookie: cookies.accountant, body: { decision: "in_cashflow", row_ids: [walkIn] } });
  assert.equal(tooLittle.status, 400, "a row of another customer is not offered");
  for (const id of [pA1, pA2]) assert.equal((await apiRequest(`/api/cashflow/payment-checks/${id}`, { method: "POST", cookie: cookies.accountant, body: { decision: "in_cashflow", row_ids: [rowA] } })).status, 200);
  assert.deepEqual([...(await rowsOf(pA1)), ...(await rowsOf(pA2))].map((r) => [r.id, r.how, r.part]), [[rowA, "confirmed", 30000], [rowA, "confirmed", 20000]], "one row, two payments");
  assert.equal(await debtPaid(cA), 50000);
  assert.equal(await base(staff.AC, DEC), baseA);

  // case B: the app row exists; she types the same 40,000 again -> 409; when it really is a second payment she says so and both count
  const cB = await newCustomer();
  const pB = await payment(cB, "2026-12-16", 40000);
  assert.equal((await approveAs("ceo", pB)).status, 200);
  assert.deepEqual((await rowsOf(pB)).map((r) => r.how), ["app"]);
  const typed = { date: "2026-12-17", direction: "in", amount: 40000, currency: "AMD", category_id: oilCat, account_id: deskA, erp_customer_id: cB.erp_customer_id };
  const twin = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body: typed });
  assert.equal(twin.status, 409);
  assert.equal(twin.data.code, "twin_of_payment");
  assert.match(twin.data.error, new RegExp(`from payment ${pB}`));
  assert.equal(await debtPaid(cB), 40000);
  const baseB = await base(staff.AC, DEC);
  assert.equal((await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body: { ...typed, confirm_twin: true } })).status, 201);
  assert.equal(await debtPaid(cB), 80000, "both are real: both count");
  assert.equal(await base(staff.AC, DEC), baseB + 40000);
  // editing another row of hers into the same money is caught too
  const otherId = (await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body: { ...typed, amount: 1234 } })).data.id;
  assert.equal((await apiRequest(`/api/cashflow/entries/${otherId}`, { method: "PUT", cookie: cookies.accountant, body: typed })).data.code, "twin_of_payment");

  // a customer without an ERP id: her row (by customer) typed after the payment is adopted; a second, different one makes the next one wait
  const cN = await newCustomer(false);
  const pN = await payment(cN, "2026-12-18", 7000);
  const ownN = await ownRow(cN, "2026-12-19", 7000, { byCustomerId: true });
  assert.equal((await approveAs("ceo", pN)).status, 200);
  assert.deepEqual((await rowsOf(pN)).map((r) => [r.id, r.how]), [[ownN, "adopted"]]);
  assert.equal(await debtPaid(cN), 7000);
  await ownRow(cN, "2026-12-20", 3000, { byCustomerId: true });
  const pN2 = await payment(cN, "2026-12-21", 6000);
  assert.equal((await approveAs("ceo", pN2)).status, 200);
  assert.equal((await rowsOf(pN2)).length, 0, "held: another row of hers near the day");
  assert.equal(await debtPaid(cN), 7000 + 3000 + 6000, "the payment and her other row are different money until she says otherwise");
});

test("live debt: a payment and its row lower the debt once (with and without an ERP id)", async () => {
  await setStopped(true);
  const p5 = await payment(cust.c5, "2026-12-15", 15000, { holder: users.accountant.id });
  assert.equal((await approveAs("accountant", p5)).status, 200);
  assert.equal((await rowsOf(p5)).length, 1);
  const p6 = await payment(cust.c6, "2026-12-16", 4000, { holder: users.accountant.id });
  assert.equal((await approveAs("accountant", p6)).status, 200);
  const adj = await liveAdjustments(pool, [cust.c5.id, cust.c6.id]);
  assert.equal(adj.get(cust.c5.id).payments_amd, 15000);
  assert.equal(adj.get(cust.c6.id).payments_amd, 4000, "no ERP id: the row is read by its customer, the money once");
  // her own row for a customer without an ERP id, no payment behind it: read by cash_entries.customer_id, lowers the debt too
  await ownRow(cust.c6, "2026-12-30", 900, { byCustomerId: true });
  assert.equal(await debtPaid(cust.c6), 4900);
});

test("bank statement row: the channel of the day, counted for the rep", async () => {
  await setStopped(true);
  const { rows: [line] } = await pool.query(
    "INSERT INTO bank_statement_lines (account_id, line_date, amount, line_hash) VALUES ($1, '2026-12-21', 6000, $2) RETURNING id",
    [deskA, `x2-${stamp}`]
  );
  const before = await base(staff.AC, DEC);
  const added = await apiRequest(`/api/cashflow/bank/lines/${line.id}/add`, { method: "POST", cookie: cookies.accountant, body: { category_id: oilCat, erp_customer_id: cust.c1.erp_customer_id } });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const row = (await pool.query("SELECT sales_rep, customer_id FROM cash_entries WHERE id = $1", [added.data.entry_id])).rows[0];
  assert.deepEqual(row, { sales_rep: CH_A, customer_id: cust.c1.id });
  // a row with no Sales Rep at all (a customer without an ERP id): by the customer's channel that day
  await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, customer_id, origin) VALUES ('2026-12-22', 700, 'AMD', 700, $1, $2, 'bank')", [oilCat, cust.c2.id]);
  assert.equal(await base(staff.AC, DEC), before + 6000 + 700);
  await pool.query("DELETE FROM bank_statement_lines WHERE id = $1", [line.id]);
});

test("backfill (migration 267): approved payments get their row, her identical row adopted, unclear ones held, twice = no duplicates", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const c2 = await newCustomer();
  const c3 = await newCustomer();
  const q1 = await payment(c, "2026-12-19", 1111, { status: "approved" });
  const q2 = await payment(c2, "2026-12-19", 2222, { status: "approved" });
  const q3 = await payment(c3, "2026-11-20", 3333, { status: "approved" }); // approved more than 14 days before the stop: the Excel's
  await pool.query("UPDATE payments SET approved_at = '2026-11-21T12:00:00+04:00' WHERE id = $1", [q3]);
  const own = await ownRow(c2, "2026-12-21", 2222);
  // 278 replaces its functions: both, in order, then the backfill as the stop runs it
  const sql = `${DROP_NEWER}\n${readFileSync(`${MIGRATIONS_DIR}/267_payment_cash_row.sql`, "utf8")}\n${readFileSync(`${MIGRATIONS_DIR}/278_payment_recording.sql`, "utf8")}`;
  await pool.query(sql);
  await pool.query(sql);
  assert.deepEqual((await rowsOf(q1)).map((r) => [r.origin, r.amount, r.sales_rep]), [["app", 1111, CH_A]]);
  assert.deepEqual((await rowsOf(q2)).map((r) => [r.id, r.how]), [[own, "adopted"]], "adopted");
  assert.equal((await rowsOf(q3)).length, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE customer_id = ANY($1) OR btrim(erp_customer_id) = ANY($2)", [[c.id, c2.id, c3.id], [c.erp_customer_id, c2.erp_customer_id, c3.erp_customer_id]])).rows[0].n, 2);
});

test("a purged user's payments take their Cashflow rows with them", async () => {
  await setStopped(true);
  const rep2 = await createUser("sales_manager");
  const c = await newCustomer();
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id, erp_customer_id_snapshot)
     VALUES ($1, 'x', 4321, $2, $3, 'X2 Rep 2', 'pending', $3, $3, $4) RETURNING id`,
    [c.id, noon("2026-12-20"), rep2.id, c.erp_customer_id]
  );
  trackPayment(p.id);
  assert.equal((await approveAs("ceo", p.id)).status, 200);
  const [row] = await rowsOf(p.id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await purgeUser(client, rep2.id, users.admin.id);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  assert.equal((await pool.query("SELECT 1 FROM cash_entries WHERE id = $1", [row.id])).rows.length, 0);
});

// ---- second review -----------------------------------------------------------------------------------------------------------------
const decide = (id, body, role = "accountant") => apiRequest(`/api/cashflow/payment-checks/${id}`, { method: "POST", cookie: cookies[role], body });

test("a row partly linked to one payment still holds the next one (150,000 = 100,000 + 50,000, counted once)", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const pA = await payment(c, "2026-12-14", 100000);
  const pB = await payment(c, "2026-12-15", 50000);
  const row = await ownRow(c, "2026-12-15", 150000);
  const before = await base(staff.AC, DEC);
  assert.equal((await approveAs("ceo", pA)).status, 200);
  assert.equal((await decide(pA, { decision: "in_cashflow", row_ids: [row] })).status, 200);
  assert.deepEqual((await rowsOf(pA)).map((r) => r.part), [100000]);
  assert.equal((await approveAs("ceo", pB)).status, 200);
  assert.equal((await rowsOf(pB)).length, 0, "held: 50,000 of her row is still free");
  assert.equal((await decide(pB, { decision: "in_cashflow", row_ids: [row] })).status, 200);
  assert.deepEqual((await rowsOf(pB)).map((r) => [r.id, r.part]), [[row, 50000]]);
  assert.equal(await debtPaid(c), 150000);
  assert.equal(await base(staff.AC, DEC), before, "collected: her 150,000 once");
});

test("two answers at once on one row: one links it, the other is refused (row_used)", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const row = await ownRow(c, "2026-12-16", 100000, { createdAt: "2026-12-16T09:00:00+04:00" });
  const p = await payment(c, "2026-12-16", 100000);
  const q = await payment(c, "2026-12-17", 100000);
  for (const id of [p, q]) assert.equal((await approveAs("ceo", id)).status, 200);
  assert.equal((await rowsOf(p)).length + (await rowsOf(q)).length, 0, "both held (her row was typed before the payments)");
  const answers = await Promise.all([p, q].map((id) => decide(id, { decision: "in_cashflow", row_ids: [row] })));
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
  assert.equal(answers.find((a) => a.status === 409).data.code, "row_used");
  assert.equal((await pool.query("SELECT SUM(amount_amd)::float8 AS s FROM payment_cash_links WHERE cash_entry_id = $1", [row])).rows[0].s, 100000);
  assert.equal((await decide("abc", { decision: "add_row" })).status, 400, "a bad id");
});

test("a bank row of the same amount is never adopted: the cash payment waits for her answer", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const p = await payment(c, "2026-12-18", 80000);
  await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, origin) VALUES ('2026-12-18', 80000, 'AMD', 80000, $1, $2, 'bank')",
    [oilCat, c.erp_customer_id]
  );
  assert.equal((await approveAs("ceo", p)).status, 200);
  assert.equal((await rowsOf(p)).length, 0);
  assert.ok((await pool.query("SELECT 1 FROM payment_cash_checks WHERE payment_id = $1 AND decision IS NULL", [p])).rows.length, "held");
});

test("approved in the 14 days before the stop: waits for her answer; 15 days before: the Excel's", async () => {
  await setStopped(true);
  const c13 = await newCustomer();
  const c15 = await newCustomer();
  const p13 = await payment(c13, "2026-11-27", 13000, { status: "approved" });
  const p15 = await payment(c15, "2026-11-25", 15000, { status: "approved" });
  await pool.query("UPDATE payments SET approved_at = $2::timestamptz - interval '13 days' WHERE id = $1", [p13, STOP_AT]);
  await pool.query("UPDATE payments SET approved_at = $2::timestamptz - interval '15 days' WHERE id = $1", [p15, STOP_AT]);
  assert.equal((await ensurePaymentCashRow(pool, p13, null)).action, "held", "approved before the stop: always her decision (third review 1)");
  assert.equal((await pool.query("SELECT reason FROM payment_cash_checks WHERE payment_id = $1", [p13])).rows[0].reason, "before_stop");
  assert.equal((await ensurePaymentCashRow(pool, p15, null)).action, "not_eligible");
});

test("taken back and approved again: a books-track match to its own (deleted) app row does not block it; an Excel row's does", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const p = await payment(c, "2026-12-09", 9100); // made before the stop: the books track decides whether the Excel has it
  assert.equal((await approveAs("ceo", p)).status, 200);
  assert.equal((await rowsOf(p)).length, 1);
  const { rows: [copy] } = await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, cash_state, collected_by, source, created_by, legacy_payment_id, books_state)
     VALUES ($1, 'x', 9100, $2, '2026-12-09', 'cash', 'collected', $3, 'bridge', $3, $4, 'matched') RETURNING id`,
    [c.id, noon("2026-12-09"), users.rep.id, p]
  );
  await pool.query("INSERT INTO payment_book_links (payment_id, entry_key, entry_date, entry_amount_amd, amount_amd, how) VALUES ($1, 'k', '2026-12-09', 9100, 9100, 'auto')", [copy.id]);
  // a bridge copy holding Cashflow rows cannot be voided alone; here the payment is reopened in Payments
  assert.equal((await apiRequest(`/api/payments/${p}/return-to-pending`, { method: "POST", cookie: cookies.admin, body: { reason: "X2 check" } })).status, 200);
  assert.equal((await approveAs("ceo", p)).status, 200);
  assert.equal((await rowsOf(p)).length, 1, "made again: the booking pointed at the app's own row, not at the Excel");
  assert.equal((await apiRequest(`/api/payments/${p}/return-to-pending`, { method: "POST", cookie: cookies.admin, body: { reason: "X2 check" } })).status, 200);
  await pool.query("UPDATE payment_book_links SET excel_row = 77 WHERE payment_id = $1", [copy.id]);
  assert.equal((await approveAs("ceo", p)).status, 200);
  assert.equal((await rowsOf(p)).length, 0, "booked with an Excel row: the Excel has it");
  await pool.query("DELETE FROM payment_book_links WHERE payment_id = $1", [copy.id]);
  await pool.query("DELETE FROM customer_payments WHERE id = $1", [copy.id]);
});

test("an edited row follows its new ERP id (customer_id); a customer that gets an ERP id later keeps its app rows in the debt", async () => {
  await setStopped(true);
  const c1 = await newCustomer();
  const c2 = await newCustomer();
  const added = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body: { date: "2026-12-22", direction: "in", amount: 1500, currency: "AMD", category_id: oilCat, account_id: deskA, erp_customer_id: c1.erp_customer_id } });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  await pool.query("UPDATE cash_entries SET customer_id = $2 WHERE id = $1", [added.data.id, c1.id]); // as a bank row gets it
  const edit = (erp) => apiRequest(`/api/cashflow/entries/${added.data.id}`, { method: "PUT", cookie: cookies.accountant, body: { date: "2026-12-22", direction: "in", amount: 1500, currency: "AMD", category_id: oilCat, account_id: deskA, erp_customer_id: erp } });
  assert.equal((await edit(c2.erp_customer_id)).status, 200);
  assert.equal((await pool.query("SELECT customer_id FROM cash_entries WHERE id = $1", [added.data.id])).rows[0].customer_id, c2.id);
  assert.equal((await edit("")).status, 200);
  assert.equal((await pool.query("SELECT customer_id FROM cash_entries WHERE id = $1", [added.data.id])).rows[0].customer_id, null);

  const cN = await newCustomer(false);
  const p = await payment(cN, "2026-12-23", 2600);
  assert.equal((await approveAs("ceo", p)).status, 200);
  assert.equal(await debtPaid(cN), 2600);
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [cN.id, `X2LATE${stamp}`]);
  assert.equal(await debtPaid(cN), 2600, "still once, the row read through its customer");
});

test("setting the stop (later than its moment, or again) records the payments approved in between, once", async () => {
  await setStopped(false);
  const c = await newCustomer();
  const p = await payment(c, "2026-12-20", 4400, { status: "approved" });
  await pool.query("UPDATE payments SET approved_at = '2026-12-20T13:00:00+04:00' WHERE id = $1", [p]);
  await pool.query("INSERT INTO erp_sync_runs (at, workbook_modified_at, workbook_name) VALUES ($1, $1::timestamptz - interval '1 day', 'made-up.xlsx')", [STOP_AT]);
  assert.equal((await apiRequest("/api/excel-stopped", { method: "PUT", cookie: cookies.admin, body: { stopped: true } })).status, 200);
  assert.deepEqual((await rowsOf(p)).map((r) => r.how), ["app"]);
  const n = (await pool.query("SELECT count(*)::int AS n FROM payment_cash_links")).rows[0].n;
  assert.equal((await apiRequest("/api/excel-stopped", { method: "PUT", cookie: cookies.admin, body: { stopped: true } })).status, 200);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM payment_cash_links")).rows[0].n, n, "set again: nothing more");
  await setStopped(true); // back to this file's stop and last order day
});

// ---- third review ------------------------------------------------------------------------------------------------------------------
test("approved before the stop: never made by itself, whatever the Excel shows (discount, late line, no ERP snapshot)", async () => {
  await setStopped(true);
  const made = [];
  for (const [label, line] of [["discount", { amount: 99500, day: "2026-12-07" }], ["late", { amount: 100000, day: "2026-12-20" }], ["no snapshot", { amount: 100000, day: "2026-12-07" }]]) {
    const c = await newCustomer();
    const p = await payment(c, "2026-12-07", 100000, { status: "approved" });
    await pool.query("UPDATE payments SET approved_at = $2::timestamptz - interval '3 days' WHERE id = $1", [p, STOP_AT]);
    if (label === "no snapshot") await pool.query("UPDATE payments SET erp_customer_id_snapshot = NULL WHERE id = $1", [p]);
    await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, $2, $3)", [c.erp_customer_id, line.day, line.amount]);
    assert.equal((await ensurePaymentCashRow(pool, p, null)).action, "held", label);
    assert.equal((await rowsOf(p)).length, 0, label);
    made.push({ p, line });
  }
  await pool.query("SELECT payment_cash_backfill()");
  for (const { p } of made) assert.equal((await rowsOf(p)).length, 0, "the backfill never makes it either");
  const checks = (await apiRequest("/api/cashflow/payment-checks", { cookie: cookies.accountant })).data.checks;
  const card = checks.find((x) => x.id === made[0].p);
  assert.equal(card.reason, "before_stop");
  assert.deepEqual(card.excel.map((x) => [x.source, x.amount]), [["cashflow", 99500]], "her Excel's line shown as information");
  // "Already in Excel": nothing is made, now or on the next approval run
  assert.equal((await decide(made[0].p, { decision: "in_excel" })).status, 200);
  assert.equal((await ensurePaymentCashRow(pool, made[0].p, null)).action, "in_excel");
  assert.equal((await rowsOf(made[0].p)).length, 0);
  // "Add a row" still possible for one the Excel never got
  assert.equal((await decide(made[1].p, { decision: "add_row" })).status, 200);
  assert.deepEqual((await rowsOf(made[1].p)).map((r) => r.how), ["app"]);
});

test("whole AMD: a row of 150,000.40 holding 100,000 + 50,000 is full, the next payment gets its own row", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const { rows: [r] } = await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, origin, created_at) VALUES ('2026-12-14', 150000.40, 'AMD', 150000.40, $1, $2, 'manual', '2026-12-14T09:00:00+04:00') RETURNING id",
    [oilCat, c.erp_customer_id]
  );
  const pA = await payment(c, "2026-12-14", 100000);
  const pB = await payment(c, "2026-12-14", 50000);
  for (const id of [pA, pB]) {
    assert.equal((await approveAs("ceo", id)).status, 200);
    assert.equal((await decide(id, { decision: "in_cashflow", row_ids: [r.id] })).status, 200);
  }
  const pC = await payment(c, "2026-12-15", 30000);
  assert.equal((await approveAs("ceo", pC)).status, 200);
  assert.deepEqual((await rowsOf(pC)).map((x) => x.how), ["app"], "0.40 AMD free is nothing free");
  const list = (await apiRequest("/api/cashflow/payment-checks", { cookie: cookies.accountant })).data.checks;
  assert.ok(!list.some((x) => x.rows.some((row) => row.id === r.id)), "the full row is offered nowhere");
});

test("the payment is locked and re-checked: a backfill after a take-back makes nothing, no payment ever has two app rows", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const p = await payment(c, "2026-12-19", 5100);
  assert.equal((await approveAs("ceo", p)).status, 200);
  assert.equal((await rowsOf(p)).length, 1);
  assert.equal((await apiRequest(`/api/payments/${p}/return-to-pending`, { method: "POST", cookie: cookies.admin, body: { reason: "X2 check" } })).status, 200);
  await pool.query("SELECT payment_cash_backfill()");
  assert.equal((await rowsOf(p)).length, 0);
  assert.equal((await ensurePaymentCashRow(pool, p, null)).action, "not_eligible");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM (SELECT payment_id FROM payment_cash_links WHERE how = 'app' GROUP BY 1 HAVING count(*) > 1) x")).rows[0].n, 0);
});

test("edit twin guard: a row changed from another category into Oil order is new customer money -> asked", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const p = await payment(c, "2026-12-20", 40000);
  assert.equal((await approveAs("ceo", p)).status, 200);
  const otherCat = (await pool.query("INSERT INTO cash_categories (name, kind) VALUES ($1, 'income') RETURNING id", [`X2 Other ${stamp}`])).rows[0].id;
  const body = { date: "2026-12-20", direction: "in", amount: 40000, currency: "AMD", category_id: otherCat, account_id: deskA, erp_customer_id: c.erp_customer_id };
  const added = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const edited = await apiRequest(`/api/cashflow/entries/${added.data.id}`, { method: "PUT", cookie: cookies.accountant, body: { ...body, category_id: oilCat } });
  assert.equal(edited.status, 409);
  assert.equal(edited.data.code, "twin_of_payment");
  assert.equal((await apiRequest(`/api/cashflow/entries/${added.data.id}`, { method: "PUT", cookie: cookies.accountant, body: { ...body, info: "note only" } })).status, 200, "a note edit is not asked");
});

test("a customer relinked to another ERP id keeps its app row in the debt, once", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const p = await payment(c, "2026-12-21", 6700);
  assert.equal((await approveAs("ceo", p)).status, 200);
  assert.equal(await debtPaid(c), 6700);
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [c.id, `X2RELINK${stamp}`]);
  assert.equal(await debtPaid(c), 6700);
});

// ---- Codex on #827 -----------------------------------------------------------------------------------------------------------------
test("a row linked while its edit waited is refused under the lock (edit and delete), and the twin check runs there too", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const own = await ownRow(c, "2026-12-22", 33000);
  const p = await payment(c, "2026-12-22", 33000, { status: "approved" });
  // the approval that adopts the row commits after the route's own check: here the link is simply there when the store runs
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, 33000, 'adopted')", [p, own]);
  const value = { entry_date: "2026-12-22", amount: 34000, currency: "AMD", fx_rate: null, amount_amd: 34000, category_id: oilCat, account_id: deskA, erp_customer_id: c.erp_customer_id, ref: null, info: "x", sales_rep: null };
  for (const action of ["update", "delete"]) {
    await assert.rejects(changeCash(own, action, action === "delete" ? null : value, users.accountant), (err) => err instanceof CashRowRefused && err.code === "from_payment", action);
  }
  const still = (await pool.query("SELECT amount_amd::float8 AS a, (SELECT count(*)::int FROM payment_cash_links WHERE cash_entry_id = $1) AS links FROM cash_entries WHERE id = $1", [own])).rows[0];
  assert.deepEqual(still, { a: 33000, links: 1 }, "nothing changed");
  // another row of hers edited into that payment's money: the twin check under the lock
  const other = await ownRow(c, "2026-12-23", 1000);
  await assert.rejects(changeCash(other, "update", { ...value, amount: 33000, amount_amd: 33000 }, users.accountant, { guardTwin: true }), (err) => err.code === "twin_of_payment" && err.extra.payment_id === p);
  assert.equal((await pool.query("SELECT amount_amd::float8 AS a FROM cash_entries WHERE id = $1", [other])).rows[0].a, 1000);
});

test("'Already in Excel' counts as in the Excel for the debt, the chip and the missing lists (the discount case)", async () => {
  await setStopped(true);
  const c = await newCustomer();
  const p = await payment(c, "2026-12-07", 100000, { status: "approved" });
  await pool.query("UPDATE payments SET approved_at = $2::timestamptz - interval '3 days', created_at = $2::timestamptz - interval '4 days' WHERE id = $1", [p, STOP_AT]);
  await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, '2026-12-09', 99500)", [c.erp_customer_id]);
  assert.equal((await ensurePaymentCashRow(pool, p, null)).action, "held");
  const state = async () => (await pool.query(`SELECT ${IN_EXCEL_SQL} AS in_excel, ${EXCEL_MISSING_SQL} AS missing FROM payments p WHERE p.id = $1`, [p])).rows[0];
  assert.equal(await debtPaid(c), 100000, "before her answer: the payment lowers the debt");
  assert.equal((await state()).in_excel, false);
  assert.equal((await decide(p, { decision: "in_excel" })).status, 200);
  assert.equal(await debtPaid(c), 0, "the Excel's balance holds it: not lowered again");
  assert.deepEqual(await state(), { in_excel: true, missing: false });
  const shown = (await apiRequest(`/api/payments/${p}`, { cookie: cookies.ceo })).data;
  assert.equal(shown.in_excel, true, "the payment shows as in Excel");
});
