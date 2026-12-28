// The opening month's carry-over (owner decision 2026-12-28, orders/stockCount.js): while the Excel is stopped, the opening month's products
// not counted by its last working day are listed in the next month's first 7 days ("Left from <month>"), counted once (a recount above the
// limits in the same window), saved on the opening month's row and applied from its Month tab; they are not planned in the next month
// meanwhile; after day 7 they stay "not counted". Live mode and any other month: nothing carries over. The clock is faked by dating
// everything in 2025 (opening month January 2025, the Excel stopped in November 2024). Made-up data only.
// Runs alone (isolated-tests.txt): it stops the Excel and sets the opening month, company-wide settings, and plans whole months.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { saveCount, closeDay, clearCount, dayList, dayNumbers, ensurePlan, workingDaysOfMonth } from "../../src/orders/stockCount.js";
import { applyCount, openingList } from "../../src/orders/stockBaseline.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";

const stamp = Date.now().toString(36);
const OPEN = "2025-01-01";
const NEXT = "2025-02-01";
const OTHER = "2025-03-01"; // not the opening month
const AFTER_OTHER = "2025-04-01";
const STOP = "2024-11-20T08:00:00Z";
const STOP_DAY = "2024-11-19"; // the Excel's newest order day
const N = (d) => `2025-02-${String(d).padStart(2, "0")}`;
const at = (day, hh) => new Date(`${day}T${String(hh).padStart(2, "0")}:00:00+04:00`).toISOString(); // Yerevan
const days = new Set(); // closed days, deleted at the end

let wm;
let admin;
let lastDay; // January's last working day
const P = {};
let saved;

async function product(key, stock = 100) {
  const p = await createProduct({ name: `Carry ${key} ${stamp}` });
  await pool.query("UPDATE products SET stock_qty = $2, landing_cost_amd = 1000, stock_changed_at = $3::timestamptz - interval '30 days', synced_at = $3 WHERE id = $1", [p.id, stock, STOP]);
  P[key] = p.id;
}
const count = (key, qty, day) => saveCount(pool, wm, { productId: P[key], qty, countedAt: at(day, 10) }, day);
const close = async (day) => {
  days.add(day);
  return closeDay(pool, day, wm.id);
};
const row = async (month, key) => (await pool.query("SELECT *, to_char(counted_day, 'YYYY-MM-DD') AS day FROM stock_counts WHERE month = $1 AND product_id = $2", [month, P[key]])).rows[0];
const listed = async (day, key) => (await dayList(pool, day, { showExpected: true })).items.find((i) => i.product_id === P[key]);
const setLive = async (live) => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2 WHERE id = 1", [live ? null : STOP, live ? null : STOP_DAY]);
  forgetExcelStopped();
};

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT opening_count_month, stock_recount_pcs, stock_recount_amd, excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  wm = await createUser("warehouse_manager");
  admin = await createUser("admin");
  // Done: counted in January. Feb3: left, counted on 3 February. Big: left, counted far off on the 3rd, recounted on the 5th.
  // Never: left, never counted. Other: a product of a month that is not the opening month.
  for (const k of ["Done", "Feb3", "Big", "Never", "Other"]) await product(k);
  const jan = await workingDaysOfMonth(pool, OPEN);
  lastDay = jan.at(-1);
  await pool.query(
    "INSERT INTO stock_counts (month, product_id, planned_date) SELECT $1, x, $2 FROM unnest($3::int[]) x",
    [OPEN, lastDay, [P.Done, P.Feb3, P.Big, P.Never]]
  );
  await pool.query("INSERT INTO stock_counts (month, product_id, planned_date) VALUES ($1, $2, $3)", [OTHER, P.Other, (await workingDaysOfMonth(pool, OTHER)).at(-1)]);
  await pool.query("UPDATE app_settings SET opening_count_month = $1, excel_stopped_at = $2, excel_last_order_day = $3, excel_stopped_set_at = NULL, stock_recount_pcs = 10, stock_recount_amd = 50000 WHERE id = 1", [OPEN, STOP, STOP_DAY]);
  forgetExcelStopped();
});

test.after(async () => {
  const ids = Object.values(P);
  await pool.query("DELETE FROM stock_baseline_log WHERE product_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM stock_count_days WHERE day = ANY($1::date[])", [[...days]]);
  // the months this file planned (2025: no real data lives there)
  await pool.query("DELETE FROM stock_counts WHERE product_id = ANY($1::int[]) OR month = ANY($2::date[])", [ids, [NEXT, AFTER_OTHER]]);
  await pool.query(
    "UPDATE app_settings SET opening_count_month = $1, stock_recount_pcs = $2, stock_recount_amd = $3, excel_stopped_at = $4, excel_last_order_day = $5, excel_stopped_set_at = $6 WHERE id = 1",
    [saved.opening_count_month, saved.stock_recount_pcs, saved.stock_recount_amd, saved.excel_stopped_at, saved.excel_last_order_day, saved.excel_stopped_set_at]
  );
  forgetExcelStopped();
  await cleanupAll();
  await stopTestServer();
});

test("January's last working day: one counted, three left; nothing carries yet inside January", async () => {
  assert.equal((await count("Done", 100, lastDay)).item.recount_needed, false);
  const r = await close(lastDay);
  assert.equal(r.day.left_over, 3);
});

test("live mode: nothing carries over, the next month plans every product as before", async () => {
  await setLive(true);
  try {
    assert.equal(await listed(N(2), "Never"), undefined, "not on the list");
    assert.equal((await count("Never", 5, N(2))).status, 404, "cannot be counted on the opening row");
    await ensurePlan(pool, N(1), { force: true });
    for (const k of ["Done", "Feb3", "Big", "Never"]) assert.ok(await row(NEXT, k), `${k} planned in February`);
  } finally {
    await pool.query("DELETE FROM stock_counts WHERE month = $1", [NEXT]); // the February plan is made again below, with the Excel stopped
    await setLive(false);
  }
});

test("Excel stopped: the left products are on 1-7 February as 'Left from January', not in February's plan", async () => {
  await ensurePlan(pool, N(1), { force: true });
  assert.ok(await row(NEXT, "Done"), "counted in January: planned in February as usual (report-only)");
  for (const k of ["Feb3", "Big", "Never"]) assert.equal(await row(NEXT, k), undefined, `${k} is not planned again in February`);
  for (const d of [1, 3, 7]) {
    const it = await listed(N(d), "Never");
    assert.ok(it, `on ${N(d)}`);
    assert.deepEqual([it.left_from, it.counted, it.carried], [OPEN, false, true]);
  }
  assert.equal(await listed(N(8), "Never"), undefined, "not on the 8th");
  assert.equal((await listed(N(7), "Done"))?.left_from, undefined, "a product counted in January is not left over (only February's own plan)");
  const n = await dayNumbers(pool, N(3));
  assert.ok(n.due >= 3 && n.left_over >= 3, JSON.stringify(n));
});

test("counted on 3 February: an opening count, counted once, ready once the day is closed, Apply sets the stock", async () => {
  const r = await count("Feb3", 97, N(3));
  assert.equal(r.item.recount_needed, false, JSON.stringify(r));
  const opening = await row(OPEN, "Feb3");
  assert.deepEqual([opening.counted_qty, opening.day, opening.expected_qty], [97, N(3), 100], "saved on January's row, on the day it was counted");
  // a wrong tap can be taken back the same day, and counted again
  assert.equal((await clearCount(pool, P.Feb3, N(3))).ok, true);
  assert.equal((await row(OPEN, "Feb3")).counted_at, null);
  assert.equal((await count("Feb3", 97, N(3))).item.counted_qty, 97);
  const it = await listed(N(3), "Feb3");
  assert.deepEqual([it.counted, it.counted_qty, it.left_from], [true, 97, OPEN]);
  // far off: a recount is due on a later day of the window
  assert.equal((await count("Big", 70, N(3))).item.recount_needed, true);
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.Feb3] }, admin)).applied, [], "its day is not closed yet");
  await close(N(3));
  // counted once: not on a later day's list, and a second count is refused
  assert.equal(await listed(N(4), "Feb3"), undefined);
  assert.equal((await count("Feb3", 50, N(4))).status, 404);
  // not planned in February after its count either (the opening count stands for it)
  await ensurePlan(pool, N(4), { force: true });
  assert.equal(await row(NEXT, "Feb3"), undefined);
  const list = await openingList(pool, OPEN, N(4));
  const of = (k) => list.items.find((i) => i.product_id === P[k]);
  assert.deepEqual([of("Feb3").counted_next_month, of("Feb3").eligible], [true, true]);
  assert.deepEqual([of("Big").recount_needed, of("Big").eligible], [true, false]);
  assert.equal(of("Done").counted_next_month, false);
  assert.deepEqual([of("Never").counted, of("Never").count_by], [false, N(7)], "still to count in the window");
  const applied = await applyCount(pool, { month: OPEN, productIds: [P.Feb3] }, admin);
  assert.deepEqual(applied.applied.map((a) => [a.product_id, a.counted_qty]), [[P.Feb3, 97]]);
  assert.equal((await pool.query("SELECT stock_qty FROM products WHERE id = $1", [P.Feb3])).rows[0].stock_qty, 97);
});

test("the recount in the same window clears the flag and can be applied", async () => {
  const r = await count("Big", 72, N(5));
  assert.equal(r.item.recount_needed, false);
  const b = await row(OPEN, "Big");
  assert.deepEqual([b.counted_qty, b.first_counted_qty, b.day], [72, 70, N(5)]);
  await close(N(5));
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.Big] }, admin)).applied.map((a) => a.counted_qty), [72]);
});

test("after day 7: not counted for good, never applied; then planned in February's remaining days (report-only), once", async () => {
  assert.equal((await count("Never", 90, N(8))).status, 404, "outside the window");
  assert.equal((await row(OPEN, "Never")).counted_at, null);
  const list = await openingList(pool, OPEN, N(8));
  const never = list.items.find((i) => i.product_id === P.Never);
  assert.deepEqual([never.counted, never.count_by, never.eligible], [false, null, false]);
  assert.equal(list.totals.not_counted, 1);
  assert.equal(list.totals.counted_next_month, 2, "Feb3 and Big");
  assert.equal(list.totals.counted, 3);
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.Never] }, admin)).applied, []);
  await ensurePlan(pool, N(10), { force: true });
  const feb = await row(NEXT, "Never");
  assert.ok(feb && feb.planned_date.toISOString().slice(0, 10) >= N(10), "planned in a remaining day of February");
  for (const k of ["Feb3", "Big"]) assert.equal(await row(NEXT, k), undefined, `${k}: no second count in February`);
  const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM stock_counts WHERE month = $1 AND product_id = ANY($2::int[])", [NEXT, [P.Done, P.Feb3, P.Big, P.Never]]);
  assert.equal(n, 2, "February plans Done and Never once each");
});

test("a month that is not the opening month: nothing carries over", async () => {
  const d3 = "2025-04-03";
  assert.equal(await listed(d3, "Other"), undefined);
  assert.equal((await count("Other", 5, d3)).status, 404);
  await ensurePlan(pool, "2025-04-01", { force: true });
  assert.ok(await row(AFTER_OTHER, "Other"), "planned in April as usual");
  assert.equal((await row(OTHER, "Other")).counted_at, null);
});
