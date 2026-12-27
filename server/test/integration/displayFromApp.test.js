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
import { forgetAppSaleLines } from "../../src/reports/appSaleLines.js";
import { computeFunnel, recordFunnelMoves, repairFalseDownMoves, PRODUCT_GROUP_SQL } from "../../src/team/vaghinak/funnel.js";
import { computeNextSteps } from "../../src/team/vaghinak/nextSteps.js";
import { buildReorderProfile, recentOrdersFor } from "../../src/customers/customerReorder.js";
import { orderedProductIdsOf } from "../../src/customers/routes/customers.js";
import { priceRealization } from "../../src/reports/opsReports.js";
import { productMonthlyQty } from "../../src/products/productMonthlySales.js";
import { customerActuals, skuMappings, clearSkuMappings } from "../../src/customers/volumeActuals.js";
import { runSpec } from "../../src/reports/pivot/query.js";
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

test("funnel repair: deletes only the false downward moves since the stop, restores stage and since, idempotent; once at the first app-counting run", async () => {
  await setStopped(false);
  const ids = [C.f1.id, C.f2.id, C.f3.id];
  await pool.query("DELETE FROM customer_funnel_moves WHERE customer_id = ANY($1)", [ids]);
  await pool.query(
    `INSERT INTO customer_funnel_stage (customer_id, stage, since) VALUES ($1, 2, '2026-12-15T10:00:00Z'), ($2, 2, '2026-12-16T10:00:00Z'), ($3, 2, '2026-12-14T10:00:00Z')
     ON CONFLICT (customer_id) DO UPDATE SET stage = EXCLUDED.stage, since = EXCLUDED.since`,
    ids
  );
  const move = (c, from, to, at) => pool.query("INSERT INTO customer_funnel_moves (customer_id, from_stage, to_stage, moved_at) VALUES ($1, $2, $3, $4) RETURNING id", [c.id, from, to, at]).then((r) => r.rows[0].id);
  const m = {
    f1up: await move(C.f1, 2, 3, "2026-11-20T10:00:00Z"), // before the stop: kept; f1's since goes back to it
    f1false: await move(C.f1, 3, 2, "2026-12-15T10:00:00Z"), // false: the fixed count says 3 -> deleted
    f2before: await move(C.f2, 3, 2, "2026-12-09T12:00:00Z"), // before 10 Dec (Yerevan): never touched
    f2up: await move(C.f2, 2, 3, "2026-12-12T10:00:00Z"), // an up move: never touched
    f2real: await move(C.f2, 3, 2, "2026-12-16T10:00:00Z"), // real: the fixed count says 2 -> kept
    f3long: await move(C.f3, 4, 2, "2026-12-14T10:00:00Z"), // too far: the fixed count says 3 -> 4 -> 3
  };
  await pool.query("INSERT INTO customer_funnel_meta (id, rules) VALUES (1, '{\"old\": true}') ON CONFLICT (id) DO UPDATE SET rules = '{\"old\": true}'");
  // live: the job records under the old rules; no repair
  assert.equal((await recordFunnelMoves()).repaired, undefined);
  const live = await pool.query("SELECT count(*)::int AS n FROM customer_funnel_moves WHERE id = ANY($1)", [Object.values(m)]);
  assert.equal(live.rows[0].n, 6);

  // the first run that counts the app's sales repairs, and logs no move of its own (a rule change)
  await setStopped(true);
  const first = await recordFunnelMoves();
  assert.deepEqual(first.repaired, { deleted: 1, shortened: 1, restored: 2 });
  assert.equal(first.moves, 0);
  const { rows: left } = await pool.query("SELECT id, from_stage, to_stage FROM customer_funnel_moves WHERE customer_id = ANY($1) ORDER BY id", [ids]);
  assert.deepEqual(left.map((r) => [r.id, r.from_stage, r.to_stage]), [
    [m.f1up, 2, 3], [m.f2before, 3, 2], [m.f2up, 2, 3], [m.f2real, 3, 2], [m.f3long, 4, 3],
  ]);
  const { rows: st } = await pool.query("SELECT customer_id, stage, since FROM customer_funnel_stage WHERE customer_id = ANY($1)", [ids]);
  const stage = new Map(st.map((r) => [r.customer_id, r]));
  assert.deepEqual([stage.get(C.f1.id).stage, stage.get(C.f1.id).since.toISOString()], [3, "2026-11-20T10:00:00.000Z"], "f1 back where it stood, since its last real move");
  assert.deepEqual([stage.get(C.f2.id).stage, stage.get(C.f2.id).since.toISOString()], [2, "2026-12-16T10:00:00.000Z"], "f2 untouched");
  assert.deepEqual([stage.get(C.f3.id).stage, stage.get(C.f3.id).since.toISOString()], [3, "2026-12-14T10:00:00.000Z"], "f3 on the stage it really fell to");

  // the next runs: no repair, no move; the repair itself run again changes nothing (idempotent)
  const second = await recordFunnelMoves();
  assert.equal(second.repaired, undefined);
  assert.equal(second.moves, 0);
  const f = await computeFunnel();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    assert.deepEqual(await repairFalseDownMoves(client, new Map(f.customers.map((c) => [c.id, c.stage]))), { deleted: 0, shortened: 0, restored: 0 });
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM customer_funnel_moves WHERE customer_id = ANY($1)", [ids])).rows[0].n, 5);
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
  const list = await both(async () => (await apiRequest(`/api/customers/${C.u.id}/erp-orders?scope=all`, { cookie })).data);
  assert.deepEqual(list.live.map((r) => r.order_id), [3, 2, 1].map((i) => `X5BX-${stamp}-u${i}`));
  assert.equal(list.stopped.length, 4);
  assert.deepEqual([list.stopped[0].source, list.stopped[0].app_order_id, list.stopped[0].total_amd, list.stopped[0].order_date], ["app", O.u.id, 40000, shift(TODAY, -3)]);
  assert.ok(!list.stopped.some((r) => [O.ucancel.id, O.uconfirmed.id].includes(r.app_order_id)), "no cancelled or undelivered order");
  // a customer without an ERP id has a history too once stopped
  const noId = await both(async () => (await apiRequest(`/api/customers/${C.f3.id}/erp-orders?scope=recent`, { cookie })).data);
  assert.deepEqual([noId.live.length, noId.stopped.length, noId.stopped[0]?.total_amd], [0, 1, 21000]);
  const card = await both(async () => (await apiRequest(`/api/customers/${C.u.id}`, { cookie })).data);
  assert.equal(card.live.usual_order_amd, null, "live: 3 Excel order days, not enough");
  assert.equal(card.stopped.usual_order_amd, 40000, "stopped: 20k, 40k, 40k (app), 60k -> median 40k");
  assert.equal(String(card.stopped.erp_last_order_date).slice(0, 10), shift(TODAY, -3));
  assert.deepEqual(card.stopped.app_orders_not_in_excel.map((o) => o.id), [O.uconfirmed.id], "only the order on its way is added by the tiles");
  assert.ok(card.live.app_orders_not_in_excel.some((o) => o.id === O.u.id), "live: as before");
});

test("price realization margin: live the Excel's; stopped + the app's pieces (below-landing app line listed)", async () => {
  const r = await both(() => priceRealization(pool, 90));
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
  const a = await both(async () => {
    const map = await customerActuals([C.u.id, C.f3.id], pool, { window, mappings: await skuMappings() });
    return { u: map.get(C.u.id) ?? null, f3: map.get(C.f3.id) ?? null };
  });
  assert.deepEqual([a.live.u, a.live.f3], [null, null], "live: no Excel line in these 10 days");
  const brakeLine = (await pool.query("SELECT id FROM volume_potential_lines WHERE code = 'brake'")).rows[0].id;
  assert.equal(a.stopped.u.by_line[brakeLine], 2, "2 x 1 L brake fluid, delivered; the cancelled / confirmed hydraulic orders not at all");
  assert.equal(a.stopped.f3.total, 4 + 1);
  const skus = await both(async () => (await skuMappings()).find((s) => s.sku_key === P.anti.erp.toLowerCase()) ?? null);
  assert.equal(skus.live, null, "live: antifreeze never sold in the Excel");
  assert.deepEqual([skus.stopped.qty_12m, skus.stopped.line_code], [2, "coolant"], "stopped: sold in the app, placed like any product");
});

test("pivot sales source: live the Excel's lines; stopped + the delivered app pieces, by origin", async () => {
  const spec = { source: "sales", mode: "pivot", rows: [{ field: "origin" }], values: [{ field: "revenue", agg: "sum" }, { field: "liters", agg: "sum" }] };
  const p = await both(() => runSpec(pool, spec));
  const cell = (r, origin) => r.cells.find((c) => c[0] === origin && c[3] === 0);
  assert.equal(cell(p.live, "app"), undefined);
  assert.equal(cell(p.live, "excel")[1], cell(p.stopped, "excel")[1], "the Excel's part unchanged");
  assert.equal(cell(p.stopped, "app")[1], O.f1.total + O.f3.total + O.u.total);
  assert.equal(cell(p.stopped, "app")[2], 3 + 2 + 4 + 1 + 2);
  const byCustomer = await runSpec(pool, { source: "sales", mode: "list", fields: ["cust_name", "order", "revenue", "origin"], filters: [{ field: "origin", op: "in", value: ["app"] }] });
  assert.ok(byCustomer.rows.some((r) => r[0] === C.f3.name && r[3] === "app"), "an app line keeps its customer without an ERP id");
});
