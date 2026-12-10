// Stock history and the demand model (owner, 2026-12-10): the stock of every product is recorded once a day (idempotent), and Purchase
// suggestions leave the recorded out-of-stock weeks out of a product's sales history instead of reading them as weeks of no demand.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, loginAs, apiRequest } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { recordStockDay } from "../../src/products/stockHistory.js";
import { buildPurchaseSuggestions } from "../../src/products/purchaseSuggestionsData.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now();
const erpIds = [];
let admin;

test.before(async () => {
  await startTestServer();
  admin = await loginAs((await createUser("admin")).email);
});
test.after(async () => {
  await pool.query("DELETE FROM erp_order_lines WHERE product_id = ANY($1)", [erpIds]);
  await cleanupAll();
  await stopTestServer();
});

// sells `perWeek` every week of the last half year except the weeks in `emptyWeeks` (0 = the newest)
async function product(name, perWeek, stock, emptyWeeks = []) {
  const p = await createProduct({ name: `${name} ${stamp}` });
  const erpId = `ITEST-SH-${erpIds.length}-${stamp}`;
  erpIds.push(erpId);
  await pool.query("UPDATE products SET erp_product_id = $2, unit = '20L', stock_qty = $3, created_at = now() - interval '2 years' WHERE id = $1", [p.id, erpId, stock]);
  for (let w = 0; w < 26; w += 1) {
    if (emptyWeeks.includes(w)) continue;
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ('ITEST-SH', $1, CURRENT_DATE - $2::int, $3, $4, 1)", [`ITEST-SH-${erpId}-${w}`, w * 7 + 1, erpId, perWeek]);
  }
  return p;
}
const lineOf = (data, id) => data.suppliers.flatMap((g) => g.lines).find((l) => l.product_id === id);

test("recordStockDay: one row per product per day, a second write replaces it, old rows are pruned", async () => {
  const p = await product("ITEST-SH Record", 7, 30);
  const today = yerevanToday();
  await pool.query("INSERT INTO product_stock_days (product_id, day, stock_qty, free_qty) VALUES ($1, $2::date - 500, 9, 9), ($1, $2::date - 399, 8, 8)", [p.id, today]);
  const first = await recordStockDay(pool, today);
  assert.equal(first.day, today);
  assert.ok(first.written >= 1);
  await pool.query("UPDATE products SET stock_qty = 0 WHERE id = $1", [p.id]);
  await recordStockDay(pool, today);
  await recordStockDay(pool, today);
  const { rows } = await pool.query("SELECT to_char(day, 'YYYY-MM-DD') AS day, stock_qty, free_qty FROM product_stock_days WHERE product_id = $1 ORDER BY day", [p.id]);
  assert.equal(rows.length, 2, "the 500-day-old row is pruned, the 399-day-old one kept, today written once");
  assert.deepEqual(rows[1], { day: today, stock_qty: 0, free_qty: 0 });
  assert.equal(rows[0].stock_qty, 8);
  // a product without a known stock or not active gets no row
  const hidden = await createProduct({ name: `ITEST-SH Hidden ${stamp}` });
  await recordStockDay(pool, today);
  assert.equal((await pool.query("SELECT 1 FROM product_stock_days WHERE product_id = $1", [hidden.id])).rowCount, 0, "stock unknown: nothing to record");
});

test("purchase suggestions: recorded out-of-stock weeks are left out of the demand, the order grows back to the real sales", async () => {
  // 7 a week = 1 a day; weeks 1-6 had an empty shelf (no sales), the newest week sells again; 20 on the shelf now
  const p = await product("ITEST-SH Stockout", 7, 20, [1, 2, 3, 4, 5, 6]);
  await pool.query("UPDATE app_settings SET demand_lead_time_days = 45, demand_cover_days = 45 WHERE id = 1");
  const before = lineOf(await buildPurchaseSuggestions(pool), p.id);
  assert.ok(before, "the product needs buying");
  assert.equal(before.stockout_weeks, 0, "no history yet and the product is in stock: nothing is guessed");
  assert.ok(before.daily_demand < 0.75, `the empty weeks read as no demand: ${before.daily_demand}`);

  // the history: free stock 0 on 5 days of each of those weeks
  for (const w of [1, 2, 3, 4, 5, 6]) {
    for (let d = 1; d <= 5; d += 1) await pool.query("INSERT INTO product_stock_days (product_id, day, stock_qty, free_qty) VALUES ($1, CURRENT_DATE - $2::int, 0, 0)", [p.id, w * 7 + d]);
  }
  const after = lineOf(await buildPurchaseSuggestions(pool), p.id);
  assert.equal(after.stockout_weeks, 6);
  assert.equal(after.stockout_guessed, 0);
  assert.ok(Math.abs(after.daily_demand - 1) < 0.01, `1 a day again: ${after.daily_demand}`);
  assert.ok(after.order > before.order, `${after.order} > ${before.order}`);
  assert.equal(after.days_now, 20);
  assert.equal(after.days_with_coming, null, "nothing is on the way");

  // the same numbers reach the screen's API, and the warehouse list uses the same history
  const res = await apiRequest("/api/purchases/suggestions", { cookie: admin });
  assert.equal(res.status, 200);
  assert.equal(lineOf(res.data, p.id).stockout_weeks, 6);
  const inv = await apiRequest(`/api/warehouse/inventory?q=${encodeURIComponent(`ITEST-SH Stockout ${stamp}`)}`, { cookie: admin });
  assert.equal(inv.status, 200);
  const row = inv.data.find((r) => r.id === p.id);
  assert.ok(Math.abs(row.daily_demand - 1) < 0.01, `warehouse: ${row.daily_demand}`);
  const reorder = (await apiRequest("/api/warehouse/reorder-suggestions", { cookie: admin })).data.find((r) => r.id === p.id);
  assert.ok(Math.abs(reorder.daily_demand - 1) < 0.01);
  assert.equal(reorder.days_now, 20);
  assert.equal(reorder.days_with_coming, null);
});

test("purchase suggestions: out of stock now with no sale since (no history) is estimated; a week the history knows in stock is not", async () => {
  const p = await product("ITEST-SH Out now", 7, 0, [0, 1, 2, 3]);
  let line = lineOf(await buildPurchaseSuggestions(pool), p.id);
  assert.equal(line.stockout_weeks, 4);
  assert.equal(line.stockout_guessed, 4);
  assert.ok(Math.abs(line.daily_demand - 1) < 0.01, `${line.daily_demand}`);
  // the history says the newest week HAD stock on 5 days and nothing sold: that week is a real week of no demand, and the guess stops
  for (let d = 1; d <= 5; d += 1) await pool.query("INSERT INTO product_stock_days (product_id, day, stock_qty, free_qty) VALUES ($1, CURRENT_DATE - $2::int, 6, 6)", [p.id, d]);
  line = lineOf(await buildPurchaseSuggestions(pool), p.id);
  assert.equal(line.stockout_weeks, 0);
  assert.ok(line.daily_demand < 0.9);
});
