// "Compare with Excel" on the Sales screen (server/src/reports/excelCompare.js): what is only in the workbook, only in the app, or different.
import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, loginAs, trackOrder, apiFormRequest } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { compareWithExcel, parseOrdersWorkbook } from "../../src/reports/excelCompare.js";

const KEY = Date.now().toString(36);
const PERIOD = { from: "2026-12-01", to: "2026-12-24" };
let admin, rep, shop, erp;
let seq = 0;
test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  erp = `EC${KEY}`;
  shop = await createCustomer({ created_by: rep.id, erp_customer_id: erp });
});
test.after(async () => {
  await pool.query("DELETE FROM orders WHERE customer_id = $1", [shop.id]);
  await cleanupAll();
  await stopTestServer();
});
async function appOrder(total, day, status = "delivered", linked = null) {
  const at = `${day}T10:00:00+04:00`;
  const { rows: [o] } = await pool.query(
    "INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, created_at, updated_at, erp_matched_order_id) VALUES ($1, $2, $3, $4, $5, $6, $6, $7) RETURNING id",
    [shop.id, rep.id, status, total, `EC-${KEY}-${++seq}`, at, linked]
  );
  trackOrder(o.id);
  if (status === "delivered") await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_by, changed_at) VALUES ($1, 'confirmed', 'delivered', $2, $3)", [o.id, admin.id, at]);
  return o.id;
}
const row = (id, d, total, customer = erp) => [id, d, customer, "Shop", "P1", 1, total, 0, total];
async function workbook(rows, name = "ORDERS") {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(name);
  ws.addRow([null, null, 5]);
  ws.addRow(["Order ID", "Date", "Customer ID", "Company Name", "ProductID", "Qty", "UnitPrice", "Discount", "Total"]);
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test("the ORDERS sheet: lines become orders, typed dates are read, a formula without its result is worked out, stock account left out", async () => {
  const r = await parseOrdersWorkbook(await workbook([
    row(26120101, new Date("2026-12-01T00:00:00Z"), 100), row(26120101, "01.12.2026", "1,400"), row(26120102, "nonsense", 5), row(26120103, "2026-12-02", 7, 10000),
    [26120104, "2026-12-03", erp, "Shop", "P1", 3, 50, -10, null],
  ]));
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.orders.map((o) => [o.order_id, o.date, o.total]), [["26120101", "2026-12-01", 1500], ["26120104", "2026-12-03", 120]]);
  // dates saved without their value: the number holds the day; nothing readable at all is an error, not an empty Excel
  assert.equal((await parseOrdersWorkbook(await workbook([row(26120702, null, 9)]))).orders[0].date, "2026-12-07");
  await assert.rejects(async () => parseOrdersWorkbook(await workbook([row("A", null, 9)])), /No order could be read/);
  await assert.rejects(parseOrdersWorkbook(Buffer.from("no")), /not an Excel/);
  await assert.rejects(async () => parseOrdersWorkbook(await workbook([], "Other")), /ORDERS/);
});

test("each order ends in one list; nothing is written; the wrong role is refused", async () => {
  const linked = await appOrder(200000, "2026-12-03", "delivered", "26120301");
  await appOrder(90000, "2026-12-05"); // the same, not linked
  const waiting = await appOrder(440000, "2026-12-08", "confirmed");
  const onlyApp = await appOrder(1000000, "2026-12-20");
  const before = (await pool.query("SELECT json_agg(o ORDER BY id) AS j FROM orders o WHERE customer_id = $1", [shop.id])).rows[0].j;
  const file = await workbook([
    row(26120301, "2026-12-03", 210000), row(26120501, "2026-12-05", 90000), row(26120801, "2026-12-08", 440000),
    row(26121001, "2026-12-10", 15000), row(26110101, "2026-11-01", 333000),
  ]);
  const send = async (user) => {
    const form = new FormData();
    form.set("file", new Blob([file]), "c.xlsx");
    return apiFormRequest(`/api/sales/compare-excel?from=${PERIOD.from}&to=${PERIOD.to}`, { form, cookie: await loginAs(user.email) });
  };
  assert.equal((await send(rep)).status, 403);
  const { status, data } = await send(admin);
  assert.equal(status, 200, JSON.stringify(data));
  const mine = (k) => data[k].filter((r) => r.erp_customer_id === erp);
  assert.deepEqual(mine("missing_in_app").map((r) => r.excel[0].order_id), ["26121001"]);
  assert.deepEqual(mine("missing_in_excel").map((r) => r.app[0].id), [onlyApp]);
  assert.deepEqual(mine("not_delivered").map((r) => [r.app[0].id, r.excel[0].order_id]), [[waiting, "26120801"]]);
  assert.deepEqual(mine("different").map((r) => [r.app[0].id, r.app[0].amount, r.excel[0].amount]), [[linked, 200000, 210000]]);
  assert.deepEqual(data.same, { count: 1, amount: 90000 });
  assert.deepEqual(data.excel, { count: 4, amount: 755000, last_day: "2026-12-10" });
  assert.deepEqual((await pool.query("SELECT json_agg(o ORDER BY id) AS j FROM orders o WHERE customer_id = $1", [shop.id])).rows[0].j, before);
});

test("the period's edge, returns and replacements", async () => {
  const other = await createCustomer({ created_by: rep.id, erp_customer_id: `EE${KEY}` });
  const x = (id, d, total) => ({ order_id: id, erp_customer_id: `EE${KEY}`, customer_name: "Shop", channel: null, date: d, total, items: [] });
  const add = async (total, day, linked) => {
    const id = await appOrder(total, day, "delivered", linked);
    await pool.query("UPDATE orders SET customer_id = $2, updated_at = $3 WHERE id = $1", [id, other.id, `${day}T10:00:00+04:00`]);
    return id;
  };
  const back = async (order, credit) => (await pool.query("INSERT INTO order_returns (order_id, customer_id, kind, status, credit_amd, reason, order_status_at_request) VALUES ($1, $2, 'return', 'done', $3, 'other', 'delivered') RETURNING id", [order, other.id, credit])).rows[0].id;
  const edge = await add(150000, "2026-12-02", "E1");
  const sold = await add(100000, "2026-12-06", "E2");
  const ret = await back(sold, 40000);
  const instead = await add(40000, "2026-12-08", null);
  await pool.query("UPDATE orders SET replacement_for_return_id = $2, updated_at = '2026-12-08T10:00:00+04:00' WHERE id = $1", [instead, ret]);
  await back(await add(77000, "2026-12-09", null), 77000); // fully returned, the sale is in the Excel under its own number
  const r = await compareWithExcel([x("E1", "2026-11-30", 100000), x("E2", "2026-12-06", 100000), x("E3", "2026-12-09", 77000), x("E4", "2026-12-10", -6000)], PERIOD);
  const mine = (k) => r[k].filter((y) => y.erp_customer_id === `EE${KEY}`);
  assert.deepEqual(mine("different").map((y) => y.app[0].id), [edge]);
  assert.deepEqual([mine("missing_in_app"), mine("missing_in_excel")], [[], []]);
  assert.deepEqual([r.same, r.returns, r.excel.count], [{ count: 2, amount: 177000 }, { count: 1, amount: 6000 }, 2]);
  await pool.query("DELETE FROM order_returns WHERE customer_id = $1", [other.id]);
  await pool.query("DELETE FROM orders WHERE customer_id = $1", [other.id]);
});

test("orders the app already holds from its last Excel upload are not missing: nobody enters them twice", async () => {
  const E = `EK${KEY}`;
  const x = (id, d, total) => ({ order_id: id, erp_customer_id: E, customer_name: "Shop", channel: null, date: d, total, items: [] });
  const put = (id, d, total) => pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, qty, revenue_amd) VALUES ($1, $2, $3, 1, $4)", [E, id, d, total]);
  await put(`K1${KEY}`, "2026-12-02", 50000);
  await put(`K2${KEY}`, "2026-12-03", 60000); // corrected in the file since
  await put(`K3${KEY}`, "2026-12-04", 70000); // renumbered in the file since
  await put(`K4${KEY}`, "2026-12-05", 80000); // gone from the file
  const r = await compareWithExcel([x(`K1${KEY}`, "2026-12-02", 50000), x(`K2${KEY}`, "2026-12-03", 65000), x("K9", "2026-12-05", 70000), x("K10", "2026-12-15", 90000)], PERIOD);
  const mine = (k) => r[k].filter((y) => y.erp_customer_id === E);
  assert.deepEqual(r.in_copy, { count: 1, amount: 50000 });
  assert.deepEqual(mine("missing_in_app"), []);
  assert.deepEqual(mine("perhaps").map((y) => [y.excel[0].order_id, y.app[0].order_code]), [["K10", `K4${KEY}`]]); // one gone, one new: a check
  assert.deepEqual(mine("different").map((y) => [y.excel[0].amount, y.app[0].amount, y.app[0].id]), [[70000, 70000, null], [65000, 60000, null]]);
  assert.deepEqual(mine("missing_in_excel"), []);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [E]);
});

test("no way to be told to enter a sale the app already has", async () => {
  const E = `EW${KEY}`;
  const shop2 = await createCustomer({ created_by: rep.id, erp_customer_id: E });
  const x = (id, d, total, c = E) => ({ order_id: `${id}${KEY}`, erp_customer_id: c, customer_name: "Shop", channel: null, date: d, total, items: [] });
  const put = (id, d, total, c = E) => pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, qty, revenue_amd) VALUES ($1, $2, $3, 1, $4)", [c, `${id}${KEY}`, d, total]);
  const add = async (total, day, status = "delivered", linked = null) => {
    const id = await appOrder(total, day, status, linked && `${linked}${KEY}`);
    await pool.query("UPDATE orders SET customer_id = $2, updated_at = $3 WHERE id = $1", [id, shop2.id, `${day}T10:00:00+04:00`]);
    return id;
  };
  const run = async (file, period = PERIOD) => {
    const r = await compareWithExcel(file, period);
    const of = (k) => r[k].filter((y) => [E, `${E}X`].includes(y.erp_customer_id)).map((y) => [y.excel.map((o) => o.order_id.replace(KEY, "")).join(), y.app.map((o) => o.amount).join()]);
    return { r, lists: { app: of("missing_in_app"), excel: of("missing_in_excel"), waiting: of("not_delivered"), different: of("different"), perhaps: of("perhaps") } };
  };
  const none = { app: [], excel: [], waiting: [], different: [], perhaps: [] };
  const clear = async () => {
    await pool.query("DELETE FROM orders WHERE customer_id = $1", [shop2.id]);
    await pool.query("DELETE FROM erp_order_lines WHERE btrim(erp_customer_id) = $1", [E]);
  };

  // made from this very list, 19 days after the sale, delivered or not yet, with the amount right or not: a check, never "missing"
  for (const [total, status] of [[50000, "delivered"], [50000, "confirmed"], [48000, "delivered"]]) {
    await add(total, "2026-12-24", status);
    for (const period of [PERIOD, { from: "2026-12-01", to: "2026-12-09" }]) {
      assert.deepEqual((await run([x("A", "2026-12-05", 50000)], period)).lists, { ...none, perhaps: [["A", String(total)]] }, `${total} ${status} to ${period.to}`);
    }
    await clear();
  }
  // two sales and one unexplained app order: one to check, one really missing (never both hidden)
  await add(50000, "2026-12-22");
  assert.deepEqual((await run([x("A", "2026-12-02", 50000), x("A2", "2026-12-03", 90000)])).lists, { ...none, app: [["A2", ""]], perhaps: [["A", "50000"]] });
  await clear();
  // answered "Already in Excel" on the review card, the copy without it
  const answered = await add(57000, "2026-12-08");
  await pool.query("UPDATE orders SET erp_matched_order_id = 'excel-stop-' || id WHERE id = $1", [answered]);
  assert.deepEqual((await run([x("Q", "2026-12-08", 57000)])).lists, { ...none, perhaps: [["Q", "57000"]] });
  assert.deepEqual((await run([])).lists, none);
  await clear();
  // the customer corrected in the file, with an app order linked to the number, or only beside the copy's order
  await put("R", "2026-12-08", 58000);
  const own = await add(58000, "2026-12-08", "delivered", "R");
  assert.deepEqual((await run([x("R", "2026-12-08", 58000, `${E}X`)])).lists, { ...none, perhaps: [["R", "58000"]] });
  await pool.query("UPDATE orders SET erp_matched_order_id = NULL WHERE id = $1", [own]);
  assert.deepEqual((await run([x("R", "2026-12-08", 58000, `${E}X`)])).lists, { ...none, different: [["R", "58000,58000"]] });
  await clear();
  // renumbered beside a linked twin; one app order typed as two Excel orders of which the copy holds one
  await put("S", "2026-12-08", 59000);
  await add(59000, "2026-12-08", "delivered", "T");
  assert.deepEqual((await run([x("T", "2026-12-08", 59000), x("T2", "2026-12-08", 59000)])).lists, { ...none, different: [["T2", "59000"]] });
  await clear();
  await put("U", "2026-12-08", 20000);
  await add(50000, "2026-12-08");
  assert.deepEqual((await run([x("U", "2026-12-08", 20000), x("V", "2026-12-08", 30000)])).lists, { ...none, perhaps: [["V", "50000"]] });
  await clear();
  // the date corrected in the file; the linked app order cancelled: the copy still holds the sale
  await put("B", "2026-11-20", 51000);
  await put("C", "2026-12-04", 52000);
  await pool.query("UPDATE orders SET cancelled_at = now() WHERE id = $1", [await add(52000, "2026-12-04", "confirmed", "C")]);
  assert.deepEqual((await run([x("B", "2026-12-02", 51000), x("C", "2026-12-04", 52000)])).lists, none);
  await clear();
  // the same basket twice: the app order goes to the sale the copy does not hold
  await put("D", "2026-12-08", 53000);
  await add(53000, "2026-12-09");
  assert.deepEqual((await run([x("D", "2026-12-08", 53000), x("F", "2026-12-11", 53000)])).lists, none);
  await clear();
  // an app order beside a sale the copy holds is that sale; both gone from the file: one line, not two
  await put("G", "2026-12-08", 54000);
  await add(54000, "2026-12-08");
  assert.deepEqual((await run([x("G", "2026-12-08", 54000)])).lists, none);
  assert.deepEqual((await run([])).lists, { ...none, excel: [["", "54000"]] });
  await clear();
  // another customer in the file, and a customer id with a space: a difference, never "missing"
  await put("H", "2026-12-08", 55000, `${E} `);
  assert.deepEqual((await run([x("H", "2026-12-08", 55000, `${E}X`)])).lists, { ...none, different: [["H", "55000"]] });
  assert.deepEqual((await run([x("H", "2026-12-08", 55000)])).lists, none);
  await clear();
  // an order still on its way whose Excel order left the file: the copy still counts it, so it is shown; a return is counted with the returns
  await put("I", "2026-12-08", 56000);
  await put("J", "2026-12-08", -6000);
  await add(56000, "2026-12-08", "confirmed", "I");
  const last = await run([x("J", "2026-12-08", -6000)]);
  assert.deepEqual(last.lists, { ...none, excel: [["", "56000"]] });
  assert.deepEqual(last.r.returns, { count: 1, amount: 6000 });
  await clear();
});

test("a really missing sale is never counted as the same; no app order disappears", async () => {
  const E = `EZ${KEY}`;
  const shop3 = await createCustomer({ created_by: rep.id, erp_customer_id: E });
  const x = (id, d, total, c = E) => ({ order_id: `${id}${KEY}`, erp_customer_id: c, customer_name: "Shop", channel: null, date: d, total, items: [] });
  const add = async (total, day) => pool.query("UPDATE orders SET customer_id = $2, updated_at = $3 WHERE id = $1", [await appOrder(total, day), shop3.id, `${day}T10:00:00+04:00`]);
  const put = (id, d, total) => pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, qty, revenue_amd) VALUES ($1, $2, $3, 1, $4)", [E, `${id}${KEY}`, d, total]);
  const run = async (file) => {
    const r = await compareWithExcel(file, PERIOD);
    const show = (k) => r[k].filter((y) => y.erp_customer_id.startsWith(E)).map((y) => [y.excel.map((o) => o.order_id.replace(KEY, "")).join(), y.app.map((o) => o.amount).join()]);
    return { same: r.same.count, missing: show("missing_in_app"), excel: show("missing_in_excel"), different: show("different"), perhaps: show("perhaps").sort() };
  };
  const none = { same: 0, missing: [], excel: [], different: [], perhaps: [] };
  const clear = async () => {
    await pool.query("DELETE FROM orders WHERE customer_id = $1", [shop3.id]);
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [E]);
  };
  await add(50000, "2026-12-01"); // three weeks before an Excel order of the same amount
  assert.deepEqual(await run([x("A", "2026-12-22", 50000)]), { ...none, perhaps: [["A", "50000"]] });
  assert.deepEqual(await run([x("A", "2026-12-03", 50000)]), { ...none, same: 1 });
  // typed as two Excel orders that do not add up: both are a check
  assert.deepEqual(await run([x("B1", "2026-12-01", 20000), x("B2", "2026-12-01", 25000)]), { ...none, perhaps: [["B1", "50000"], ["B2", "50000"]] });
  await clear();
  // the customer and the amount corrected under the same number
  await put("C", "2026-12-08", 50000);
  assert.deepEqual(await run([x("C", "2026-12-08", 52000, `${E}X`)]), { ...none, perhaps: [["C", "50000"]] });
  await clear();
  // renumbered to a day before the period: the app order's pair is that order of 30 Nov (one sale, dated on both sides of the edge)
  await put("D", "2026-11-29", 50000);
  await add(50000, "2026-12-03");
  const d = await run([x("D2", "2026-11-30", 50000)]);
  assert.deepEqual(d, none);
  assert.deepEqual((await run([])).excel, [["", "50000"]]); // nothing in the file explains it: listed
  await clear();
});

test("one app order typed as two Excel orders is one line, compared by its sum", async () => {
  await appOrder(500000, "2026-12-15");
  const { orders } = await parseOrdersWorkbook(await workbook([row(26121501, "2026-12-15", 280000), row(26121502, "2026-12-16", 220000)]));
  const r = await compareWithExcel(orders, PERIOD);
  assert.deepEqual([r.same.count, r.missing_in_app.length, r.perhaps.map((y) => [y.excel.length, y.app.length])], [0, 0, [[2, 1]]]); // adds up: shown for a check
});
