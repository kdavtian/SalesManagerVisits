// "Compare with Excel", the payments (server/src/reports/excelComparePayments.js): which customer payments of the workbook the app's debt
// does not know. Runs alone (isolated-tests.txt): it sets the one company-wide "Excel stopped" setting.
import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, loginAs, apiFormRequest } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { pairPayments, comparePayments } from "../../src/reports/excelComparePayments.js";
import { liveAdjustments } from "../../src/money/liveDebt.js";

const KEY = Date.now().toString(36).slice(-6);
const PERIOD = { from: "2026-12-01", to: "2026-12-31" };
const noon = (day) => `${day}T12:00:00+04:00`;
let admin, rep, cat, desk;
let seq = 0;

async function setStopped(on) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = '2026-12-11T06:00:00Z', excel_last_order_day = '2026-12-09', excel_stopped_set_at = '2026-12-11T06:00:00Z' WHERE id = 1");
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
}
test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  cat = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order'")).rows[0]?.id
    ?? (await pool.query("INSERT INTO cash_categories (name, kind) VALUES ('Oil Order', 'income') RETURNING id")).rows[0].id;
  desk = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`Cash ${KEY}`])).rows[0].id;
  await setStopped(true);
});
test.after(async () => {
  await setStopped(false);
  await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [desk]);
  await pool.query("DELETE FROM customer_payments WHERE customer_id IN (SELECT id FROM customers WHERE erp_customer_id LIKE $1)", [`${KEY}%`]);
  await pool.query("DELETE FROM payments WHERE erp_customer_id_snapshot LIKE $1", [`${KEY}%`]);
  await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id LIKE $1", [`${KEY}%`]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [desk]);
  await cleanupAll();
  await stopTestServer();
});

const customer = () => createCustomer({ created_by: rep.id, erp_customer_id: `${KEY}${++seq}` });
const row = (c, day, amount) => pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, erp_customer_id, origin, created_by) VALUES ($1, $2, $2, $3, $4, $5, 'manual', $6)", [day, amount, cat, desk, c.erp_customer_id, admin.id]);
const pay = (c, day, amount, status = "pending") =>
  pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id, erp_customer_id_snapshot)
     VALUES ($1, 'x', $2, $3, $4, 'Rep', $5, $4, $4, $6)`,
    [c.id, amount, noon(day), rep.id, status, c.erp_customer_id]
  );
const copy = (c, day, amount) => pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, $2, $3)", [c.erp_customer_id, day, amount]);
const x = (c, date, amount) => ({ row: ++seq, erp_customer_id: c.erp_customer_id ?? c, date, amount, account: "Cash" });
async function compare(payments, ...customers) {
  const refunds = payments.filter((p) => p.amount < 0).map((p) => ({ ...p, amount: -p.amount }));
  const r = await comparePayments({ payments: payments.filter((p) => p.amount > 0), refunds, skipped: [] }, PERIOD);
  const ids = new Set(customers.map((c) => c.erp_customer_id));
  const show = (k) => r[k].filter((g) => ids.has(g.erp_customer_id)).map((g) => [g.excel.map((e) => e.amount).join("+"), g.app.map((a) => `${a.source}:${a.amount}`).join("+")]);
  return { missing: show("missing_in_app"), unknown: show("unknown"), blocked: r.blocked.filter((g) => ids.has(g.erp_customer_id)).map((g) => [g.excel[0].amount, g.how, g.day]), perhaps: show("perhaps"), waiting: show("not_approved"), excel: show("missing_in_excel"), same: r.same.count, copy: r.in_copy.count, r };
}

test("a payment only in the Excel is missing; one in the last upload, on Cashflow or recorded by the rep is not", async () => {
  const c = await customer();
  await copy(c, "2026-12-05", 10000);
  await row(c, "2026-12-15", 20000);
  await pay(c, "2026-12-16", 30000);
  const got = await compare([x(c, "2026-12-05", 10000), x(c, "2026-12-14", 20000), x(c, "2026-12-16", 30000), x(c, "2026-12-20", 400000)], c);
  assert.deepEqual([got.missing, got.waiting, got.perhaps, got.excel], [[["400000", ""]], [["30000", "rep:30000"]], [], []]);
  assert.deepEqual([got.copy, got.same], [1, 1]);
  // "missing" means the live debt does not know it: the app's side adds up to exactly what the live debt takes off
  const adj = (await liveAdjustments(pool, [c.id])).get(c.id);
  assert.equal(adj.payments_amd, 50000);
});

test("two payments of one amount in the Excel and one in the app: one is missing", async () => {
  const c = await customer();
  await row(c, "2026-12-15", 50000);
  const got = await compare([x(c, "2026-12-15", 50000), x(c, "2026-12-17", 50000)], c);
  assert.deepEqual([got.same, got.missing], [1, [["50000", ""]]]);
});

test("near but not exact is a check, never missing: split, joined, another amount, a late day, another customer", async () => {
  const [a, b, d, e, f, g] = await Promise.all(Array.from({ length: 6 }, customer));
  await row(a, "2026-12-15", 30000);
  await row(a, "2026-12-16", 20000);
  await row(b, "2026-12-15", 70000);
  await row(d, "2026-12-15", 48000);
  await row(e, "2026-12-28", 61000);
  await row(f, "2026-12-15", 123456);
  const got = await compare([x(a, "2026-12-15", 50000), x(b, "2026-12-15", 45000), x(b, "2026-12-16", 25000), x(d, "2026-12-15", 50000), x(e, "2026-12-12", 61000), x(g, "2026-12-15", 123456)], a, b, d, e, f, g);
  assert.deepEqual([got.missing, got.excel, got.same], [[], [], 0]);
  assert.deepEqual(got.perhaps.map((p) => p.join(" | ")).sort(), ["123456 | cashflow:123456", "45000+25000 | cashflow:70000", "50000 | cashflow:20000+cashflow:30000", "50000 | cashflow:48000", "61000 | cashflow:61000"].sort());
  assert.equal(got.r.perhaps.find((p) => p.erp_customer_id === g.erp_customer_id).app[0].customer_name, f.name);
});

test("only in the app, outside the period, and a customer the app does not know", async () => {
  const c = await customer();
  await row(c, "2026-12-15", 90000);
  await row(c, "2026-11-15", 80000);
  const stranger = { erp_customer_id: `${KEY}X` };
  await copy(stranger, "2026-12-03", 5000);
  const got = await compare([x(stranger, "2026-12-03", 5000), x(stranger, "2026-12-13", 6000000), x(c, "2026-11-02", 7000000)], c, stranger);
  assert.deepEqual([got.excel, got.missing, got.unknown, got.copy], [[["", "cashflow:90000"]], [], [["6000000", ""]], 1]);
});

test("only what lowers the debt when it is added is called missing; the others say how, and doing it clears the line", async () => {
  const debtOff = async (c) => (await liveAdjustments(pool, [c.id])).get(c.id)?.payments_amd ?? 0;
  const before = (await pool.query("SELECT count(*)::int AS n FROM cash_entries")).rows[0].n;
  // the last upload has 50,000 on the 8th; the file one more on the 10th: with that date the debt takes it for the upload's line
  const a = await customer();
  await copy(a, "2026-12-08", 50300);
  const file = [x(a, "2026-12-08", 50300), x(a, "2026-12-10", 50300)];
  const got = await compare(file, a);
  assert.deepEqual([got.missing, got.blocked], [[], [[50300, "add_on", "2026-12-12"]]]);
  // added with the Excel's date all the same: nothing changes, and it must not be asked for again
  await row(a, "2026-12-10", 50300);
  assert.equal(await debtOff(a), 0);
  assert.deepEqual([(await compare(file, a)).missing, (await compare(file, a)).blocked], [[], [[50300, "move", "2026-12-12"]]]);
  await pool.query("UPDATE cash_entries SET entry_date = '2026-12-12' WHERE erp_customer_id = $1", [a.erp_customer_id]);
  assert.equal(await debtOff(a), 50300);
  const then = await compare(file, a);
  assert.deepEqual([then.missing, then.blocked, then.perhaps, then.same], [[], [], [], 1]);
  // the same money twice within days, one of them in the last upload: the other is missing. When a rep payment is there too, the debt would
  // take the new row for that payment's: by hand
  const h = await customer();
  await copy(h, "2026-12-08", 70700);
  assert.deepEqual((await compare([x(h, "2026-12-08", 70700), x(h, "2026-12-13", 70700)], h)).missing, [["70700", ""]]);
  const e = await customer();
  await copy(e, "2026-12-08", 70300);
  await pay(e, "2026-12-08", 70300, "approved");
  const both = await compare([x(e, "2026-12-08", 70300), x(e, "2026-12-13", 70300)], e);
  assert.deepEqual([both.missing, both.blocked], [[], [[70300, "by_hand", null]]]);
  // a rep payment the accountant answered "already in the Excel", which the last upload does not hold: by hand, not "add it"
  const f = await customer();
  await pay(f, "2026-12-05", 71000, "approved");
  await pool.query("UPDATE payments SET approved_from_erp = true WHERE customer_id = $1", [f.id]);
  const told = await compare([x(f, "2026-12-05", 71000)], f);
  assert.deepEqual([told.missing, told.blocked], [[], [[71000, "by_hand", null]]]);
  // nothing of the last upload near it: the Excel's date is right, before the stop too
  const b = await customer();
  assert.deepEqual((await compare([x(b, "2026-12-09", 60000)], b)).missing, [["60000", ""]]);
  await row(b, "2026-12-09", 60000);
  assert.equal(await debtOff(b), 60000);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_entries")).rows[0].n, before + 2, "trying leaves nothing behind");
});

test("second review: a kept refund, a counted bank payment, a waiting rep payment, a row whose move would not help, before the cutover", async () => {
  const debtOff = async (c) => (await liveAdjustments(pool, [c.id])).get(c.id)?.payments_amd ?? 0;
  // the refund is the 8th's, and the last upload holds both: the 10th's payment is really missing
  const a = await customer();
  await copy(a, "2026-12-08", 50051);
  await copy(a, "2026-12-09", -50051);
  const r1 = await compare([x(a, "2026-12-08", 50051), x(a, "2026-12-09", -50051), x(a, "2026-12-10", 50051)], a);
  assert.deepEqual([r1.missing.length + r1.blocked.length, r1.r.reversed.count], [1, 0]);
  // a refund not in the upload takes back the payment before it, one the app has: the other stays missing
  const a2 = await customer();
  await row(a2, "2026-12-14", 50052);
  const r2 = await compare([x(a2, "2026-12-14", 50052), x(a2, "2026-12-15", -50052), x(a2, "2026-12-17", 50052)], a2);
  assert.deepEqual([r2.missing, r2.r.reversed.count, r2.r.refunds.count], [[["50052", ""]], 0, 0]);
  // a bank payment that lowers the debt already, and a second one of the same amount
  const b = await customer();
  await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, paid_at, pay_day, method, collected_by, source, created_by)
     VALUES ($1, 'x', 66001, $2, '2026-12-15', 'bank', $3, 'app', $3)`,
    [b.id, noon("2026-12-15"), admin.id]
  );
  const r3 = await compare([x(b, "2026-12-15", 66001), x(b, "2026-12-17", 66001)], b);
  // (the debt takes a Cashflow row near an unrecorded bank payment of its amount for that one: added alone it would change nothing)
  assert.deepEqual([r3.same, r3.missing, r3.blocked], [1, [], [[66001, "by_hand", null]]]);
  await row(b, "2026-12-17", 66001);
  assert.equal(await debtOff(b), 66001, "added alone: no change, as said");
  await pool.query("DELETE FROM cash_entries WHERE erp_customer_id = $1", [b.erp_customer_id]);
  // further from it than the books' days, it counts
  assert.deepEqual((await compare([x(b, "2026-12-15", 66001), x(b, "2026-12-22", 66001)], b)).missing, [["66001", ""]]);
  // the debt would take the new row for the rep's waiting payment
  const d = await customer();
  await pay(d, "2026-12-15", 61001);
  const r4 = await compare([x(d, "2026-12-13", 61001), x(d, "2026-12-15", 61001)], d);
  assert.deepEqual([r4.waiting.length, r4.missing, r4.blocked], [1, [], [[61001, "approve", null]]]);
  // moving the row would change nothing (it stands for the rep's payment): not advised
  const e = await customer();
  await copy(e, "2026-12-08", 62001);
  await pay(e, "2026-12-10", 62001, "approved");
  await row(e, "2026-12-10", 62001);
  const r5 = await compare([x(e, "2026-12-08", 62001), x(e, "2026-12-10", 62001)], e);
  assert.deepEqual([r5.missing, r5.blocked], [[], [[62001, "by_hand", null]]]);
  assert.equal(await debtOff(e), 0);
  assert.equal((await pool.query("SELECT entry_date::text AS d FROM cash_entries WHERE erp_customer_id = $1", [e.erp_customer_id])).rows[0].d, "2026-12-10", "trying leaves the row as it was");
  // before the payments cutover nothing is compared
  const f = await customer();
  const early = await comparePayments({ payments: [x(f, "2026-10-05", 50031)], refunds: [], skipped: [] }, { from: "2026-09-01", to: "2026-12-31" });
  assert.equal(early.excel.count, 0);
  assert.ok(early.from >= "2026-10-06");
});

test("four parts, a payment taken back, a line of the last upload dated after the stop: none is missing", async () => {
  const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, customer));
  for (const day of ["14", "15", "16", "17"]) await row(a, `2026-12-${day}`, 25100);
  for (const day of ["14", "15", "16"]) await row(d, `2026-12-${day}`, 20000);
  await copy(c, "2026-12-15", 53300);
  const got = await compare([x(a, "2026-12-15", 100400), x(b, "2026-12-15", 88100), x(b, "2026-12-15", -88100), x(c, "2026-12-15", 53300), x(d, "2026-12-15", 99000)], a, b, c, d);
  assert.deepEqual([got.missing, got.blocked, got.excel, got.copy], [[], [], [], 1]);
  assert.equal(got.perhaps.length, 2);
  assert.deepEqual([got.r.reversed, got.r.refunds], [{ count: 1, amount: 88100 }, { count: 0, amount: 0 }]);
});

test("a pair across the period's edge is not missing on either side", async () => {
  const c = await customer();
  await row(c, "2026-12-01", 33000);
  await row(c, "2027-01-02", 44000);
  const got = await compare([x(c, "2026-11-29", 33000), x(c, "2026-12-30", 44000)], c);
  assert.deepEqual([got.missing, got.excel, got.perhaps, got.same], [[], [], [], 1]);
});

test("every payment ends in exactly one group (random)", () => {
  let s = 7;
  const n = (k) => (s = (s * 1103515245 + 12345) % 2147483648) % k;
  const make = (i, side) => ({ id: `${side}${i}`, customer: `c${n(3)}`, amount: (1 + n(6)) * 10000, date: `2026-12-${String(1 + n(28)).padStart(2, "0")}`, source: n(3) ? "cashflow" : "excel", confirmed: n(4) > 0 });
  for (let k = 0; k < 500; k++) {
    const excel = Array.from({ length: n(9) }, (_, i) => make(i, "e"));
    const app = Array.from({ length: n(9) }, (_, i) => make(i, "a"));
    const groups = pairPayments(excel, app);
    assert.deepEqual(groups.flatMap((g) => g.excel.map((e) => e.id)).sort(), excel.map((e) => e.id).sort());
    assert.deepEqual(groups.flatMap((g) => g.app.map((a) => a.id)).sort(), app.map((a) => a.id).sort());
    // nothing is called missing while the same customer still has the same amount unexplained in the app
    const lone = groups.filter((g) => g.kind === "missing_in_excel").map((g) => g.app[0]);
    for (const g of groups) if (g.kind === "missing_in_app") assert.ok(!lone.some((a) => a.customer === g.excel[0].customer && a.amount === g.excel[0].amount));
  }
});

test("the upload answers with both; the Cashflow sheet is read like the import; a file without it still gives the orders; live = null", async () => {
  const c = await customer();
  const file = async (withCash) => {
    const wb = new ExcelJS.Workbook();
    const o = wb.addWorksheet("ORDERS");
    o.addRow(["Order ID", "Date", "Customer ID", "Company Name", "ProductID", "Qty", "UnitPrice", "Discount", "Total"]);
    o.addRow([26121501, "2026-12-15", c.erp_customer_id, "Shop", "P1", 1, 100, 0, 100]);
    if (withCash) {
      const w = wb.addWorksheet("Cashflow");
      w.addRow([1]);
      w.addRow(["Date", "Amount", "Currency", "For", "ID", "Source", "Info", "Currency Rate", "Amount AMD"]);
      w.addRow(["15.12.2026", 77000, "AMD", "Oil Order", 98765, "Cash YVN"]);
      w.addRow(["15.12.2026", 1000, "AMD", "Office", null, "Cash YVN"]);
      w.addRow(["16.12.2026", -500, "AMD", "Oil order", 98765, "Cash YVN"]);
      w.addRow(["16.12.2026", 800, "AMD", "Oil order", null, "Cash YVN"]);
      w.addRow(["16.12.2024", 800, "AMD", "Oil order", null, "Cash YVN"]); // another year: not this period's concern
    }
    const form = new FormData();
    form.set("file", new Blob([Buffer.from(await wb.xlsx.writeBuffer())]), "c.xlsx");
    return form;
  };
  const send = async (user, withCash = true) => apiFormRequest(`/api/sales/compare-excel?from=${PERIOD.from}&to=${PERIOD.to}`, { form: await file(withCash), cookie: await loginAs(user.email) });
  assert.equal((await send(rep)).status, 403);
  const { status, data } = await send(admin);
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.missing_in_app[0].erp_customer_id, c.erp_customer_id);
  assert.deepEqual([data.payments.excel, data.payments.refunds, data.payments.skipped], [{ count: 1, amount: 77000, last_day: "2026-12-15" }, { count: 1, amount: 500 }, 1]);
  assert.deepEqual(data.payments.unknown.map((p) => p.excel[0].order_id), ["Cash YVN"]);
  assert.match((await send(admin, false)).data.payments.error, /Cashflow/);
  await setStopped(false);
  assert.equal((await send(admin)).data.payments, null);
  await setStopped(true);
});
