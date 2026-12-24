// Plan step X1 (owner 2026-12-24): the Excel uploads stopped for good; from the stop the app is the only source of stock, sales and debt.
// The clock is faked by dating the data in the past: the stop (the last sync) was 90 days ago, the Excel's newest order two days before it.
// Made-up data only. Runs alone (isolated-tests.txt): the stop is one company-wide setting every stock and debt number reads.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, apiFormRequest, loginAs, trackOrder, trackPayment } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { MIGRATIONS_DIR } from "../../src/shared/paths.js";
import { APP_STOCK_SQL, EXCEL_NOW_SQL, ARRIVED_NOT_IN_EXCEL_SQL, ARRIVED_WINDOW_DAYS, freeStockSql } from "../../src/orders/appStock.js";
import { createDebtCollectionTasks, SETTLED_BY_REVIEW_NOTE } from "../../src/money/debtCollectionTasks.js";
import { autoCompleteCollectionTasks } from "../../src/team/taskAutoComplete.js";
import { pendingCreditFor } from "../../src/orders/orderReturns.js";
import { visitPriorities } from "../../src/field/visitPriorities.js";
import { creditLimitSuggestions } from "../../src/orders/creditLimitSuggest.js";
import { RETURNS_AFTER_STOP_SQL, liveBalances, liveDebtForStatement, liveDebtMap, liveDebtors } from "../../src/money/liveDebt.js";
import { debtHoldInfo } from "../../src/money/debtAge.js";
import { runAntiFraud } from "../../src/money/antiFraud.js";
import { checkWorkbookAge } from "../../src/erp/erpSyncMonitor.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { runBooks } from "../../src/money/payments2/books.js";
import { reconcile } from "../../src/reports/opsFeed/reconcile.js";
import { dataScorecard } from "../../src/reports/opsReports.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now().toString(36);
const ERP_A = `X1A${stamp}`; // with an Excel row
const ERP_B = `X1B${stamp}`; // no Excel row
const ERP_OTHER = `X1O${stamp}`;
const STOP = "now() - interval '90 days'"; // the last sync = the stop
const LAST_DAY = `((${STOP}) AT TIME ZONE 'Asia/Yerevan')::date - 2`; // the Excel's newest order day
const atNoon = (daySql) => `((${daySql})::timestamp + interval '12 hours') AT TIME ZONE 'Asia/Yerevan'`;

const users = {};
const cookies = {};
let custA, custB, product, partner, partnerCookie, supplierId;
const orders = {};
let orderSeq = 0;
const pays = {};

async function deliveredOrder(customer, whenSql, { qty = 0, total }) {
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, updated_at, created_at)
     VALUES ($1, $2, 'delivered', $3, $4, ${whenSql}, ${whenSql} - interval '1 day') RETURNING id`,
    [customer.id, users.rep.id, total, `X1-${stamp}-${(orderSeq += 1)}`]
  );
  trackOrder(o.id);
  if (qty) await pool.query("INSERT INTO order_items (order_id, product_id, product_name, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, 'x', 1000, $3, $4)", [o.id, product.id, qty, qty * 1000]);
  return o.id;
}
async function cashPayment(customer, whenSql, amount) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id, erp_customer_id_snapshot)
     VALUES ($1, 'x', $2, ${whenSql}, $3, 'Rep', 'pending', $3, $3, $4) RETURNING id`,
    [customer.id, amount, users.rep.id, customer.erp_customer_id]
  );
  trackPayment(p.id);
  return p.id;
}
async function arrived(whenSql, qty, no) {
  const { rows: [inv] } = await pool.query(
    `INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at)
     VALUES ($1, ((${whenSql}) AT TIME ZONE 'Asia/Yerevan')::date, $2, 400, 'arrived', ${whenSql}) RETURNING id`,
    [`X1-${stamp}-${no}`, supplierId]
  );
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, received_qty, cost_usd) VALUES ($1, $2, 'x', $3, $3, 1)", [inv.id, product.id, qty]);
}

const stockNow = async () => Number((await pool.query(`SELECT ${APP_STOCK_SQL} AS s FROM products p WHERE p.id = $1`, [product.id])).rows[0].s);
const liveOf = async (c) => (await liveDebtMap(pool, [{ id: c.id, erp_customer_id: c.erp_customer_id, debt_amd: c === custA ? 100000 : null, credit_term_days: 45 }], yerevanToday())).get(c.id) ?? null;
const cardDebt = async (c) => (await apiRequest(`/api/customers/${c.id}`, { cookie: cookies.admin })).data.live_debt?.debt_amd ?? null;
const setStopped = (role, stopped) => apiRequest("/api/excel-stopped", { method: "PUT", cookie: cookies[role], body: { stopped } });

// The rules exactly as they were before X1 (copied from appStock.js at 1.690.1), to prove that with Excel live nothing moved.
const OLD_EXCEL_NOW_SQL = `LEAST(now(), COALESCE((SELECT max(order_date) FROM erp_order_lines)::timestamp AT TIME ZONE 'Asia/Yerevan' + interval '1 day', now()))`;
const OLD_ARRIVED_SQL = `COALESCE((SELECT SUM(COALESCE(l.received_qty, l.qty)) FROM purchase_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
  WHERE l.product_id = p.id AND i.status = 'arrived' AND i.arrived_at IS NOT NULL AND i.arrived_at > now() - interval '${ARRIVED_WINDOW_DAYS} days'
    AND i.invoice_date > (now() AT TIME ZONE 'Asia/Yerevan')::date - ${ARRIVED_WINDOW_DAYS}
    AND i.arrived_at > COALESCE(p.stock_changed_at, '-infinity'::timestamptz)
    AND NOT EXISTS (SELECT 1 FROM erp_purchase_lines e WHERE e.invoice_date = i.invoice_date
                    AND lower(regexp_replace(trim(e.invoice_no), '\\s+', ' ', 'g')) = lower(regexp_replace(trim(i.invoice_no), '\\s+', ' ', 'g')))), 0)`;

test.before(async () => {
  await startTestServer();
  for (const role of ["admin", "ceo", "accountant", "sales_manager", "warehouse_manager", "sales_director"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
  users.rep = users.sales_manager;
  custA = await createCustomer({ created_by: users.rep.id, erp_customer_id: ERP_A });
  custB = await createCustomer({ created_by: users.rep.id, erp_customer_id: ERP_B });
  partner = await createUser("sales_manager", { name: "KAD OS - X1 shop" });
  partnerCookie = await loginAs(partner.email);
  await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2)", [partner.id, custB.id]);
  product = await createProduct();
  await pool.query(`UPDATE products SET stock_qty = 100, stock_changed_at = ${STOP} - interval '30 days', synced_at = ${STOP} WHERE id = $1`, [product.id]);
  supplierId = (await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`X1 supplier ${stamp}`])).rows[0].id;

  // the Excel as it was at the stop
  await pool.query(`INSERT INTO erp_sync_runs (at, workbook_modified_at, workbook_name) VALUES (${STOP}, ${STOP} - interval '1 day', 'made-up.xlsx')`);
  await pool.query(`INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd) VALUES ($1, $2, ${LAST_DAY}, 1000)`, [ERP_OTHER, `X1-EXCEL-${stamp}`]);
  await pool.query(`INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, synced_at) VALUES ($1, 'x', 100000, ${STOP})`, [ERP_A]);
  // an app payment of 100 days ago the Excel holds (same day, same amount)
  await pool.query(`INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, ((now() - interval '100 days') AT TIME ZONE 'Asia/Yerevan')::date, 5000)`, [ERP_A]);

  // customer A: deliveries
  orders.E = await deliveredOrder(custA, "now() - interval '60 days'", { qty: 4, total: 30000 }); // after the stop
  orders.R1 = await deliveredOrder(custA, atNoon(`${LAST_DAY} - 3`), { qty: 6, total: 12000 }); // the review window
  orders.R2 = await deliveredOrder(custA, atNoon(`${LAST_DAY} - 10`), { qty: 2, total: 8000 }); // the review window
  orders.R0 = await deliveredOrder(custA, atNoon(`${LAST_DAY} - 20`), { qty: 1, total: 5000 }); // before the review window
  // customer A: payments
  pays.P1 = await cashPayment(custA, "now() - interval '80 days'", 20000); // after the stop
  pays.P2 = await cashPayment(custA, "now() - interval '160 days'", 9000); // older than the stop - 60 days
  pays.P3 = await cashPayment(custA, "now() - interval '100 days'", 5000); // before the stop, in the Excel
  await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, source, created_by)
     VALUES ($1, 'x', 7000, now() - interval '85 days', ((now() - interval '85 days') AT TIME ZONE 'Asia/Yerevan')::date, 'bank', $2, 'app', $2)`,
    [custA.id, users.admin.id]
  );
  // customer B (no Excel row): an order and a payment after the stop
  orders.F = await deliveredOrder(custB, "now() - interval '60 days'", { total: 40000 });
  pays.PB = await cashPayment(custB, "now() - interval '50 days'", 15000);
  // purchases received: after the stop (89 and 30 days ago), 3 days before it, 20 days before it
  await arrived("now() - interval '89 days'", 10, "A");
  await arrived("now() - interval '30 days'", 5, "B");
  await arrived(`${STOP} - interval '3 days'`, 7, "C");
  await arrived(`${STOP} - interval '20 days'`, 3, "D");
});

test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_by = NULL WHERE id = 1");
  forgetExcelStopped();
  await pool.query("DELETE FROM partner_links WHERE user_id = $1", [partner.id]);
  await pool.query("DELETE FROM customer_payments WHERE customer_id = ANY($1)", [[custA.id, custB.id]]);
  await pool.query("DELETE FROM purchase_lines WHERE product_id = $1", [product.id]);
  await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = $1", [supplierId]);
  await pool.query("DELETE FROM suppliers WHERE id = $1", [supplierId]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [ERP_A]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [ERP_OTHER]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = $1", [ERP_A]);
  await pool.query("DELETE FROM fraud_alerts WHERE payment_id = ANY($1)", [Object.values(pays)]);
  await pool.query("DELETE FROM notifications WHERE user_id = $1", [users.admin.id]);
  await cleanupAll();
  await stopTestServer();
});

test("Excel live: the stock and debt rules give exactly what they gave before X1", async () => {
  const { rows: [r] } = await pool.query(
    `SELECT ${EXCEL_NOW_SQL} = ${OLD_EXCEL_NOW_SQL} AS same_now, ${ARRIVED_NOT_IN_EXCEL_SQL} AS arrived, ${OLD_ARRIVED_SQL} AS old_arrived FROM products p WHERE p.id = $1`,
    [product.id]
  );
  assert.equal(r.same_now, true);
  assert.equal(Number(r.arrived), Number(r.old_arrived));
  assert.equal(Number(r.arrived), 0, "every purchase is older than the 14 days");
  // 100 - (4 after the stop + 6 + 2 in the window); R0 is older than the window
  assert.equal(await stockNow(), 88);
  // A: Excel 100,000 + orders 30,000 + 12,000 + 8,000; no payment inside the last 60 days
  assert.equal((await liveOf(custA)).debt_amd, 150000);
  assert.equal(await liveOf(custB), null, "no Excel figure: nothing to compute while Excel is live");
  assert.equal(await cardDebt(custB), null);
  assert.deepEqual(await liveBalances(pool, [{ customerId: custA.id }, { customerId: custB.id }]), [150000, null]);
  assert.equal(await debtHoldInfo(pool, custB.id, yerevanToday()), null);
  // the debt lists still drive from the Excel rows while Excel is live
  assert.ok(!(await apiRequest("/api/debt-balances", { cookie: cookies.admin })).data.rows.some((x) => x.internal_customer_id === custB.id));
  assert.ok(!(await apiRequest("/api/reports/customer-debt", { cookie: cookies.admin })).data.customers.some((x) => x.customer_id === custB.id));
  assert.equal((await apiRequest("/api/partner/balance", { cookie: partnerCookie })).data.debt_amd, 0);
  // the payment after the (future) stop is called missing while Excel is live
  await runAntiFraud();
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM fraud_alerts WHERE payment_id = $1 AND kind = 'payment_not_in_excel' AND status = 'open'", [pays.P1])).rows[0].n, 1);
  assert.ok((await reconcile(pool)).modules.cash_payments.items.some((i) => i.customer_erp_id === ERP_A && i.amount_amd === 20000));
  // nothing to review
  const review = await apiRequest("/api/excel-stopped/review", { cookie: cookies.accountant });
  assert.equal(review.status, 200);
  assert.deepEqual(review.data.rows, []);
});

test("workbook-age push: sent once per file, not again the next day (the text says 'N days ago')", async () => {
  const first = await checkWorkbookAge({ anyHour: true, only: [users.admin.id] });
  assert.equal(first.alerted, true);
  const nextDay = await checkWorkbookAge({ now: new Date(Date.now() + 86400000), anyHour: true, only: [users.admin.id] });
  assert.deepEqual(nextDay, { alerted: false, reason: "already told" });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = 'erp_sync_stale'", [users.admin.id])).rows[0].n, 1);
});

test("who may stop Excel: admin and CEO; nobody else", async () => {
  for (const role of ["accountant", "sales_manager", "warehouse_manager", "sales_director"]) {
    assert.equal((await setStopped(role, true)).status, 403, role);
    assert.equal((await apiRequest("/api/excel-stopped", { cookie: cookies[role] })).status, 403, role);
  }
  assert.equal((await apiRequest("/api/excel-stopped", { method: "PUT", cookie: cookies.admin, body: { stopped: "yes" } })).status, 400);
  const ceo = await setStopped("ceo", true);
  assert.equal(ceo.status, 200);
  assert.ok(ceo.data.excel_stopped);
  assert.equal((await setStopped("ceo", false)).data.excel_stopped, null, "the CEO can take it back");
  const r = await setStopped("admin", true);
  assert.equal(r.status, 200);
  const { rows: [s] } = await pool.query(
    `SELECT excel_stopped_at = (SELECT max(at) FROM erp_sync_runs) AS at_last_sync, excel_last_order_day = ${LAST_DAY} AS last_day, excel_stopped_by FROM app_settings WHERE id = 1`
  );
  assert.deepEqual(s, { at_last_sync: true, last_day: true, excel_stopped_by: users.admin.id });
  const get = await apiRequest("/api/excel-stopped", { cookie: cookies.ceo });
  assert.equal(get.status, 200);
  assert.equal(get.data.excel_stopped.last_order_day, r.data.excel_stopped.last_order_day);
});

test("stopped, stock: a purchase that arrived after the stop counts 30 and 89 days later; an older one keeps the old rule from when the stop was set", async () => {
  // set today (as a deploy would): 100 - 12 delivered + 10 (89 days ago) + 5 (30 days ago); the ones 3 and 20 days before the stop had
  // already expired by the time the stop was set, and stay expired (review M1)
  assert.equal(await stockNow(), 103);
  // set the day after the stop: the arrival 3 days before the stop was still inside its 14 days then, and stays counted
  await pool.query(`UPDATE app_settings SET excel_stopped_set_at = ${STOP} + interval '1 day' WHERE id = 1`);
  forgetExcelStopped();
  assert.equal(await stockNow(), 110);
  // a stray late upload of a newer order day does not move the Excel's clock
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd) VALUES ($1, $2, CURRENT_DATE, 1)", [ERP_OTHER, `X1-LATE-${stamp}`]);
  assert.equal(await stockNow(), 110, "the deliveries stay subtracted");
  assert.equal((await liveOf(custA)).orders_not_in_excel_amd, 50000);
  await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [`X1-LATE-${stamp}`]);
  await pool.query("UPDATE app_settings SET excel_stopped_set_at = now() WHERE id = 1");
  forgetExcelStopped();
  assert.equal(await stockNow(), 103);
});

test("stopped, debt: a payment after the stop still lowers the debt 80 days later; one before it keeps the 60 days from the stop", async () => {
  // 100,000 + 50,000 orders - 20,000 cash (80 days ago) - 7,000 bank (85 days ago); the 5,000 of 100 days ago is in the Excel, the 9,000 of
  // 160 days ago is older than the stop - 60 days
  const a = await liveOf(custA);
  assert.equal(a.debt_amd, 123000);
  assert.equal(a.payments_not_in_excel_amd, 27000);
  assert.equal(await cardDebt(custA), 123000);
});

test("stopped, debt: a customer with no Excel row owes their app orders minus their payments everywhere", async () => {
  assert.equal((await liveOf(custB)).debt_amd, 25000);
  assert.equal(await cardDebt(custB), 25000);
  assert.deepEqual(await liveBalances(pool, [{ customerId: custB.id }]), [25000]);
  assert.equal((await debtHoldInfo(pool, custB.id, yerevanToday())).debt_amd, 25000);
  const debtors = await liveDebtors(pool, { where: "c.id = ANY($1)", params: [[custA.id, custB.id]], today: yerevanToday() });
  assert.deepEqual(debtors.map((d) => [d.id, d.live.debt_amd]), [[custA.id, 123000], [custB.id, 25000]]);
  const kadOs = await apiRequest("/api/partner/balance", { cookie: partnerCookie });
  assert.equal(kadOs.status, 200);
  assert.equal(kadOs.data.debt_amd, 25000);
});

test("stopped, alarms: anti-fraud, the reconciler, the workbook push and the data card stay quiet about what came after the stop", async () => {
  await runAntiFraud();
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM fraud_alerts WHERE payment_id = $1 AND kind = 'payment_not_in_excel' AND status = 'open'", [pays.P1])).rows[0].n, 0, "closed by itself");
  const rec = await reconcile(pool);
  assert.ok(!rec.modules.cash_payments.items.some((i) => i.customer_erp_id === ERP_A && i.amount_amd === 20000));
  assert.equal(rec.erp_sync.stale, false);
  assert.ok(rec.erp_sync.excel_stopped);
  assert.deepEqual(await checkWorkbookAge({ now: new Date(Date.now() + 3 * 86400000), anyHour: true, only: [users.admin.id] }), { alerted: false, reason: "excel stopped" });
  const card = await dataScorecard(pool);
  assert.ok(!card.checks.some((c) => c.key === "excel_stale"));
  assert.equal(card.checks.find((c) => c.key === "excel_stopped")?.severity, "info");
  const health = await apiRequest("/api/system-health", { cookie: cookies.admin });
  assert.equal(health.status, 200);
  assert.ok(health.data.erp.excel_stopped);
  assert.ok(health.data.erp.sources.every((s) => !s.stale));
});

test("stopped: Excel's old values cannot come back through a switch (stock, prices); turning a switch off still works", async () => {
  for (const key of ["product_stock", "product_prices", "customer_debt"]) {
    const r = await apiRequest(`/api/settings/excel-sync/${key}`, { method: "PUT", cookie: cookies.admin, body: { on: true } });
    assert.equal(r.status, 409, key);
    assert.equal(r.data.code, "excel_stopped", key);
  }
  for (const body of [{ tier_prices_from_excel: true }, { retail_from_excel: true }]) {
    const r = await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body });
    assert.equal(r.status, 409, JSON.stringify(body));
    assert.equal(r.data.code, "excel_stopped");
  }
  const off = await apiRequest("/api/settings/excel-sync/product_retail", { method: "PUT", cookie: cookies.admin, body: { on: false } });
  assert.equal(off.status, 200, JSON.stringify(off.data));
});

test("the review list: the unmatched deliveries of the Excel's last two weeks; who may see and decide", async () => {
  for (const role of ["sales_manager", "warehouse_manager", "sales_director"]) {
    assert.equal((await apiRequest("/api/excel-stopped/review", { cookie: cookies[role] })).status, 403, role);
    assert.equal((await apiRequest(`/api/excel-stopped/review/${orders.R1}`, { method: "POST", cookie: cookies[role], body: { decision: "in_excel" } })).status, 403, role);
  }
  for (const role of ["accountant", "ceo", "admin"]) {
    const r = await apiRequest("/api/excel-stopped/review", { cookie: cookies[role] });
    assert.equal(r.status, 200, role);
    assert.deepEqual(r.data.rows.map((x) => x.id), [orders.R2, orders.R1], `${role}: oldest first, R0 (before) and E (after the stop) not listed`);
  }
  const r = await apiRequest("/api/excel-stopped/review", { cookie: cookies.accountant });
  assert.equal(r.data.rows[1].pieces, 6);
  assert.equal(r.data.rows[1].total_amd, 12000);
  assert.equal(r.data.rows[1].decision, null);
  assert.equal((await apiRequest(`/api/excel-stopped/review/${orders.E}`, { method: "POST", cookie: cookies.accountant, body: { decision: "in_excel" } })).status, 404, "not on the list");
  assert.equal((await apiRequest(`/api/excel-stopped/review/${orders.R1}`, { method: "POST", cookie: cookies.accountant, body: { decision: "maybe" } })).status, 400);
});

test("'Already in Excel' gives the pieces back to the stock and takes the total off the debt; 'Not in Excel' puts them back; both logged", async () => {
  const yes = await apiRequest(`/api/excel-stopped/review/${orders.R1}`, { method: "POST", cookie: cookies.accountant, body: { decision: "in_excel" } });
  assert.equal(yes.status, 200);
  assert.equal(yes.data.row.decision, "in_excel");
  assert.equal(await stockNow(), 109, "103 + the 6 pieces");
  assert.equal((await liveOf(custA)).debt_amd, 111000, "123,000 - 12,000");
  // a double tap changes nothing more
  await apiRequest(`/api/excel-stopped/review/${orders.R1}`, { method: "POST", cookie: cookies.accountant, body: { decision: "in_excel" } });
  assert.equal(await stockNow(), 109);
  const no = await apiRequest(`/api/excel-stopped/review/${orders.R1}`, { method: "POST", cookie: cookies.ceo, body: { decision: "not_in_excel" } });
  assert.equal(no.status, 200);
  assert.equal(no.data.row.decision, "not_in_excel");
  assert.equal(await stockNow(), 103);
  assert.equal((await liveOf(custA)).debt_amd, 123000);
  const log = (await pool.query("SELECT decision, decided_by FROM excel_stop_reviews WHERE order_id = $1 ORDER BY id", [orders.R1])).rows;
  assert.deepEqual(log, [
    { decision: "in_excel", decided_by: users.accountant.id },
    { decision: "in_excel", decided_by: users.accountant.id },
    { decision: "not_in_excel", decided_by: users.ceo.id },
  ]);
  // "Not in Excel" never undoes a link the sync made
  await pool.query("UPDATE orders SET erp_matched_order_id = $2 WHERE id = $1", [orders.R2, `X1-SYNC-${stamp}`]);
  assert.equal((await apiRequest(`/api/excel-stopped/review/${orders.R2}`, { method: "POST", cookie: cookies.admin, body: { decision: "not_in_excel" } })).status, 404);
  assert.equal((await pool.query("SELECT erp_matched_order_id FROM orders WHERE id = $1", [orders.R2])).rows[0].erp_matched_order_id, `X1-SYNC-${stamp}`);
  await pool.query("UPDATE orders SET erp_matched_order_id = NULL WHERE id = $1", [orders.R2]);
});

test("stopped, syncs: a re-push of the same old workbook does not move the stop; every Excel push and 'Sync now' get 423 and change nothing", async () => {
  const before = (await apiRequest("/api/excel-stopped", { cookie: cookies.admin })).data.excel_stopped;
  // the bot's "Sync now" pushed the same old file again 10 days ago: a new run, the same workbook date
  await pool.query("INSERT INTO erp_sync_runs (at, workbook_modified_at, workbook_name) SELECT now() - interval '10 days', workbook_modified_at, workbook_name FROM erp_sync_runs ORDER BY at LIMIT 1");
  await setStopped("admin", false);
  const again = await setStopped("admin", true);
  assert.equal(new Date(again.data.excel_stopped.at).getTime(), new Date(before.at).getTime(), "the first run of the newest workbook");
  const key = "x1-made-up-sync-key-0123456789";
  const saved = process.env.ERP_SYNC_KEY;
  process.env.ERP_SYNC_KEY = key;
  try {
    const { rows: [p0] } = await pool.query("SELECT synced_at, stock_qty FROM products WHERE id = $1", [product.id]);
    for (const path of ["/api/erp-sync", "/api/erp-sync/cashflow-ledger", "/api/erp-sync/purchases", "/api/erp-sync/daily-report"]) {
      const r = await apiRequest(path, { method: "POST", headers: { "X-Sync-Key": key }, body: { customers: [], products: [] } });
      assert.equal(r.status, 423, path);
      assert.equal(r.data.code, "excel_stopped", path);
      assert.match(r.data.error, /Excel is marked stopped/);
    }
    const { rows: [p1] } = await pool.query("SELECT synced_at, stock_qty FROM products WHERE id = $1", [product.id]);
    assert.deepEqual(p1, p0, "products untouched");
    assert.equal((await pool.query("SELECT erp_matched_order_id FROM orders WHERE id = $1", [orders.E])).rows[0].erp_matched_order_id, null, "no auto-match ran");
  } finally {
    if (saved === undefined) delete process.env.ERP_SYNC_KEY;
    else process.env.ERP_SYNC_KEY = saved;
  }
  const now = await apiRequest("/api/erp-sync/request", { method: "POST", cookie: cookies.admin });
  assert.equal(now.status, 423, "Sync now refused");
});

test("stopped, stock: a shelf count typed after the stop is the new baseline (50 typed, 30 delivered before it, 5 after: 45)", async () => {
  const shelf = await createProduct();
  await pool.query(`UPDATE products SET stock_qty = 50, stock_changed_at = now() - interval '10 days', synced_at = ${STOP} WHERE id = $1`, [shelf.id]);
  const line = async (when, qty) => {
    const id = await deliveredOrder(custA, when, { total: qty * 1000 });
    await pool.query("INSERT INTO order_items (order_id, product_id, product_name, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, 'x', 1000, $3, $4)", [id, shelf.id, qty, qty * 1000]);
    return id;
  };
  const beforeEdit = await line("now() - interval '20 days'", 30);
  const afterEdit = await line("now() - interval '5 days'", 5);
  const { rows: [r] } = await pool.query(`SELECT ${APP_STOCK_SQL} AS app, ${freeStockSql()} AS free FROM products p WHERE p.id = $1`, [shelf.id]);
  assert.deepEqual([Number(r.app), Number(r.free)], [45, 45]);
  // the deliveries stay in the debt (the baseline is about the shelf only)
  assert.equal((await liveOf(custA)).orders_not_in_excel_amd, 50000 + 35000);
  await pool.query("DELETE FROM orders WHERE id = ANY($1)", [[beforeEdit, afterEdit]]);
});

test("stopped, debt lists: a customer with no Excel row who buys 300,000 after the stop is on Debt balances, the debt report and its totals, and gets a collection task", async () => {
  const custD = await createCustomer({ created_by: users.rep.id, assigned_manager_id: users.rep.id, erp_customer_id: `X1D${stamp}` });
  const big = await deliveredOrder(custD, "now() - interval '70 days'", { total: 300000 });
  const balances = await apiRequest("/api/debt-balances", { cookie: cookies.admin });
  assert.equal(balances.status, 200);
  const row = balances.data.rows.find((x) => x.internal_customer_id === custD.id);
  assert.ok(row, "on Debt balances");
  assert.equal(Number(row.remaining_balance), 300000);
  assert.ok(row.oldest_due_days > 0, "overdue: 70 days on a 45-day term");
  const report = await apiRequest("/api/reports/customer-debt", { cookie: cookies.admin });
  assert.equal(report.status, 200);
  const rr = report.data.customers.find((x) => x.customer_id === custD.id);
  assert.ok(rr, "in the customer-debt report");
  assert.equal(Number(rr.estimated_debt_amd), 300000);
  assert.ok(report.data.totals.total_debt_amd >= 300000);
  // a customer with no Excel row whose app orders are paid is not listed
  assert.ok(!balances.data.rows.some((x) => x.internal_customer_id === custB.id && x.remaining_balance === 0));
  await createDebtCollectionTasks(new Date(), { notify: false });
  const task = (await pool.query("SELECT id, status, assignee_id FROM tasks WHERE customer_id = $1 AND auto_kind = 'debt_collection'", [custD.id])).rows;
  assert.equal(task.length, 1);
  assert.equal(task[0].status, "open");
  assert.equal(task[0].assignee_id, users.rep.id);
  // the next run keeps it (no Excel row is not "paid up" any more)
  await createDebtCollectionTasks(new Date(), { notify: false });
  assert.equal((await pool.query("SELECT status FROM tasks WHERE id = $1", [task[0].id])).rows[0].status, "open");
  // paid in the app: the task closes on the live debt
  const pay = await cashPayment(custD, "now() - interval '1 day'", 300000);
  await createDebtCollectionTasks(new Date(), { notify: false });
  assert.equal((await pool.query("SELECT status, outcome FROM tasks WHERE id = $1", [task[0].id])).rows[0].status, "done");
  await pool.query("DELETE FROM tasks WHERE customer_id = $1", [custD.id]);
  await pool.query("DELETE FROM payments WHERE id = $1", [pay]);
  await pool.query("DELETE FROM orders WHERE id = $1", [big]);
});

// ---- second review (stopped) -------------------------------------------------------------------------------------------------------
const liveDebtOfRow = async (c, excelDebt) => (await liveDebtMap(pool, [{ id: c.id, erp_customer_id: c.erp_customer_id, debt_amd: excelDebt, credit_term_days: 45 }], yerevanToday())).get(c.id);
async function decidedReturn(customer, orderId, credit, decidedSql) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO order_returns (order_id, customer_id, kind, status, reason, order_status_at_request, credit_amd, requested_by, requested_at, decided_at)
     VALUES ($1, $2, 'return', 'approved', 'quality', 'delivered', $3, $4, ${decidedSql} - interval '1 hour', ${decidedSql}) RETURNING id`,
    [orderId, customer.id, credit, users.rep.id]
  );
  return r.id;
}
async function excelRow(customer, debt) {
  await pool.query(`INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, synced_at) VALUES ($1, 'x', $2, ${STOP})`, [customer.erp_customer_id, debt]);
}
const dropExcelRows = (...cs) => pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = ANY($1)", [cs.map((c) => c.erp_customer_id)]);

test("stopped, returns: a return decided after the stop on an order the Excel held lowers the debt once (matched order; 'Already in Excel' by the review)", async () => {
  // A: an order of 300,000 delivered before the stop, matched by the sync; the Excel debt holds it; a 100,000 return decided after the stop
  const custR = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1R${stamp}` });
  await excelRow(custR, 300000);
  const matched = await deliveredOrder(custR, `${STOP} - interval '20 days'`, { total: 300000 });
  await pool.query("UPDATE orders SET erp_matched_order_id = $2 WHERE id = $1", [matched, `X1-RM-${stamp}`]);
  await decidedReturn(custR, matched, 100000, "now() - interval '10 days'");
  assert.equal((await liveDebtOfRow(custR, 300000)).debt_amd, 200000);
  assert.equal((await pendingCreditFor(custR.id)).amd, 0, "not shown again as a separate credit");
  assert.deepEqual(await liveBalances(pool, [{ customerId: custR.id }]), [200000]);
  // a return decided BEFORE the stop stays a pending credit (the Excel may have booked it), as always
  const older = await deliveredOrder(custR, `${STOP} - interval '40 days'`, { total: 50000 });
  await pool.query("UPDATE orders SET erp_matched_order_id = $2 WHERE id = $1", [older, `X1-RO-${stamp}`]);
  await decidedReturn(custR, older, 20000, `${STOP} - interval '30 days'`);
  assert.equal((await liveDebtOfRow(custR, 300000)).debt_amd, 200000);
  assert.equal((await pendingCreditFor(custR.id)).amd, 20000);
  // B: an order in the review window with a return decided after the stop; the review says the Excel had it
  const custS = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1S${stamp}` });
  await excelRow(custS, 300000);
  const reviewed = await deliveredOrder(custS, atNoon(`${LAST_DAY} - 5`), { total: 300000 });
  await decidedReturn(custS, reviewed, 100000, "now() - interval '5 days'");
  assert.equal((await liveDebtOfRow(custS, 300000)).debt_amd, 500000, "before the review: the order (less its return) on top of the Excel");
  assert.equal((await pendingCreditFor(custS.id)).amd, 0, "the return is inside the order's line");
  assert.equal((await apiRequest(`/api/excel-stopped/review/${reviewed}`, { method: "POST", cookie: cookies.accountant, body: { decision: "in_excel" } })).status, 200);
  assert.equal((await liveDebtOfRow(custS, 300000)).debt_amd, 200000, "after: the Excel's 300,000 less the return");
  assert.equal((await pendingCreditFor(custS.id)).amd, 0);
  // a no-row customer: the credit of a return of a live order is shown once (inside the order), not again as a pending credit
  const custN = await createCustomer({ created_by: users.rep.id });
  const own = await deliveredOrder(custN, "now() - interval '20 days'", { total: 80000 });
  await decidedReturn(custN, own, 30000, "now() - interval '15 days'");
  assert.equal((await liveDebtOfRow(custN, null)).debt_amd, 50000);
  assert.equal((await pendingCreditFor(custN.id)).amd, 0);
  await dropExcelRows(custR, custS);
});

test("stopped, payments: a payment after the stop is not matched with an old Excel line of the same amount", async () => {
  const custH = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1H${stamp}` });
  await excelRow(custH, 100000);
  await pool.query(`INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, ((${STOP}) AT TIME ZONE 'Asia/Yerevan')::date - 4, 100000)`, [custH.erp_customer_id]);
  await cashPayment(custH, `${STOP} + interval '2 days'`, 100000);
  const l = await liveDebtOfRow(custH, 100000);
  assert.deepEqual([l.debt_amd, l.payments_not_in_excel_amd], [0, 100000]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = $1", [custH.erp_customer_id]);
  await dropExcelRows(custH);
});

test("stopped, stock: packed before a shelf count, delivered after it, is not subtracted twice (100, packed 10 -> 90, count 90, delivered -> 90)", async () => {
  const shelf = await createProduct();
  await pool.query(`UPDATE products SET stock_qty = 100, stock_changed_at = ${STOP} - interval '30 days', synced_at = ${STOP} WHERE id = $1`, [shelf.id]);
  const stockOf = async () => {
    const { rows: [r] } = await pool.query(`SELECT ${APP_STOCK_SQL} AS app, ${freeStockSql()} AS free FROM products p WHERE p.id = $1`, [shelf.id]);
    return [Number(r.app), Number(r.free)];
  };
  const { rows: [o] } = await pool.query(
    "INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, updated_at) VALUES ($1, $2, 'packed_stock_out', 10000, $3, now() - interval '5 days') RETURNING id",
    [custA.id, users.rep.id, `X1-PK-${stamp}`]
  );
  trackOrder(o.id);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_name, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, 'x', 1000, 10, 10000)", [o.id, shelf.id]);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at, changed_by) VALUES ($1, 'confirmed', 'packed_stock_out', now() - interval '5 days', $2)", [o.id, users.admin.id]);
  assert.deepEqual(await stockOf(), [90, 90], "packed and out");
  await pool.query("UPDATE products SET stock_qty = 90, stock_changed_at = now() - interval '3 days' WHERE id = $1", [shelf.id]);
  assert.deepEqual(await stockOf(), [90, 90], "the count holds the packed goods already");
  await pool.query("UPDATE orders SET status = 'delivered', updated_at = now() - interval '1 day' WHERE id = $1", [o.id]);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at, changed_by) VALUES ($1, 'packed_stock_out', 'delivered', now() - interval '1 day', $2)", [o.id, users.admin.id]);
  assert.deepEqual(await stockOf(), [90, 90], "delivered after the count: not again");
  await pool.query("DELETE FROM orders WHERE id = $1", [o.id]);
});

test("stopped, task auto-complete: a customer with no Excel row owing 500,000 who pays 1,000 keeps the task open", async () => {
  const custT = await createCustomer({ created_by: users.rep.id, assigned_manager_id: users.rep.id });
  await deliveredOrder(custT, "now() - interval '60 days'", { total: 500000 });
  const { rows: [t] } = await pool.query(
    "INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, due_is_next_visit, auto_kind) VALUES ('debt', $1, $2, $3, current_date, false, 'debt_collection') RETURNING id",
    [users.sales_director.id, users.rep.id, custT.id]
  );
  await cashPayment(custT, "now()", 1000);
  assert.equal(await autoCompleteCollectionTasks({ customerId: custT.id, actorId: users.rep.id, amountAmd: 1000 }), 0);
  assert.deepEqual((await pool.query("SELECT status, outcome FROM tasks WHERE id = $1", [t.id])).rows[0], { status: "open", outcome: null });
  await pool.query("DELETE FROM tasks WHERE id = $1", [t.id]);
});

test("stopped, no Excel row: the debt statement, the visit priorities and the credit-limit suggestions use the app's own debt", async () => {
  const custV = await createCustomer({ created_by: users.rep.id, assigned_manager_id: users.rep.id });
  await deliveredOrder(custV, "now() - interval '70 days'", { total: 300000 });
  const statement = await liveDebtForStatement(pool, { customerId: custV.id, erpCustomerId: null, excelDebt: null, termDays: 45, today: yerevanToday() });
  assert.equal(statement.debt_amd, 300000);
  assert.ok(statement.aging.invoices.length >= 1);
  const pdf = await apiRequest(`/api/customers/${custV.id}/debt-statement`, { cookie: cookies.admin });
  assert.equal(pdf.status, 200, "a statement, not 'no outstanding debt'");
  const picks = await visitPriorities(users.rep.id, 50);
  const mine = picks.find((x) => x.id === custV.id || x.customer_id === custV.id);
  assert.ok(mine, "on the rep's priorities");
  assert.ok(JSON.stringify(mine).includes('"debt"'), "for its overdue debt");
  const suggestions = await creditLimitSuggestions(pool);
  assert.equal(suggestions.find((x) => x.customer_id === custV.id)?.debt_amd, 300000);
});

test("stopped, debt tasks: closed as cancelled by the Excel review (no money), done/paid by a small payment that cleared the overdue part", async () => {
  // the review: the Excel's debt is 0 and the 50,000 order in the review window was in fact in it
  const custQ = await createCustomer({ created_by: users.rep.id, assigned_manager_id: users.rep.id, erp_customer_id: `X1Q${stamp}` });
  await excelRow(custQ, 0);
  const inWindow = await deliveredOrder(custQ, atNoon(`${LAST_DAY} - 4`), { total: 50000 });
  // a small payment: 15,000 overdue + 100,000 not due yet, the customer pays 15,000
  const custW = await createCustomer({ created_by: users.rep.id, assigned_manager_id: users.rep.id });
  await deliveredOrder(custW, "now() - interval '60 days'", { total: 15000 });
  await deliveredOrder(custW, "now() - interval '5 days'", { total: 100000 });
  await createDebtCollectionTasks(new Date(), { notify: false });
  const taskOf = async (c) => (await pool.query("SELECT id, status, outcome, completion_note FROM tasks WHERE customer_id = $1 AND auto_kind = 'debt_collection'", [c.id])).rows[0];
  assert.equal((await taskOf(custQ))?.status, "open");
  assert.equal((await taskOf(custW))?.status, "open");
  await apiRequest(`/api/excel-stopped/review/${inWindow}`, { method: "POST", cookie: cookies.accountant, body: { decision: "in_excel" } });
  await cashPayment(custW, "now()", 15000);
  await createDebtCollectionTasks(new Date(), { notify: false });
  const q = await taskOf(custQ);
  assert.deepEqual([q.status, q.outcome, q.completion_note], ["cancelled", null, SETTLED_BY_REVIEW_NOTE]);
  const w = await taskOf(custW);
  assert.deepEqual([w.status, w.outcome], ["done", "paid"]);
  await pool.query("DELETE FROM tasks WHERE customer_id = ANY($1)", [[custQ.id, custW.id]]);
  await dropExcelRows(custQ);
});

test("stopped, lists: Debt balances shows a no-row customer who is only in advance; the Ask-KAD channel filter falls back to the app's channel", async () => {
  const custAdv = await createCustomer({ created_by: users.rep.id, sales_channel: "retail" });
  await cashPayment(custAdv, "now() - interval '3 days'", 40000);
  const rows = (await apiRequest("/api/debt-balances", { cookie: cookies.admin })).data.rows;
  const adv = rows.find((x) => x.internal_customer_id === custAdv.id);
  assert.ok(adv, "listed");
  assert.equal(adv.advance_amd, 40000);
  const { runTool } = await import("../../src/team/askKad/tools.js");
  const custCh = await createCustomer({ created_by: users.rep.id, sales_channel: `X1CH${stamp}` });
  await deliveredOrder(custCh, "now() - interval '10 days'", { total: 7000 });
  const out = await runTool("debt", { channel: `X1CH${stamp}` }, { db: pool, today: yerevanToday() });
  assert.equal(JSON.parse(out.content).total_debt_amd, 7000, "found through the app's channel");
});

test("stopped, reconciler: a delivery after the Excel's last order day (before the stop) is not 'missing from Excel'", async () => {
  const saved = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '13 days', excel_last_order_day = (now() AT TIME ZONE 'Asia/Yerevan')::date - 15, excel_stopped_set_at = now() WHERE id = 1");
  forgetExcelStopped();
  try {
    const custL = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1L${stamp}` });
    await deliveredOrder(custL, "now() - interval '14 days'", { total: 11000 }); // after the last order day, before the stop
    await deliveredOrder(custL, "now() - interval '20 days'", { total: 22000 }); // before the last order day: Excel should have it
    const items = (await reconcile(pool)).modules.orders.items.filter((i) => i.customer_erp_id === custL.erp_customer_id).map((i) => i.amount_amd);
    assert.deepEqual(items, [22000]);
  } finally {
    await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [saved.excel_stopped_at, saved.excel_last_order_day, saved.excel_stopped_set_at]);
    forgetExcelStopped();
  }
});

test("stopped: Excel's old prices are neither taken per record nor handed back (409)", async () => {
  const take = await apiRequest("/api/settings/excel-sync/product_prices/take-excel", { method: "POST", cookie: cookies.admin, body: { ids: [product.id] } });
  assert.deepEqual([take.status, take.data.code], [409, "excel_stopped"]);
  const back = await apiRequest("/api/settings/excel-sync/product_prices/hand-back", { method: "POST", cookie: cookies.admin, body: { ids: [product.id] } });
  assert.deepEqual([back.status, back.data.code], [409, "excel_stopped"]);
});

test("stopped, returns before the stop never booked: on the review card; 'Already in Excel' hides the credit, 'Not in Excel' takes it off the debt; the stock never moves", async () => {
  const custRR = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1RR${stamp}` });
  await excelRow(custRR, 300000);
  const shelf = await createProduct();
  await pool.query(`UPDATE products SET stock_qty = 100, stock_changed_at = ${STOP} - interval '60 days', synced_at = ${STOP} WHERE id = $1`, [shelf.id]);
  const held = await deliveredOrder(custRR, atNoon(`${LAST_DAY} - 20`), { total: 300000 });
  await pool.query("UPDATE orders SET erp_matched_order_id = $2 WHERE id = $1", [held, `X1-RR-${stamp}`]);
  const returnAt = atNoon(`${LAST_DAY} - 3`);
  const ret = await decidedReturn(custRR, held, 50000, returnAt);
  await pool.query(`UPDATE order_returns SET status = 'done', received_at = ${returnAt} WHERE id = $1`, [ret]);
  await pool.query("INSERT INTO order_return_items (return_id, product_id, product_name, quantity, unit_credit_amd, line_credit_amd, condition) VALUES ($1, $2, 'x', 5, 10000, 50000, 'good')", [ret, shelf.id]);
  const tooOld = await decidedReturn(custRR, held, 7000, atNoon(`${LAST_DAY} - 20`)); // before the window: not on the card
  const shelfStock = async () => Number((await pool.query(`SELECT ${APP_STOCK_SQL} AS s FROM products p WHERE p.id = $1`, [shelf.id])).rows[0].s);
  const decide = (role, id, decision) => apiRequest(`/api/excel-stopped/review/return/${id}`, { method: "POST", cookie: cookies[role], body: { decision } });
  // undecided: a pending credit as before, no debt change; the good pieces are back on the shelf
  const card = await apiRequest("/api/excel-stopped/review", { cookie: cookies.accountant });
  const row = card.data.returns.find((x) => x.id === ret);
  assert.ok(row, "on the review card");
  assert.deepEqual([row.credit_amd, row.pieces, row.decision], [50000, 5, null]);
  assert.ok(!card.data.returns.some((x) => x.id === tooOld));
  assert.equal((await pendingCreditFor(custRR.id)).amd, 57000);
  assert.equal((await liveDebtOfRow(custRR, 300000)).debt_amd, 300000);
  assert.equal(await shelfStock(), 105);
  // who may decide: the same roles as the deliveries
  for (const role of ["sales_manager", "warehouse_manager", "sales_director"]) assert.equal((await decide(role, ret, "in_excel")).status, 403, role);
  assert.equal((await decide("accountant", tooOld, "in_excel")).status, 404);
  assert.equal((await decide("accountant", ret, "maybe")).status, 400);
  // "Already in Excel": the credit is in the Excel's last debt -- not pending any more, the debt and the stock unchanged; a double tap is the same
  assert.equal((await decide("accountant", ret, "in_excel")).data.row.decision, "in_excel");
  assert.equal((await decide("accountant", ret, "in_excel")).status, 200);
  assert.equal((await pendingCreditFor(custRR.id)).amd, 7000);
  assert.equal((await liveDebtOfRow(custRR, 300000)).debt_amd, 300000);
  assert.equal(await shelfStock(), 105);
  // "Not in Excel": the live debt takes the credit off from now on; still not pending; the stock unchanged
  assert.equal((await decide("ceo", ret, "not_in_excel")).data.row.decision, "not_in_excel");
  assert.equal((await decide("admin", ret, "not_in_excel")).status, 200);
  assert.equal((await liveDebtOfRow(custRR, 300000)).debt_amd, 250000);
  assert.deepEqual(await liveBalances(pool, [{ customerId: custRR.id }]), [250000]);
  assert.equal((await pendingCreditFor(custRR.id)).amd, 7000);
  assert.equal(await shelfStock(), 105);
  assert.equal((await pool.query("SELECT recorded_at FROM order_returns WHERE id = $1", [ret])).rows[0].recorded_at, null, "recorded_at never touched");
  const log = (await pool.query("SELECT decision, decided_by FROM excel_stop_reviews WHERE return_id = $1 ORDER BY id", [ret])).rows;
  assert.deepEqual(log.map((x) => x.decision), ["in_excel", "in_excel", "not_in_excel", "not_in_excel"]);
  assert.deepEqual(log.map((x) => x.decided_by), [users.accountant.id, users.accountant.id, users.ceo.id, users.admin.id]);
  await dropExcelRows(custRR);
});

// ---- third review (stopped) --------------------------------------------------------------------------------------------------------
test("stopped, returns: 'Recorded in Excel' is refused (409) and cannot erase the credit -- not even a stray manual mark from an old phone", async () => {
  const custZ = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1Z${stamp}` });
  await excelRow(custZ, 100000);
  const held = await deliveredOrder(custZ, `${STOP} - interval '30 days'`, { total: 100000 });
  await pool.query("UPDATE orders SET erp_matched_order_id = $2 WHERE id = $1", [held, `X1-ZM-${stamp}`]);
  const ret = await decidedReturn(custZ, held, 3000, "now() - interval '2 days'");
  assert.equal((await liveDebtOfRow(custZ, 100000)).debt_amd, 97000);
  const tap = await apiRequest(`/api/returns/${ret}/recorded`, { method: "POST", cookie: cookies.accountant });
  assert.deepEqual([tap.status, tap.data.code], [409, "excel_stopped"]);
  assert.equal((await liveDebtOfRow(custZ, 100000)).debt_amd, 97000);
  // an old phone's mark written anyway (made by hand after the stop): ignored
  await pool.query("UPDATE order_returns SET recorded_at = now(), recorded_via = 'manual' WHERE id = $1", [ret]);
  assert.equal((await liveDebtOfRow(custZ, 100000)).debt_amd, 97000);
  assert.equal((await pendingCreditFor(custZ.id)).amd, 0);
  // the Returns screen: nothing to record, and it knows Excel is stopped (the Record button is hidden)
  const counts = (await apiRequest("/api/returns/counts", { cookie: cookies.accountant })).data;
  assert.deepEqual([counts.to_record, counts.excel_stopped], [0, true]);
  // Debt balances explains the gap with the returns part
  const row = (await apiRequest("/api/debt-balances", { cookie: cookies.admin })).data.rows.find((x) => x.internal_customer_id === custZ.id);
  assert.equal(row.returns_not_in_excel_amd, 3000);
  await dropExcelRows(custZ);
});

test("stopped and live: the customer list never shows a rep the debt of an office customer he does not own", async () => {
  const office = await createCustomer({ created_by: users.admin.id, assigned_manager_id: users.admin.id });
  await pool.query("UPDATE customers SET checkin_for_all = true WHERE id = $1", [office.id]);
  await deliveredOrder(office, "now() - interval '20 days'", { total: 777000 });
  const listed = async () => (await apiRequest("/api/customers?include_debt=1", { cookie: cookies.sales_manager })).data;
  const find = (data) => (Array.isArray(data) ? data : data.customers ?? data.rows ?? []).find((x) => x.id === office.id);
  const stoppedRow = find(await listed());
  assert.ok(stoppedRow, "the office is on the rep's list");
  assert.equal(stoppedRow.debt_amd, null, "stopped: no debt");
  await setStopped("admin", false);
  try {
    assert.equal(find(await listed()).debt_amd, null, "live: no debt");
  } finally {
    await setStopped("admin", true);
  }
  // the admin does see it
  assert.equal(find((await apiRequest("/api/customers?include_debt=1", { cookie: cookies.admin })).data).debt_amd, 777000);
  await pool.query("UPDATE customers SET checkin_for_all = false WHERE id = $1", [office.id]);
});

test("stopped: the manual Excel uploads (Cashflow workbook, Purchase_IN) answer 423 and write nothing", async () => {
  const before = (await pool.query("SELECT (SELECT count(*) FROM cash_entries)::int AS cash, (SELECT count(*) FROM erp_purchase_lines)::int AS purchases")).rows[0];
  for (const path of ["/api/cashflow/import", "/api/purchases/import-excel"]) {
    const form = new FormData();
    form.set("file", new Blob([Buffer.from("not really a workbook")], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "made-up.xlsx");
    const r = await apiFormRequest(path, { form, cookie: cookies.admin });
    assert.deepEqual([r.status, r.data?.code], [423, "excel_stopped"], path);
  }
  const after = (await pool.query("SELECT (SELECT count(*) FROM cash_entries)::int AS cash, (SELECT count(*) FROM erp_purchase_lines)::int AS purchases")).rows[0];
  assert.deepEqual(after, before);
  assert.equal((await apiRequest("/api/cashflow/meta", { cookie: cookies.admin })).data.excel_stopped, true, "the Cashflow screen hides its import");
});

test("stopped, no ERP code: the card's app-orders-paid and the map's debt flags include the customer", async () => {
  const custE = await createCustomer({ created_by: users.rep.id, assigned_manager_id: users.rep.id });
  const o = await deliveredOrder(custE, "now() - interval '70 days'", { total: 33000 });
  const paid = await apiRequest(`/api/customers/${custE.id}/app-orders-paid`, { cookie: cookies.admin });
  assert.ok(paid.data.live, "computed");
  assert.equal(paid.data.orders[o].unpaid_amd, 33000);
  const flags = (await apiRequest("/api/customers/debt-flags", { cookie: cookies.admin })).data;
  assert.equal(flags.find((f) => f.customer_id === custE.id)?.debt_amd, 33000);
});

test("stopped: linking an order delivered after the stop to an Excel order by hand is refused (409)", async () => {
  const late = await deliveredOrder(custA, "now() - interval '3 days'", { total: 1000 });
  const r = await apiRequest(`/api/orders/${late}/link-erp`, { method: "POST", cookie: cookies.admin, body: { erp_order_id: `X1-EXCEL-${stamp}` } });
  assert.deepEqual([r.status, r.data.code], [409, "excel_stopped"]);
  assert.equal((await pool.query("SELECT erp_matched_order_id FROM orders WHERE id = $1", [late])).rows[0].erp_matched_order_id, null);
  await pool.query("DELETE FROM orders WHERE id = $1", [late]);
});

test("stopped, hand link of a pre-stop delivery: a return decided BEFORE the stop is booked by the Excel order, one decided AFTER keeps its credit (4th review M-1)", async () => {
  const xo = `X1-LNK-${stamp}`;
  const o = await deliveredOrder(custA, `${STOP} - interval '5 days'`, { total: 100000 });
  await pool.query(`INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd) VALUES ($1, $2, ${LAST_DAY}, 100000), ($1, $2, ${LAST_DAY}, -30000)`, [ERP_A, xo]);
  const before = await decidedReturn(custA, o, 30000, `${STOP} - interval '2 days'`);
  const after = await decidedReturn(custA, o, 10000, "now() - interval '1 day'");
  const r = await apiRequest(`/api/orders/${o}/link-erp`, { method: "POST", cookie: cookies.admin, body: { erp_order_id: xo } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rec = async (id) => (await pool.query("SELECT recorded_at, recorded_via FROM order_returns WHERE id = $1", [id])).rows[0];
  assert.equal((await rec(before)).recorded_via, "erp", "the Excel order's -30,000 line holds it");
  assert.equal((await rec(after)).recorded_at, null, "the last workbook cannot hold a return decided after the stop");
  const { rows: [{ credited }] } = await pool.query(`SELECT COALESCE(sum(credit), 0)::int AS credited FROM (${RETURNS_AFTER_STOP_SQL}) x WHERE x.id = ANY($2)`, [[custA.id], [before, after]]);
  assert.equal(credited, 10000, "only the post-stop return lowers the live debt");
  await pool.query("DELETE FROM order_returns WHERE id = ANY($1)", [[before, after]]);
  await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [xo]);
});

test("stopped, hand link of an undelivered order: made before the stop it may be linked (it can be in the last workbook); made after, 409 (4th review L-1)", async () => {
  const mk = async (createdSql, code) => (await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, created_at, updated_at) VALUES ($1, $2, 'confirmed', 1000, $3, ${createdSql}, ${createdSql}) RETURNING id`,
    [custA.id, users.rep.id, code]
  )).rows[0].id;
  const early = await mk(`${STOP} - interval '2 days'`, `X1-${stamp}-EARLY`);
  const late = await mk("now() - interval '1 day'", `X1-${stamp}-LATE`);
  [early, late].forEach(trackOrder);
  const xo = `X1-CNF-${stamp}`;
  await pool.query(`INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd) VALUES ($1, $2, ${LAST_DAY}, 1000)`, [ERP_A, xo]);
  const no = await apiRequest(`/api/orders/${late}/link-erp`, { method: "POST", cookie: cookies.admin, body: { erp_order_id: xo } });
  assert.deepEqual([no.status, no.data.code], [409, "excel_stopped"]);
  assert.match(no.data.error, /made after the stop/);
  const yes = await apiRequest(`/api/orders/${early}/link-erp`, { method: "POST", cookie: cookies.admin, body: { erp_order_id: xo } });
  assert.equal(yes.status, 200, JSON.stringify(yes.data));
  assert.equal((await pool.query("SELECT erp_matched_order_id FROM orders WHERE id = $1", [early])).rows[0].erp_matched_order_id, xo);
  await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [xo]);
});

test("a product saved with the same stock keeps its stock-changed moment; a real change moves it", async () => {
  const p = await createProduct();
  await pool.query("UPDATE products SET stock_qty = 100, stock_changed_at = now() - interval '200 days' WHERE id = $1", [p.id]);
  const changedAt = async () => (await pool.query("SELECT stock_changed_at FROM products WHERE id = $1", [p.id])).rows[0].stock_changed_at.getTime();
  const old = await changedAt();
  assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: cookies.admin, body: { stock_qty: 100 } })).status, 200);
  assert.equal(await changedAt(), old, "the same number: no new baseline");
  assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: cookies.admin, body: { stock_qty: 101 } })).status, 200);
  assert.ok((await changedAt()) > old, "a real change: a new baseline");
});

// ---- Codex review of #826 (stopped) ------------------------------------------------------------------------------------------------
async function withEarlyCutover(fn) {
  const before = (await pool.query("SELECT payments_cutover FROM app_settings WHERE id = 1")).rows[0].payments_cutover;
  await pool.query("UPDATE app_settings SET payments_cutover = (now() - interval '200 days')::date WHERE id = 1");
  try {
    return await fn();
  } finally {
    await pool.query("UPDATE app_settings SET payments_cutover = $1 WHERE id = 1", [before]);
  }
}
const incomeCategory = async () => (await pool.query("SELECT id FROM cash_categories WHERE kind = 'income' ORDER BY (name = 'Oil order') DESC, id LIMIT 1")).rows[0].id;
async function cashRow(erp, amount, daySql, origin, account) {
  await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, origin)
     VALUES (${daySql}, $1, 'AMD', $1, $2, $3, $4, $5)`,
    [amount, await incomeCategory(), account, erp, origin]
  );
}
const STOP_DAY = `((${STOP}) AT TIME ZONE 'Asia/Yerevan')::date`;

test("stopped: a cash payment later on the stop's own day, paired with an app Cashflow row, is not matched with an older Excel line", async () => {
  await withEarlyCutover(async () => {
    const acc = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`X1 cash ${stamp}`])).rows[0].id;
    const custK = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1K${stamp}` });
    await excelRow(custK, 100000);
    await cashPayment(custK, `${STOP} + interval '1 second'`, 60000); // after the stop moment, on the stop's day
    await cashRow(custK.erp_customer_id, 60000, STOP_DAY, "manual", acc); // the accountant typed the same money on Cashflow
    await pool.query(`INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, ${STOP_DAY} - 3, 60000)`, [custK.erp_customer_id]);
    const l = await liveDebtOfRow(custK, 100000);
    assert.equal(l.debt_amd, 40000, "the payment lowers the debt once");
    await pool.query("DELETE FROM cash_entries WHERE erp_customer_id = $1", [custK.erp_customer_id]);
    await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = $1", [custK.erp_customer_id]);
    await dropExcelRows(custK);
  });
});

test("stopped: the customer-debt report lists a no-row customer who only paid in advance", async () => {
  const custAd = await createCustomer({ created_by: users.rep.id });
  await cashPayment(custAd, "now() - interval '4 days'", 40000);
  const r = await apiRequest("/api/reports/customer-debt?debt_only=0", { cookie: cookies.admin });
  assert.equal(r.status, 200);
  const row = r.data.customers.find((x) => x.customer_id === custAd.id);
  assert.ok(row, "listed");
  assert.equal(Number(row.advance_amd), 40000);
});

test("stopped: the books track never matches a bank payment made after the stop with an old Excel row; an app Cashflow row still dedupes it", async () => {
  await withEarlyCutover(async () => {
    const acc = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`X1 bank ${stamp}`])).rows[0].id;
    const custBk = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1BK${stamp}` });
    await excelRow(custBk, 100000);
    const bank = async (amount, whenSql) =>
      (await pool.query(
        `INSERT INTO customer_payments (customer_id, customer_name_snapshot, erp_customer_id_snapshot, amount_amd, paid_at, pay_day, method, collected_by, source, created_by)
         VALUES ($1, 'x', $2, $3, ${whenSql}, ((${whenSql}) AT TIME ZONE 'Asia/Yerevan')::date, 'bank', $4, 'app', $4) RETURNING id`,
        [custBk.id, custBk.erp_customer_id, amount, users.admin.id]
      )).rows[0].id;
    await cashRow(custBk.erp_customer_id, 50000, `${STOP_DAY} - 2`, "excel", acc); // the Excel's income row, two days before the stop
    const after = await bank(50000, `${STOP} + interval '1 day'`);
    await runBooks();
    const state = (await pool.query("SELECT books_state FROM customer_payments WHERE id = $1", [after])).rows[0].books_state;
    assert.equal(state, "open", "not matched with the Excel row");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM payment_book_links WHERE payment_id = $1", [after])).rows[0].n, 0);
    assert.equal((await liveDebtOfRow(custBk, 100000)).debt_amd, 50000);
    // a payment matched before this fix (books_state 'matched' with the Excel row only) still counts
    await pool.query("UPDATE customer_payments SET books_state = 'matched' WHERE id = $1", [after]);
    assert.equal((await liveDebtOfRow(custBk, 100000)).debt_amd, 50000);
    await pool.query("UPDATE customer_payments SET books_state = 'open' WHERE id = $1", [after]);
    // the same money typed on Cashflow by the accountant: booked with that app row, counted once
    const deduped = await bank(30000, `${STOP} + interval '2 days'`);
    await cashRow(custBk.erp_customer_id, 30000, `${STOP_DAY} + 2`, "manual", acc);
    await runBooks();
    assert.equal((await pool.query("SELECT books_state FROM customer_payments WHERE id = $1", [deduped])).rows[0].books_state, "matched", "booked with the app row");
    assert.equal((await pool.query("SELECT books_state FROM customer_payments WHERE id = $1", [after])).rows[0].books_state, "open");
    assert.equal((await liveDebtOfRow(custBk, 100000)).debt_amd, 20000, "100,000 - 50,000 - 30,000 (once)");
    await pool.query("DELETE FROM payment_book_links WHERE payment_id IN (SELECT id FROM customer_payments WHERE customer_id = $1)", [custBk.id]);
    await pool.query("DELETE FROM customer_payments WHERE customer_id = $1", [custBk.id]);
    await pool.query("DELETE FROM cash_entries WHERE erp_customer_id = $1", [custBk.erp_customer_id]);
    await dropExcelRows(custBk);
  });
});

test("Excel live again: every number goes back to the old rule", async () => {
  assert.equal((await setStopped("admin", false)).status, 200);
  assert.equal(await stockNow(), 88);
  assert.equal((await liveOf(custA)).debt_amd, 150000);
  assert.equal(await liveOf(custB), null);
  assert.equal((await apiRequest(`/api/excel-stopped/review/${orders.R1}`, { method: "POST", cookie: cookies.admin, body: { decision: "in_excel" } })).status, 409);
});

test("the deploy probe: an unmatched payment that had expired before the stop was set stays expired (Excel 100,000, 25,000 paid 68 days ago, stop 13 days ago)", async () => {
  const custP = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X1P${stamp}` });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, synced_at) VALUES ($1, 'x', 100000, now() - interval '13 days')", [custP.erp_customer_id]);
  await cashPayment(custP, "now() - interval '68 days'", 25000);
  const probe = async () => (await liveDebtMap(pool, [{ id: custP.id, erp_customer_id: custP.erp_customer_id, debt_amd: 100000, credit_term_days: 45 }], yerevanToday())).get(custP.id).debt_amd;
  assert.equal(await probe(), 100000, "before the deploy");
  // the newest workbook arrived 13 days ago; the stop is set now (the deploy)
  await pool.query("INSERT INTO erp_sync_runs (at, workbook_modified_at, workbook_name) VALUES (now() - interval '13 days', now() - interval '13 days 2 hours', 'made-up-2.xlsx')");
  assert.equal((await setStopped("admin", true)).status, 200);
  assert.equal(await probe(), 100000, "after the deploy: not brought back to life");
  await setStopped("admin", false);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [custP.erp_customer_id]);
});

test("migration 266 sets the stop once: the first run of the newest workbook, its last order day up to that day, only when older than 7 days", async () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, "266_excel_stopped.sql"), "utf8");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
    await client.query("DELETE FROM erp_sync_runs");
    await client.query(`INSERT INTO erp_sync_runs (at, workbook_modified_at) VALUES
      (now() - interval '40 days', now() - interval '41 days'),
      (now() - interval '30 days', now() - interval '31 days'),
      (now() - interval '3 days', now() - interval '31 days')`); // a "Sync now" re-push of the same old file 3 days ago
    await client.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd) VALUES ($1, $2, CURRENT_DATE, 1)", [ERP_OTHER, `X1-MIG-${stamp}`]);
    await client.query(sql);
    const { rows: [s] } = await client.query(
      `SELECT excel_stopped_at = (SELECT min(at) FROM erp_sync_runs WHERE at < now() - interval '20 days' AND at > now() - interval '35 days') AS first_run,
              excel_last_order_day <= ((now() - interval '30 days') AT TIME ZONE 'Asia/Yerevan')::date AS bounded,
              excel_stopped_set_at > now() - interval '1 minute' AS set_now
         FROM app_settings WHERE id = 1`
    );
    assert.deepEqual(s, { first_run: true, bounded: true, set_now: true });
    // the newest run has no file date (L2): the stop is that run itself, not an older workbook's first run
    await client.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
    await client.query("DELETE FROM erp_sync_runs WHERE at > now() - interval '7 days'");
    await client.query("INSERT INTO erp_sync_runs (at, workbook_modified_at) VALUES (now() - interval '12 days', NULL)");
    await client.query(sql);
    assert.equal((await client.query("SELECT excel_stopped_at = (SELECT max(at) FROM erp_sync_runs) AS newest FROM app_settings WHERE id = 1")).rows[0].newest, true);
    // a newer workbook yesterday: Excel is live, left alone
    await client.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
    await client.query("INSERT INTO erp_sync_runs (at, workbook_modified_at) VALUES (now() - interval '1 day', now() - interval '1 day')");
    await client.query(sql);
    assert.equal((await client.query("SELECT excel_stopped_at FROM app_settings WHERE id = 1")).rows[0].excel_stopped_at, null);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
