// Plan step X5c-B: the display figures that still read the Excel alone count the app's DELIVERED sales once the Excel stopped (owner
// 2026-12-27): Vaghinak's funnel (and the one-off repair of the false falls its job logged since the stop), the usual order / repeat last
// order / Frequent list, the customer's sales history and usual order size, the price realization margin, the product card's monthly
// quantity, the volume actuals and the pivot's sales source. Each one: live mode exactly as before; stopped, a delivered app order after the
// stop counts, a cancelled or not-yet-delivered one never does.
// Made-up data only. Runs alone (isolated-tests.txt): it sets the one company-wide "Excel stopped" setting, runs the funnel job over the
// whole database and sums company-wide report figures.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { forgetAppDemand } from "../../src/products/appDemandLines.js";
import { appSaleLines, forgetAppSaleLines } from "../../src/reports/appSaleLines.js";
import { computeFunnel, recordFunnelMoves, repairFalseDownMoves, PRODUCT_GROUP_SQL } from "../../src/team/vaghinak/funnel.js";
import { computeNextSteps } from "../../src/team/vaghinak/nextSteps.js";
import { buildReorderProfile, recentOrdersFor } from "../../src/customers/customerReorder.js";
import { orderedProductIdsOf } from "../../src/customers/routes/customers.js";
import { priceRealization } from "../../src/reports/opsReports.js";
import { productMonthlyQty } from "../../src/products/productMonthlySales.js";
import { customerActuals, skuMappings, clearSkuMappings } from "../../src/customers/volumeActuals.js";
import { runSpec } from "../../src/reports/pivot/query.js";
import { appSales, APP_SALES_FROM } from "../../src/reports/appSales.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now().toString(36).slice(-6);
const STOP_AT = "2026-12-11T06:00:00Z";
const LAST_DAY = "2026-12-09";
const TODAY = yerevanToday();
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const noon = (day) => `${day}T12:00:00+04:00`;

let admin, cookie, settingsBefore;
const P = {}; // products by family
const C = {}; // customers
const O = {}; // app orders
let seq = 0;

async function setStopped(on) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $1 WHERE id = 1", [STOP_AT, LAST_DAY]);
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
  forgetAppDemand();
  forgetAppSaleLines();
  clearSkuMappings();
}
async function both(fn) {
  await setStopped(false);
  const live = await fn();
  await setStopped(true);
  const stopped = await fn();
  return { live, stopped };
}

// an app order of `items` [[product, qty, unit price]]: delivered (made the day before `day`, delivered on it), cancelled or confirmed
async function order(customer, day, items, { status = "delivered", cancelled = false } = {}) {
  const total = items.reduce((n, [, q, price]) => n + q * price, 0);
  const done = status === "delivered";
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, created_at, updated_at, cancelled_at)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz - interval '1 day', $6::timestamptz + interval '1 day', CASE WHEN $7 THEN $6::timestamptz END) RETURNING id`,
    [customer.id, admin.id, status, total, `X5B-${stamp}-${(seq += 1)}`, noon(day), cancelled]
  );
  trackOrder(o.id);
  for (const [p, q, price] of items) {
    await pool.query(
      "INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, $3, 'Castrol', $4, $5, $6)",
      [o.id, p.id, p.name, price, q, q * price]
    );
  }
  if (done) await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'packed_stock_out', 'delivered', $2)", [o.id, noon(day)]);
  return { id: o.id, total };
}
const excelLine = (customer, id, day, p, qty, revenue) =>
  pool.query(
    "INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty, revenue_amd, sales_rep) VALUES ($1, $2, $3, $4, 'Castrol', $5, $6, $7, $8, 'retail')",
    [customer.erp_customer_id, `X5BX-${stamp}-${id}`, day, p.erp, p.name, p.size_txt, qty, revenue]
  );

test.before(async () => {
  await startTestServer();
  settingsBefore = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  admin = await createUser("admin");
  cookie = await loginAs(admin.email);
  const mk = async (key, name, family, size) =>
    (P[key] = (await pool.query(
      `INSERT INTO products (name, brand, family, unit, size_l, unit_price_amd, silver_price_amd, erp_product_id, landing_cost_amd, active, stock_qty)
       VALUES ($1, 'Castrol', $2, $3, $4, 20000, 20000, $5, 6000, true, 50) RETURNING id, name, erp_product_id AS erp`,
      [`${name} ${stamp}`, family, `${size}L`, size, `X5B${key}${stamp}`]
    )).rows[0]);
  await mk("engine", "Edge 5W-30", "Edge", 4);
  await mk("trans", "Transmax ATF", "Transmission", 1);
  await mk("brake", "Brake Fluid DOT 4", "Brake fluid", 1);
  await mk("anti", "Radicool", "Antifreeze", 1);
  await mk("hyd", "Hyspin", "Hydraulic", 1);
  for (const p of Object.values(P)) p.size_txt = p.name.includes("Edge") ? "4" : "1";
  const cust = async (key, tier, { erp = true, expected = null } = {}) => {
    C[key] = await createCustomer({ created_by: admin.id, erp_customer_id: erp ? `X5B${key}${stamp}` : null, name: `X5B ${key} ${stamp}` });
    await pool.query("UPDATE customers SET customer_tier = $2, expected_volume_l = $3 WHERE id = $1", [C[key].id, tier, expected]);
  };
  await cust("f1", "silver", { expected: 1000 }); // Excel 2 groups + app 2 groups -> 4: stage 3 (live: stage 2)
  await cust("f2", "silver"); // Excel 1 group only: stage 2 in both modes
  await cust("f3", "bronze", { erp: false, expected: 1000 }); // no Excel id; app 2 groups: stage 3 (live: stage 2)
  await cust("u", "bronze"); // usual order and sales history
  await cust("x", "bronze"); // another Excel buyer of brake fluid

  const old = shift(TODAY, -20);
  await excelLine(C.f1, "f1a", old, P.engine, 5, 100000);
  await excelLine(C.f1, "f1b", old, P.trans, 2, 20000);
  await excelLine(C.f2, "f2a", old, P.engine, 1, 20000);
  await excelLine(C.x, "x1", old, P.brake, 3, 60000);
  for (const [i, d] of [[1, -40], [2, -30], [3, -25]]) await excelLine(C.u, `u${i}`, shift(TODAY, d), P.engine, i, i * 20000);

  O.f1 = await order(C.f1, shift(TODAY, -3), [[P.brake, 3, 20000], [P.anti, 2, 20000]]);
  O.f1cancel = await order(C.f1, shift(TODAY, -2), [[P.hyd, 5, 20000]], { status: "confirmed", cancelled: true });
  O.f3 = await order(C.f3, shift(TODAY, -4), [[P.engine, 1, 1000], [P.brake, 1, 20000]]); // the oil below its landing cost
  O.u = await order(C.u, shift(TODAY, -3), [[P.brake, 2, 20000]]);
  O.ucancel = await order(C.u, shift(TODAY, -2), [[P.hyd, 100, 20000]], { status: "delivered", cancelled: true });
  O.uconfirmed = await order(C.u, shift(TODAY, -1), [[P.hyd, 50, 20000]], { status: "confirmed" });
});

test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [settingsBefore.excel_stopped_at, settingsBefore.excel_last_order_day, settingsBefore.excel_stopped_set_at]);
  forgetExcelStopped();
  const ids = Object.values(C).map((c) => c.id);
  await pool.query("DELETE FROM customer_funnel_moves WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM customer_funnel_stage WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM order_return_items WHERE return_id IN (SELECT id FROM order_returns WHERE customer_id = ANY($1))", [ids]);
  await pool.query("UPDATE orders SET replacement_for_return_id = NULL WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM order_returns WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1))", [ids]);
  await pool.query("DELETE FROM orders WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE $1", [`X5BX-${stamp}-%`]);
  await pool.query("DELETE FROM products WHERE id = ANY($1)", [Object.values(P).map((p) => p.id)]);
  await cleanupAll();
  await stopTestServer();
});

// the funnel query before plan X5c (Excel lines only), to prove live mode is unchanged for every customer
const OLD_FUNNEL_SQL = `WITH sales AS (
       SELECT l.erp_customer_id, COUNT(DISTINCT CASE WHEN p.id IS NOT NULL AND l.qty > 0 THEN ${PRODUCT_GROUP_SQL("p.family")} END) AS groups,
              COALESCE(SUM(l.qty * line_liters(l.size_l)), 0) AS litres
       FROM erp_order_lines l LEFT JOIN products p ON p.erp_product_id = l.product_id
       WHERE l.order_date > (now() AT TIME ZONE 'Asia/Yerevan')::date - $1::int GROUP BY l.erp_customer_id)
     SELECT c.id, COALESCE(s.groups, 0)::int AS groups, COALESCE(s.litres, 0)::float8 AS litres
     FROM customers c LEFT JOIN sales s ON s.erp_customer_id = c.erp_customer_id
     WHERE c.closed_at IS NULL AND c.customer_tier IS DISTINCT FROM 'competitor' ORDER BY c.name`;

test("funnel: live exactly as before; stopped, the delivered app sales count (not a cancelled order), also without an ERP id", async () => {
  const f = await both(() => computeFunnel());
  const of = (r, c) => r.customers.find((x) => x.id === c.id);
  const { rows: old } = await pool.query(OLD_FUNNEL_SQL, [f.live.cfg.windowDays]);
  assert.deepEqual(f.live.customers.map((c) => [c.id, c.groups, c.litres]), old.map((c) => [c.id, c.groups, c.litres]), "live: the old figures for every customer");
  assert.equal(f.live.app_sales, false);
  assert.equal(f.stopped.app_sales, true);
  assert.deepEqual([of(f.live, C.f1).groups, of(f.live, C.f1).stage], [2, 2]);
  assert.deepEqual([of(f.stopped, C.f1).groups, of(f.stopped, C.f1).stage], [4, 3], "engine + transmission (Excel) + brake + antifreeze (app); the cancelled hydraulic order does not count");
  assert.equal(of(f.stopped, C.f1).litres, 5 * 4 + 2 + 3 + 2);
  assert.deepEqual([of(f.live, C.f3).stage, of(f.stopped, C.f3).stage, of(f.stopped, C.f3).groups], [2, 3, 2]);
  assert.deepEqual([of(f.live, C.f2).stage, of(f.stopped, C.f2).stage], [2, 2]);
  // the next steps read the same purchases: f1's "groups bought" holds the app's groups once stopped (no "more groups" step for brake fluid)
  const steps = await computeNextSteps({ funnel: f.stopped });
  assert.ok(steps.some((s) => s.customer.id === C.f1.id));
});

test("usual order / repeat last order / Frequent: live as before; stopped, delivered app orders only", async () => {
  const recent = await both(() => recentOrdersFor(C.u.id));
  assert.deepEqual(recent.live.map((o) => o.key).slice(0, 4), [`app:${O.uconfirmed.id}`, `app:${O.ucancel.id}`, `app:${O.u.id}`, `erp:X5BX-${stamp}-u3`], "live: unchanged (every app order after the Excel's last day)");
  assert.deepEqual(recent.stopped.map((o) => o.key).slice(0, 2), [`app:${O.u.id}`, `erp:X5BX-${stamp}-u3`], "stopped: the delivered one only");
  const last = await both(() => buildReorderProfile(C.u.id, { from: "last" }));
  assert.equal(last.live.lines.source, `app:${O.uconfirmed.id}`);
  assert.deepEqual([last.stopped.lines.source, last.stopped.lines.lines.map((l) => [l.product_id, l.quantity])], [`app:${O.u.id}`, [[P.brake.id, 2]]]);
  const frequent = await both(async () => (await orderedProductIdsOf(C.u.id, C.u.erp_customer_id)).map((r) => r.product_id));
  assert.ok(frequent.live.includes(P.hyd.id), "live: as before");
  assert.deepEqual(frequent.stopped.sort(), [P.engine.id, P.brake.id].sort());
  const named = await both(async () => (await apiRequest(`/api/customers/${C.u.id}/ordered-products`, { cookie })).data.map((r) => r.product_name));
  assert.ok(named.live.includes(P.hyd.name));
  assert.ok(!named.stopped.includes(P.hyd.name) && named.stopped.includes(P.brake.name));
});

test("customer sales history and usual order size: live the Excel's; stopped + the delivered app sales, flagged app", async () => {
  const list = await both(async () => (await apiRequest(`/api/customers/${C.u.id}/erp-orders?scope=all&app=1`, { cookie })).data);
  assert.deepEqual(list.live.map((r) => r.order_id), [3, 2, 1].map((i) => `X5BX-${stamp}-u${i}`));
  assert.equal(list.stopped.length, 4);
  assert.deepEqual([list.stopped[0].source, list.stopped[0].app_order_id, list.stopped[0].total_amd, list.stopped[0].order_date], ["app", O.u.id, 40000, shift(TODAY, -3)]);
  assert.ok(!list.stopped.some((r) => [O.ucancel.id, O.uconfirmed.id].includes(r.app_order_id)), "no cancelled or undelivered order");
  // a customer without an ERP id has a history too once stopped
  const noId = await both(async () => (await apiRequest(`/api/customers/${C.f3.id}/erp-orders?scope=recent&app=1`, { cookie })).data);
  assert.deepEqual([noId.live.length, noId.stopped.length, noId.stopped[0]?.total_amd], [0, 1, 21000]);
  const card = await both(async () => (await apiRequest(`/api/customers/${C.u.id}?app=1`, { cookie })).data);
  assert.equal(card.live.usual_order_amd, null, "live: 3 Excel order days, not enough");
  assert.equal(card.stopped.usual_order_amd, 40000, "stopped: 20k, 40k, 40k (app), 60k -> median 40k");
  assert.equal(String(card.stopped.erp_last_order_date).slice(0, 10), shift(TODAY, -3));
  assert.deepEqual(card.stopped.app_orders_not_in_excel.map((o) => o.id), [O.uconfirmed.id], "only the order on its way is added by the tiles");
  assert.ok(card.live.app_orders_not_in_excel.some((o) => o.id === O.u.id), "live: as before");
  // an older client (no ?app=1): exactly the old shape while stopped -- no app row in its list, the delivered order among the app orders it
  // lists itself, the Excel's last order day (no sale twice, no tap on an order code that is no Excel order)
  const oldList = (await apiRequest(`/api/customers/${C.u.id}/erp-orders?scope=all`, { cookie })).data;
  assert.deepEqual(oldList.map((r) => r.order_id), list.live.map((r) => r.order_id));
  const oldCard = (await apiRequest(`/api/customers/${C.u.id}`, { cookie })).data;
  assert.deepEqual(oldCard.app_orders_not_in_excel.map((o) => o.id).sort(), [O.u.id, O.uconfirmed.id].sort());
  assert.equal(String(oldCard.erp_last_order_date).slice(0, 10), String(card.live.erp_last_order_date).slice(0, 10));
  assert.equal(oldCard.usual_order_amd, 40000);
  // the phone app tells its version (X-App-Version, client api/core.js): from 1.713.0 the new shape on the SAME url (offline copies keep
  // their key), an older phone the old shape
  const newPhone = { cookie, headers: { "X-App-Version": "1.713.0" } };
  const oldPhone = { cookie, headers: { "X-App-Version": "1.712.0" } };
  assert.deepEqual((await apiRequest(`/api/customers/${C.u.id}/erp-orders?scope=all`, newPhone)).data.map((r) => r.order_id), list.stopped.map((r) => r.order_id));
  assert.deepEqual((await apiRequest(`/api/customers/${C.u.id}/erp-orders?scope=all`, oldPhone)).data.map((r) => r.order_id), oldList.map((r) => r.order_id));
  assert.deepEqual((await apiRequest(`/api/customers/${C.u.id}`, newPhone)).data.app_orders_not_in_excel.map((o) => o.id), [O.uconfirmed.id]);
  assert.deepEqual((await apiRequest(`/api/customers/${C.u.id}`, oldPhone)).data.app_orders_not_in_excel.map((o) => o.id).sort(), [O.u.id, O.uconfirmed.id].sort());
  // a rep who does not see this customer's sales: nothing computed, nothing shown
  const rep = await createUser("sales_manager");
  const repRes = await apiRequest(`/api/customers/${C.u.id}?app=1`, { cookie: await loginAs(rep.email) });
  assert.ok(repRes.status !== 200 || (repRes.data.usual_order_amd == null && repRes.data.erp_last_order_date == null), JSON.stringify([repRes.status, repRes.data?.usual_order_amd]));
});

// the sales figures count RECORDED orders only (owner, 2026-12-28): the accountant records the delivered ones for the time of `fn`
async function recorded(fn) {
  const { rows } = await pool.query("UPDATE orders SET status = 'recorded' WHERE status = 'delivered' AND order_code LIKE $1 RETURNING id", [`X5B-${stamp}-%`]);
  forgetAppSaleLines();
  try {
    return await fn();
  } finally {
    await pool.query("UPDATE orders SET status = 'delivered' WHERE id = ANY($1)", [rows.map((o) => o.id)]);
    forgetAppSaleLines();
  }
}
test("the sales figures leave out a delivered order the accountant has not recorded", async () => {
  await setStopped(true);
  forgetAppSaleLines();
  const day = shift(TODAY, -10);
  assert.deepEqual((await appSaleLines({ from: day, to: TODAY })).orders.filter((o) => o.order_code.startsWith(`X5B-${stamp}-`)), []);
  assert.ok((await appSaleLines({ from: day, to: TODAY }, pool, { basis: "delivered" })).orders.some((o) => o.id === O.u.id), "what a customer buys still counts it");
});

test("price realization margin: live the Excel's; stopped + the app's pieces (below-landing app line listed)", async () => {
  const r = await recorded(() => both(() => priceRealization(pool, 90)));
  const delivered = O.f1.total + O.f3.total + O.u.total;
  assert.equal(r.stopped.total.revenue_amd - r.live.total.revenue_amd, delivered);
  // cost: Excel lines 6000 per piece; app pieces 6000 per piece
  const excelRev = 100000 + 20000 + 20000 + 60000 + 20000 + 40000 + 60000;
  const excelPcs = 5 + 2 + 1 + 3 + 1 + 2 + 3;
  const appPcs = 3 + 2 + 1 + 1 + 2;
  assert.equal(r.live.total.revenue_amd, excelRev);
  assert.equal(r.stopped.total.margin_pct, Math.round(((excelRev + delivered - 6000 * (excelPcs + appPcs)) / (excelRev + delivered)) * 1000) / 10);
  assert.ok(!r.live.below_landing.some((w) => w.order_id.startsWith("X5B-")));
  assert.ok(r.stopped.below_landing.some((w) => w.product === P.engine.name && w.price === 1000 && w.loss === 5000), "the oil sold at 1,000 under a 6,000 landing cost");
});

test("product card monthly quantity: live the Excel's; stopped + the delivered app pieces (not the cancelled / confirmed ones)", async () => {
  const brake = await both(() => productMonthlyQty({ id: P.brake.id, erp_product_id: P.brake.erp }));
  assert.deepEqual([brake.live, brake.stopped], [1, Math.round(((3 + 3 + 1 + 2) / 3) * 10) / 10]);
  const hyd = await both(() => productMonthlyQty({ id: P.hyd.id, erp_product_id: P.hyd.erp }));
  assert.deepEqual([hyd.live, hyd.stopped], [0, 0]);
  const api = await both(async () => (await apiRequest(`/api/products/${P.brake.id}`, { cookie })).data.monthly_qty);
  assert.deepEqual([api.live, api.stopped], [brake.live, brake.stopped]);
});

test("volume actuals: live the Excel's; stopped + the delivered app pieces of the window (also a customer without an ERP id)", async () => {
  const window = { from: shift(TODAY, -10), to: TODAY, months: 1 };
  const a = await recorded(() => both(async () => {
    const map = await customerActuals([C.u.id, C.f3.id], pool, { window, mappings: await skuMappings() });
    return { u: map.get(C.u.id) ?? null, f3: map.get(C.f3.id) ?? null };
  }));
  assert.deepEqual([a.live.u, a.live.f3], [null, null], "live: no Excel line in these 10 days");
  const brakeLine = (await pool.query("SELECT id FROM volume_potential_lines WHERE code = 'brake'")).rows[0].id;
  assert.equal(a.stopped.u.by_line[brakeLine], 2, "2 x 1 L brake fluid, delivered; the cancelled / confirmed hydraulic orders not at all");
  assert.equal(a.stopped.f3.total, 4 + 1);
  const skus = await recorded(() => both(async () => (await skuMappings()).find((s) => s.sku_key === P.anti.erp.toLowerCase()) ?? null));
  assert.equal(skus.live, null, "live: antifreeze never sold in the Excel");
  assert.deepEqual([skus.stopped.qty_12m, skus.stopped.line_code], [2, "coolant"], "stopped: sold in the app, placed like any product");
});

test("pivot sales source: live the Excel's lines; stopped + the delivered app pieces, by origin", async () => {
  const spec = { source: "sales", mode: "pivot", rows: [{ field: "origin" }], values: [{ field: "revenue", agg: "sum" }, { field: "liters", agg: "sum" }] };
  const p = await recorded(() => both(() => runSpec(pool, spec)));
  const cell = (r, origin) => r.cells.find((c) => c[0] === origin && c[3] === 0);
  assert.equal(cell(p.live, "app"), undefined);
  assert.equal(cell(p.live, "excel")[1], cell(p.stopped, "excel")[1], "the Excel's part unchanged");
  assert.equal(cell(p.stopped, "app")[1], O.f1.total + O.f3.total + O.u.total);
  assert.equal(cell(p.stopped, "app")[2], 3 + 2 + 4 + 1 + 2);
  const byCustomer = await recorded(() => runSpec(pool, { source: "sales", mode: "list", fields: ["cust_name", "order", "revenue", "origin"], filters: [{ field: "origin", op: "in", value: ["app"] }] }));
  assert.ok(byCustomer.rows.some((r) => r[0] === C.f3.name && r[3] === "app"), "an app line keeps its customer without an ERP id");
});

// ---- the review's fixes (X5c-B review, 2026-12-27) ----

// a return of `pieces` [[order item id, qty]] decided on an order
async function giveBack(orderId, customer, credit, pieces, { resolution = "credit" } = {}) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO order_returns (order_id, customer_id, kind, status, reason, order_status_at_request, credit_amd, resolution, requested_at, decided_at)
     VALUES ($1, $2, 'return', 'approved', 'damaged', 'delivered', $3, $4, now(), now()) RETURNING id`,
    [orderId, customer.id, credit, resolution]
  );
  for (const [itemId, qty] of pieces) {
    await pool.query("INSERT INTO order_return_items (return_id, order_item_id, product_name, quantity) VALUES ($1, $2, 'x', $3)", [r.id, itemId, qty]);
  }
  return r.id;
}
const itemsOf = async (orderId) => (await pool.query("SELECT id, product_id FROM order_items WHERE order_id = $1 ORDER BY id", [orderId])).rows;

test("funnel repair: each move judged by the fixed count AS OF its day; false falls go, real ones stay; since and stage restored; idempotent; once", async () => {
  // Dedicated customers with sales on fixed days around the moves (the moves are dated in December 2026: the per-day rule must see the
  // sales delivered by each move's day). Scenario letters as in the review (C, E) and Codex on #850 (P1, P2).
  const mk = async (key, tier, { erp = false, expected = 1000 } = {}) => {
    C[key] = await createCustomer({ created_by: admin.id, erp_customer_id: erp ? `X5B${key}${stamp}` : null, name: `X5B ${key} ${stamp}` });
    await pool.query("UPDATE customers SET customer_tier = $2, expected_volume_l = $3 WHERE id = $1", [C[key].id, tier, expected]);
    return C[key];
  };
  const ra = await mk("ra", "silver", { erp: true }); // A: Excel 2 groups + app 2 groups (5 Dec) -> 3 on 15 Dec: the fall 3 -> 2 is false
  await excelLine(ra, "ra1", "2026-11-20", P.engine, 5, 100000);
  await excelLine(ra, "ra2", "2026-11-20", P.trans, 2, 20000);
  await order(ra, "2026-12-05", [[P.brake, 3, 20000], [P.anti, 2, 20000]]);
  const rb = await mk("rb", "silver", { erp: true }); // B: 1 group, 2 throughout: real falls, untouched
  await excelLine(rb, "rb1", "2026-11-20", P.engine, 1, 20000);
  const rd = await mk("rd", "bronze"); // D: 2 groups, little volume -> 3 from 5 Dec: 4 -> 2 went too far
  await order(rd, "2026-12-05", [[P.engine, 1, 20000], [P.brake, 1, 20000]]);
  const rp2 = await mk("rp2", "bronze"); // P2: the same, then a "recovery" 2 -> 3 that only undoes the overshoot
  await order(rp2, "2026-12-05", [[P.engine, 1, 20000], [P.brake, 1, 20000]]);
  const rc = await mk("rc", "bronze"); // C: 3 throughout: the false fall and the climb back both go
  await order(rc, "2026-12-05", [[P.engine, 1, 20000], [P.brake, 1, 20000]]);
  const re = await mk("re", "bronze", { expected: 50 }); // E: 3 on 12 Dec; 120 L delivered on 17 Dec -> 4 on 18 Dec: a real climb
  await order(re, "2026-12-05", [[P.engine, 1, 20000], [P.brake, 1, 20000]]);
  await order(re, "2026-12-17", [[P.engine, 30, 20000]]);
  const r1 = await mk("r1", "silver", { erp: true }); // P1: really 2 on 12 Dec (3 groups), back to 3 with the antifreeze delivered on 24 Dec
  for (const [i, p] of [[1, P.engine], [2, P.trans], [3, P.brake]]) await excelLine(r1, `r1${i}`, "2026-11-01", p, 1, 20000);
  await order(r1, "2026-12-24", [[P.anti, 2, 20000]]);

  const ids = [ra, rb, rd, rp2, rc, re, r1].map((c) => c.id);
  const stored = [[ra, 2, "2026-12-15T10:00:00Z"], [rb, 2, "2026-12-16T10:00:00Z"], [rd, 2, "2026-12-14T10:00:00Z"], [rp2, 3, "2026-12-20T10:00:00Z"],
    [rc, 3, "2026-12-15T10:00:00Z"], [re, 4, "2026-12-18T10:00:00Z"], [r1, 3, "2026-12-24T14:00:00Z"]];
  for (const [c, stage, since] of stored) {
    await pool.query("INSERT INTO customer_funnel_stage (customer_id, stage, since) VALUES ($1, $2, $3) ON CONFLICT (customer_id) DO UPDATE SET stage = EXCLUDED.stage, since = EXCLUDED.since", [c.id, stage, since]);
  }
  const move = (c, from, to, at) => pool.query("INSERT INTO customer_funnel_moves (customer_id, from_stage, to_stage, moved_at) VALUES ($1, $2, $3, $4) RETURNING id", [c.id, from, to, at]).then((r) => r.rows[0].id);
  await move(ra, 2, 3, "2026-11-20T10:00:00Z"); // before the stop: kept
  await move(ra, 3, 2, "2026-12-15T10:00:00Z");
  const rbMoves = [await move(rb, 3, 2, "2026-12-09T12:00:00Z"), await move(rb, 2, 3, "2026-12-12T10:00:00Z"), await move(rb, 3, 2, "2026-12-16T10:00:00Z")];
  await move(rd, 4, 2, "2026-12-14T10:00:00Z");
  await move(rp2, 4, 2, "2026-12-14T10:00:00Z");
  await move(rp2, 2, 3, "2026-12-20T10:00:00Z");
  await move(rc, 2, 3, "2026-11-25T10:00:00Z");
  await move(rc, 3, 2, "2026-12-12T10:00:00Z");
  await move(rc, 2, 3, "2026-12-15T10:00:00Z");
  await move(re, 2, 3, "2026-11-25T10:00:00Z");
  await move(re, 3, 2, "2026-12-12T10:00:00Z");
  await move(re, 2, 4, "2026-12-18T10:00:00Z");
  const r1Moves = [await move(r1, 3, 2, "2026-12-12T10:00:00Z"), await move(r1, 2, 3, "2026-12-24T14:00:00Z")];

  await pool.query("INSERT INTO customer_funnel_meta (id, rules) VALUES (1, '{\"old\": true}') ON CONFLICT (id) DO UPDATE SET rules = '{\"old\": true}'");
  await setStopped(false);
  assert.equal((await recordFunnelMoves()).repaired, undefined, "live: no repair");
  await setStopped(true);
  const first = await recordFunnelMoves();
  assert.deepEqual(first.repaired, { repaired: 5, deleted: 8, added: 3, restored: 5 }, "A, D, P2, C, E repaired; B and P1 untouched");
  assert.equal(first.moves, 0, "a rule change: no move of its own");
  const marker = (await pool.query("SELECT rules ->> 'x5c_repaired_at' AS at FROM customer_funnel_meta WHERE id = 1")).rows[0].at;
  assert.ok(marker, "the repair's marker is kept in the rules");

  const iso = (d) => d.toISOString().slice(0, 16);
  const { rows: left } = await pool.query("SELECT id, customer_id, from_stage, to_stage, moved_at FROM customer_funnel_moves WHERE customer_id = ANY($1) ORDER BY moved_at, id", [ids]);
  const movesOf = (c) => left.filter((m) => m.customer_id === c.id).map((m) => [m.from_stage, m.to_stage, iso(m.moved_at)]);
  assert.deepEqual(movesOf(ra), [[2, 3, "2026-11-20T10:00"]], "A: the false fall goes");
  assert.deepEqual(left.filter((m) => m.customer_id === rb.id).map((m) => m.id), rbMoves, "B: real falls and the up move untouched");
  assert.deepEqual(movesOf(rd), [[4, 3, "2026-12-14T10:00"]], "D: 4 -> 2 was 4 -> 3");
  assert.deepEqual(movesOf(rp2), [[4, 3, "2026-12-14T10:00"]], "P2: one move 4 -> 3, the 'recovery' was only the overshoot");
  assert.deepEqual(movesOf(rc), [[2, 3, "2026-11-25T10:00"]], "C: the false fall and its climb back go");
  assert.deepEqual(movesOf(re), [[2, 3, "2026-11-25T10:00"], [3, 4, "2026-12-18T10:00"]], "E: the real climb starts from the stage held");
  assert.deepEqual(left.filter((m) => m.customer_id === r1.id).map((m) => m.id), r1Moves, "P1: the real fall of 12 Dec and the recovery of 24 Dec both kept");

  const f = await computeFunnel();
  const todayStage = new Map(f.customers.map((c) => [c.id, c.stage]));
  const { rows: st } = await pool.query("SELECT customer_id, stage, since FROM customer_funnel_stage WHERE customer_id = ANY($1)", [ids]);
  const of = new Map(st.map((r) => [r.customer_id, [r.stage, iso(r.since)]]));
  for (const [c, since] of [[ra, "2026-11-20T10:00"], [rb, "2026-12-16T10:00"], [rd, "2026-12-14T10:00"], [rp2, "2026-12-14T10:00"], [rc, "2026-11-25T10:00"], [re, "2026-12-18T10:00"], [r1, "2026-12-24T14:00"]]) {
    assert.deepEqual(of.get(c.id), [todayStage.get(c.id), since], `${c.name}: today's stage, since its newest move left`);
  }

  // the next runs: no repair, no move; the repair itself run again changes nothing (idempotent)
  const second = await recordFunnelMoves();
  assert.equal(second.repaired, undefined);
  assert.equal(second.moves, 0);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    assert.deepEqual(await repairFalseDownMoves(client, f, { before: marker }), { repaired: 0, deleted: 0, added: 0, restored: 0 });
    await client.query("COMMIT");
  } finally {
    client.release();
  }
});


test("funnel repair runs once for good: a real fall after it survives an Excel restart and a new stop", async () => {
  const { rows: [{ at: marker }] } = await pool.query("SELECT rules ->> 'x5c_repaired_at' AS at FROM customer_funnel_meta WHERE id = 1");
  assert.ok(marker);
  // a fall logged after the repair that the repair's rule alone would call false (f1 stands at 3 now)
  const real = (await pool.query("INSERT INTO customer_funnel_moves (customer_id, from_stage, to_stage, moved_at) VALUES ($1, 3, 2, now()) RETURNING id", [C.f1.id])).rows[0].id;
  await setStopped(false);
  assert.equal((await recordFunnelMoves()).repaired, undefined);
  assert.equal((await pool.query("SELECT rules ->> 'x5c_repaired_at' AS at FROM customer_funnel_meta WHERE id = 1")).rows[0].at, marker, "the marker survives a live run");
  await setStopped(true);
  assert.equal((await recordFunnelMoves()).repaired, undefined, "a new stop does not repair again");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM customer_funnel_moves WHERE id = $1", [real])).rows[0].n, 1, "the real fall is kept");
  // and the repair itself only reads moves logged before its run
  const f = await computeFunnel();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    assert.equal((await repairFalseDownMoves(client, f, { before: marker })).deleted, 0);
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
});

test("appSales for one customer = the company-wide run's rows of that customer (pairs, a shared Customer ID, a replacement, to_check)", async () => {
  await setStopped(true);
  const E = `X5BS${stamp}`;
  const s1 = (C.s1 = await createCustomer({ created_by: admin.id, erp_customer_id: E, name: `X5B s1 ${stamp}` }));
  const s2 = (C.s2 = await createCustomer({ created_by: admin.id, erp_customer_id: `${E} `, name: `X5B s2 ${stamp}` })); // the same Customer ID, typed with a space
  const s3 = (C.s3 = await createCustomer({ created_by: admin.id, erp_customer_id: `X5BT${stamp}`, name: `X5B s3 ${stamp}` }));
  const paired = await order(s1, shift(TODAY, -5), [[P.brake, 2, 25000]]); // the Excel holds the same sale: to_check
  await pool.query(
    "INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty, revenue_amd, sales_rep) VALUES ($1, $2, $3, $4, 'Castrol', 'x', '1', 2, 50000, 'retail')",
    [E, `X5BX-${stamp}-s1`, shift(TODAY, -5), P.brake.erp]
  );
  const shared = await order(s2, shift(TODAY, -4), [[P.anti, 3, 10000]]);
  const original = await order(s1, shift(TODAY, -6), [[P.brake, 3, 20000]]);
  const ret = await giveBack(original.id, s1, 20000, [[(await itemsOf(original.id))[0].id, 1]], { resolution: "replacement" });
  const replacement = await order(s1, shift(TODAY, -2), [[P.brake, 1, 20000]]);
  await pool.query("UPDATE orders SET replacement_for_return_id = $2 WHERE id = $1", [replacement.id, ret]);
  await order(s3, shift(TODAY, -3), [[P.engine, 1, 20000]]);
  const all = await appSales({ from: APP_SALES_FROM, to: TODAY });
  for (const c of [s1, s2, s3]) {
    const one = await appSales({ from: APP_SALES_FROM, to: TODAY }, pool, { customerId: c.id });
    const mine = (rows) => rows.filter((r) => r.customer_id === c.id);
    assert.deepEqual(mine(one.counted), mine(all.counted), `counted of ${c.name}`);
    assert.deepEqual(mine(one.to_check), mine(all.to_check), `to_check of ${c.name}`);
  }
  assert.ok(all.to_check.some((r) => r.id === paired.id));
  assert.ok(all.counted.some((r) => r.id === shared.id) && all.counted.some((r) => r.id === original.id && r.amount === 40000));
});

test("repeat last order: the pieces kept, net of a partial return (stopped)", async () => {
  await setStopped(true);
  const r = (C.r = await createCustomer({ created_by: admin.id, name: `X5B r ${stamp}` }));
  const o = await order(r, shift(TODAY, -3), [[P.brake, 3, 20000], [P.anti, 1, 20000]]);
  const [brakeItem, antiItem] = await itemsOf(o.id);
  await giveBack(o.id, r, 40000, [[brakeItem.id, 1], [antiItem.id, 1]]);
  const last = await buildReorderProfile(r.id, { from: "last" });
  assert.deepEqual([last.lines.source, last.lines.lines.map((l) => [l.product_id, l.quantity])], [`app:${o.id}`, [[P.brake.id, 2]]]);
  const list = (await apiRequest(`/api/customers/${r.id}/erp-orders?scope=all&app=1`, { cookie })).data;
  assert.equal(list[0].total_amd, 40000, "the sale net of its return");
});

test("pivot: an app line of a product without an ERP id keeps its product's family", async () => {
  await setStopped(true);
  const grease = (P.grease = (await pool.query(
    "INSERT INTO products (name, brand, family, unit, size_l, unit_price_amd, landing_cost_amd, active) VALUES ($1, 'Castrol', 'Grease', '1L', 1, 9000, 3000, true) RETURNING id, name",
    [`Spheerol ${stamp}`]
  )).rows[0]);
  await order(C.f3, shift(TODAY, -2), [[grease, 2, 9000]]);
  const p = await recorded(() => runSpec(pool, { source: "sales", mode: "list", fields: ["product", "family", "origin"], filters: [{ field: "origin", op: "in", value: ["app"] }] }));
  assert.ok(p.rows.some((r) => r[0] === grease.name && r[1] === "Grease"));
});
