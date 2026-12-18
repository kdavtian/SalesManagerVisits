// Plan step B4: the SQL litre rule (migration 255: unit_liters, product_liters, line_liters) gives exactly what the phone's rule gives
// (costModel.js litersOfUnit, productLiters, lineLiters) on one table of inputs, and the SQL readers that used their own regular
// expressions now count the same litres on a small made-up seed: the customer card's Excel orders, the sales report, price realization
// (Operations) and the reps' progress (app orders). Made-up data only; everything it writes is removed after.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, loginAs, apiRequest, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { litersOfUnit, productLiters, lineLiters } from "../../../client/public/js/costModel.js";
import { priceRealization } from "../../src/reports/opsReports.js";
import { computeRepProgress } from "../../src/field/repProgress.js";
import { LITRE_CASES } from "../litreCases.js";

const close = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;

test("SQL and JS read every size / unit text the same (parity table)", async () => {
  const texts = LITRE_CASES.map(([text]) => text);
  const { rows } = await pool.query(
    `SELECT ord, unit_liters(t)::float8 AS unit, line_liters(t)::float8 AS line, product_liters(NULL, t)::float8 AS p_none,
            product_liters(5, t)::float8 AS p_five, product_liters(0, t)::float8 AS p_zero
       FROM unnest($1::text[]) WITH ORDINALITY AS u(t, ord) ORDER BY ord`,
    [texts]
  );
  assert.equal(rows.length, texts.length);
  rows.forEach((r, i) => {
    const text = texts[i];
    const label = JSON.stringify(text);
    assert.ok(close(r.unit, litersOfUnit(text)), `unit_liters(${label}) = ${r.unit}, JS ${litersOfUnit(text)}`);
    assert.ok(close(r.line, lineLiters(text)), `line_liters(${label}) = ${r.line}, JS ${lineLiters(text)}`);
    assert.ok(close(r.p_none, productLiters({ size_l: null, unit: text })), `product_liters(NULL, ${label})`);
    assert.ok(close(r.p_five, productLiters({ size_l: 5, unit: text })), `product_liters(5, ${label})`);
    assert.ok(close(r.p_zero, productLiters({ size_l: 0, unit: text })), `product_liters(0, ${label})`);
    // and the table itself, so the SQL can never drift with the JS together
    assert.ok(close(r.unit, LITRE_CASES[i][1]) && close(r.line, LITRE_CASES[i][2]), `table ${label}`);
  });
});

// ---- the readers on a seed -----------------------------------------------------------------------------------------------------------
const stamp = Date.now().toString(36);
const ERP = String(90000 + (Date.now() % 9999)); // a 5-digit ERP id: the sales report's search finds one customer by it
const CHANNEL = `B4-${stamp}`;
const DAY = "2001-03-14"; // a day no other test writes
// one Excel order: the line sizes as the ERP writes them, and the litres the one rule gives each line
const LINES = [
  ["4", 6, 24],
  ["4L", 2, 8],
  ["4 L", 3, 12], // 0 before in the sales report, KPI, Ask KAD, Vaghinak (the "[Ll]$" rule left "4 " and failed)
  ["0,5L", 10, 5], // 0 before in the sales report; 50 L before in the customer card, price realization ("0,5" stripped to "05")
  ["4x1L", 1, 4], // 41 L before in the customer card and price realization
  ["12 pcs", 4, 0], // 48 L before in the customer card and price realization (a box of filters)
  ["208", 1, 208],
  [null, 5, 0],
];
const LINE_LITRES = LINES.reduce((a, [, , l]) => a + l, 0); // 261
let admin, rep, customer, recentCustomer, p4, p1, pcs;
const cookies = {};

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin", { name: `${stamp} admin` });
  rep = await createUser("sales_manager", { name: `${stamp} rep` });
  cookies.admin = await loginAs(admin.email);
  cookies.rep = await loginAs(rep.email);
  customer = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, name: `${stamp} Litres shop`, erp_customer_id: ERP });
  recentCustomer = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, name: `${stamp} Recent shop`, erp_customer_id: `itest-b4-${stamp}` });
  const p = await createProduct({ name: `${stamp} Oil 1L`, unit: "1L", unit_price_amd: 5000 });
  await pool.query("UPDATE products SET erp_product_id = $2, silver_price_amd = 5000, landing_cost_amd = 3000 WHERE id = $1", [p.id, `B4P-${stamp}`]);
  for (const [i, [size, qty]] of LINES.entries()) {
    await pool.query(
      `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, discount_amd, sales_rep)
       VALUES ($1, $2, $3, $4, 'Castrol', $5, $6, $7, 1000, $8, 0, $9)`,
      [ERP, `B4-${stamp}`, DAY, `B4P-${stamp}`, `${stamp} line ${i}`, size, qty, qty * 1000, CHANNEL]
    );
    // the same lines, recent, for the readers that look at the last weeks (price realization: 90 days)
    await pool.query(
      `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, discount_amd, sales_rep)
       VALUES ($1, $2, CURRENT_DATE - 3, $3, 'Castrol', $4, $5, $6, 1000, $7, 0, $8)`,
      [recentCustomer.erp_customer_id, `B4R-${stamp}`, `B4P-${stamp}`, `${stamp} line ${i}`, size, qty, qty * 1000, CHANNEL]
    );
  }
  // app products: a size field that disagrees with the unit text (the field wins), a "4 L" unit (0 before), a box of filters
  p4 = await createProduct({ name: `${stamp} Oil 4 L`, unit: "4 L", unit_price_amd: 20000 });
  p1 = await createProduct({ name: `${stamp} Oil sized 1`, unit: "4L", unit_price_amd: 5000 });
  pcs = await createProduct({ name: `${stamp} Filter`, unit: "12 pcs", unit_price_amd: 3000 });
  await pool.query("UPDATE products SET size_l = 1 WHERE id = $1", [p1.id]);
  await pool.query("UPDATE products SET stock_qty = 500, bronze_price_amd = unit_price_amd, silver_price_amd = unit_price_amd WHERE id = ANY($1)", [[p4.id, p1.id, pcs.id]]);
});

test.after(async () => {
  await pool.query("DELETE FROM erp_order_lines WHERE sales_rep = $1", [CHANNEL]);
  await cleanupAll();
  await stopTestServer();
});

test("the customer card's Excel orders count the litres by the one rule", async () => {
  const r = await apiRequest(`/api/customers/${recentCustomer.id}/erp-orders`, { cookie: cookies.admin });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const order = r.data.find((o) => o.order_id === `B4R-${stamp}`);
  assert.ok(order, JSON.stringify(r.data));
  assert.equal(Number(order.liters), LINE_LITRES);
});

test("the sales report counts the litres by the one rule", async () => {
  const r = await apiRequest(`/api/sales?from=${DAY}&to=${DAY}&q=${ERP}`, { cookie: cookies.admin });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rows = Array.isArray(r.data) ? r.data : r.data.rows ?? r.data.orders;
  const order = rows.find((o) => o.order_id === `B4-${stamp}`);
  assert.ok(order, JSON.stringify(r.data).slice(0, 500));
  assert.equal(Number(order.total_liters), LINE_LITRES);
});

test("price realization (Operations) counts the litres by the one rule", async () => {
  const out = await priceRealization(pool, 90);
  const row = (out.rows ?? out.channels ?? []).find((c) => c.channel === CHANNEL);
  assert.ok(row, JSON.stringify(out).slice(0, 400));
  assert.equal(Number(row.liters), LINE_LITRES);
});

test("the reps' progress counts an app order's litres by the product's litres (size field first)", async () => {
  const r = await apiRequest("/api/orders", {
    method: "POST",
    cookie: cookies.rep,
    body: { customer_id: customer.id, payment_method: "cash", items: [{ product_id: p4.id, quantity: 2 }, { product_id: p1.id, quantity: 3 }, { product_id: pcs.id, quantity: 5 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  trackOrder(r.data.id);
  // 2 x "4 L" (0 before: only "4L" counted) + 3 x size 1 (12 before: the unit text "4L") + 5 x "12 pcs" (0) = 11
  const progress = await computeRepProgress("today");
  const mine = (progress.reps ?? progress).find((x) => x.user_id === rep.id);
  assert.ok(mine, JSON.stringify(progress).slice(0, 300));
  assert.equal(mine.liters, 11);
  const { rows } = await pool.query(
    "SELECT COALESCE(SUM(oi.quantity * product_liters(p.size_l, p.unit)), 0)::float8 AS l FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1",
    [r.data.id]
  );
  assert.equal(rows[0].l, 11, "the orders list's total_liters reads the same expression");
});
