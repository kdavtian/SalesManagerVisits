// Owner, 2026-12-13: an app order (339,700) had the SAME products as an Excel order (338,200) but other quantities, and nothing said it
// was close, while another Excel order of the next day was offered as the exact twin. GET /orders/:id/erp-candidates now gives every
// candidate the facts (products in common, quantity and total difference) and marks a "close match" (same products, quantities off by
// more than 0 and at most 15 %): offered, never suggested; the exact-twin rules stay as they are.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const stamp = Date.now().toString(36);
const ERP = `ICM${stamp}`;
const CODES = ["A", "B", "C", "D"].map((x) => `CM${x}${stamp}`);
let cookie, rep, customer, order;
const productIds = [];
const extraOrders = [];

async function appOrder(total, qtys, code) {
  const id = trackOrder((await pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, order_code) VALUES ($1, $2, 'delivered', $3, $4) RETURNING id", [customer.id, rep.id, total, code])).rows[0].id);
  for (let i = 0; i < qtys.length; i++) {
    if (qtys[i]) await pool.query("INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price_amd, line_total_amd) VALUES ($1, $2, 'x', $3, 1000, $4)", [id, productIds[i], qtys[i], qtys[i] * 1000]);
  }
  return id;
}

// one Excel order: qtys per product (undefined = not in it, null = quantity unknown); its total spread over the lines
// dated by the Yerevan day, as the server dates the app order (CURRENT_DATE is UTC: from 00:00 to 04:00 Yerevan it is a day behind)
async function excelOrder(id, qtys, total, daysFromToday = 0) {
  const lines = qtys.map((q, i) => [CODES[i], q]).filter(([, q]) => q !== undefined);
  for (let i = 0; i < lines.length; i++) {
    const revenue = i === 0 ? total - Math.floor(total / lines.length) * (lines.length - 1) : Math.floor(total / lines.length);
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Yerevan')::date + $3::int, $4, $5, $6)", [ERP, id, daysFromToday, lines[i][0], lines[i][1], revenue]);
  }
}

const list = async () => {
  const r = await apiRequest(`/api/orders/${order}/erp-candidates`, { cookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const byId = (rows) => Object.fromEntries(rows.map((c) => [c.erp_order_id, c]));

test.before(async () => {
  await startTestServer();
  const acc = await createUser("accountant");
  rep = await createUser("sales_manager");
  cookie = await loginAs(acc.email);
  customer = await createCustomer({ created_by: rep.id, erp_customer_id: ERP });
  for (const code of CODES) {
    productIds.push((await pool.query("INSERT INTO products (name, unit, unit_price_amd, brand, erp_product_id, active) VALUES ($1, '1L', 1000, 'Castrol', $1, true) RETURNING id", [code])).rows[0].id);
  }
  // the app order: A 10, B 10, C 8 (28 units), 339,700
  order = await appOrder(339700, [10, 10, 8], `CM-${ERP}`);
  // the Excel order of the same day: the same three products, A 10, B 10, C 5 (25 units; 3 off = 12 %), 338,200 (0.4 % off)
  await excelOrder("X-CLOSE", [10, 10, 5], 338200);
});
test.after(async () => {
  await pool.query("DELETE FROM order_items WHERE order_id = ANY($1)", [[order, ...extraOrders]]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [ERP]);
  await pool.query("DELETE FROM products WHERE id = ANY($1)", [productIds]);
  await cleanupAll();
  await stopTestServer();
});

test("the same products, quantities 12 % off: the facts are given and it is offered as the closest match, not suggested", async () => {
  const rows = await list();
  const c = byId(rows)["X-CLOSE"];
  assert.deepEqual(
    { same: c.products_same, total: c.products_total, qty: c.qty_diff_pct, sum: c.total_diff_pct, close: c.close, closest: c.closest, matches: c.matches, suggest: c.suggest },
    { same: 3, total: 3, qty: 12, sum: 0.4, close: true, closest: true, matches: false, suggest: false }
  );
  assert.equal(rows[0].erp_order_id, "X-CLOSE");
  assert.equal(rows.some((r) => r.suggest), false, "a close match is never suggested");
  assert.equal(c.also_similar, false, "'also similar' only next to a green twin");
  assert.equal(c.days_apart, 0);
  assert.equal("qty_diff_raw" in c, false, "only the rounded number is sent");
});

test("other products or quantities off by more than 15 %: facts only, not a close match", async () => {
  await excelOrder("X-FAR", [10, 10, 2], 330000); // 6 of 22 off = 27 %
  await excelOrder("X-MORE", [10, 10, 8, 1], 340700); // a fourth product
  try {
    const by = byId(await list());
    assert.deepEqual([by["X-FAR"].products_same, by["X-FAR"].products_total, by["X-FAR"].qty_diff_pct, by["X-FAR"].close], [3, 3, 27, false]);
    assert.deepEqual([by["X-MORE"].products_same, by["X-MORE"].products_total, by["X-MORE"].qty_diff_pct, by["X-MORE"].close], [3, 4, 3, false]);
    assert.equal(by["X-CLOSE"].closest, true);
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1 AND order_id IN ('X-FAR', 'X-MORE')", [ERP]);
  }
});

test("an Excel quantity unknown: no quantity difference (quantities unknown), not a close match", async () => {
  await excelOrder("X-NULL", [10, null, 5], 338200);
  try {
    const c = byId(await list())["X-NULL"];
    assert.deepEqual([c.products_same, c.products_total, c.qty_diff_pct, c.close, c.closest], [3, 3, null, false, false]);
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1 AND order_id = 'X-NULL'", [ERP]);
  }
});

test("an exact twin the next day stays the green suggestion; the close match is listed with its facts but not offered", async () => {
  await excelOrder("X-EXACT", [10, 10, 8], 341000, 1);
  try {
    const rows = await list();
    const by = byId(rows);
    assert.equal(rows[0].erp_order_id, "X-EXACT");
    assert.deepEqual([by["X-EXACT"].suggest, by["X-EXACT"].qty_diff_pct, by["X-EXACT"].products_same, by["X-EXACT"].days_apart], [true, 0, 3, 1]);
    assert.deepEqual([by["X-CLOSE"].close, by["X-CLOSE"].closest, by["X-CLOSE"].suggest, by["X-CLOSE"].also_similar], [true, false, false, true]);
    assert.equal(by["X-EXACT"].also_similar, false, "the green card names the close match as 'also similar'");
    assert.equal(rows[1].erp_order_id, "X-CLOSE", "then in the window, the most alike");

    // ambiguity unchanged: the same order placed twice -> no suggestion, and no close match offered over the two exact twins
    extraOrders.push(await appOrder(339700, [10, 10, 8], `CM2-${ERP}`));
    const again = byId(await list());
    assert.deepEqual([again["X-EXACT"].matches, again["X-EXACT"].ambiguous, again["X-EXACT"].suggest], [true, true, false]);
    assert.equal(Object.values(again).some((c) => c.suggest || c.closest || c.also_similar), false);
  } finally {
    await pool.query("DELETE FROM order_items WHERE order_id = ANY($1)", [extraOrders]);
    await pool.query("DELETE FROM orders WHERE id = ANY($1)", [extraOrders]);
    extraOrders.length = 0;
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1 AND order_id = 'X-EXACT'", [ERP]);
  }
});

test("two close matches: the one in the date window comes first, then the smaller quantity difference", async () => {
  await excelOrder("X-CLOSE2", [10, 9, 8], 338000, 2); // 1 of 27 off = 4 %, two days later
  await excelOrder("X-OLD", [10, 10, 7], 338000, -10); // 1 of 27 = 4 %, outside the window (10 days before)
  try {
    const rows = await list();
    const by = byId(rows);
    assert.equal(by["X-CLOSE2"].closest, true);
    assert.equal(by["X-OLD"].in_window, false);
    assert.deepEqual(rows.slice(0, 3).map((c) => c.erp_order_id), ["X-CLOSE2", "X-CLOSE", "X-OLD"]);
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1 AND order_id IN ('X-CLOSE2', 'X-OLD')", [ERP]);
  }
});

test("a close match another app order claims (its exact twin, or a closer close match) is not offered; the badge stays", async () => {
  for (const [qtys, why] of [[[10, 10, 5], "another order is X-CLOSE's exact twin"], [[10, 10, 6], "another order is closer (4 % against 12 %)"]]) {
    const other = await appOrder(300000, qtys, `CMO-${ERP}-${qtys[2]}`);
    extraOrders.push(other);
    try {
      const c = byId(await list())["X-CLOSE"];
      assert.deepEqual([c.close, c.closest, c.also_similar], [true, false, false], why);
      assert.equal("taken" in c, false);
    } finally {
      await pool.query("DELETE FROM order_items WHERE order_id = $1", [other]);
      await pool.query("DELETE FROM orders WHERE id = $1", [other]);
      extraOrders.length = 0;
    }
  }
  assert.equal(byId(await list())["X-CLOSE"].closest, true, "offered again once no other order claims it");
});

test("a close match outside the date window keeps the badge but is not offered on the sheet", async () => {
  await pool.query("UPDATE erp_order_lines SET order_date = (now() AT TIME ZONE 'Asia/Yerevan')::date - 10 WHERE erp_customer_id = $1 AND order_id = 'X-CLOSE'", [ERP]);
  try {
    const c = byId(await list())["X-CLOSE"];
    assert.deepEqual([c.close, c.in_window, c.closest], [true, false, false]);
  } finally {
    await pool.query("UPDATE erp_order_lines SET order_date = (now() AT TIME ZONE 'Asia/Yerevan')::date WHERE erp_customer_id = $1 AND order_id = 'X-CLOSE'", [ERP]);
  }
});

test("linking a close match goes through the usual link (same rules)", async () => {
  const linked = await apiRequest(`/api/orders/${order}/link-erp`, { method: "POST", cookie, body: { erp_order_id: "X-CLOSE" } });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.erp_matched_order_id, "X-CLOSE");
});
