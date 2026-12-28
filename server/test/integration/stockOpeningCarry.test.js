// The opening month's carry-over (owner decision 2026-12-28, orders/stockCount.js): while the Excel is stopped, the opening month's products
// not counted by its last working day are listed in the window = the next month's first 7 WORKING days, every day up to the 7th working day
// included ("Left from <month>"), counted once (a recount above the limits in the same window), saved on the opening month's row and applied
// from its Month tab; they are not planned in the next month meanwhile; after the window they stay "not counted". Live mode and any other
// month: nothing carries over. The clock is faked by dating everything in 2025 (opening month January 2025, the Excel stopped in November
// 2024; February 2025: Sat 1, Sun 2, the 7th working day Sat 8, so the window is 1-8 February), plus one case on the real calendar of
// January / February 2027 (Sat 30 January the last working day; Sun 7 February inside the window, Mon 8 its last day). Made-up data only.
// Runs alone (isolated-tests.txt): it stops the Excel and sets the opening month, company-wide settings, and plans whole months.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { saveCount, closeDay, clearCount, closeOpenDays, dayList, dayNumbers, ensurePlan, workingDaysOfMonth } from "../../src/orders/stockCount.js";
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
const LEFT_KEYS = ["Feb3", "Big", "Stuck", "Sun", "Late", "Never"];
let LEFT;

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
  // Stuck: left, counted far off on the 3rd, never recounted. Sun: left, counted on Sunday 2 February. Late: left, counted on the window's
  // last day without signal, the count arriving after the window. Never: left, never counted. Other: a product of a month that is not the
  // opening month. Y1 / Y2: the 2027 calendar.
  for (const k of ["Done", "Feb3", "Big", "Stuck", "Sun", "Late", "Never", "Other", "Y1", "Y2"]) await product(k);
  LEFT = LEFT_KEYS.map((k) => P[k]);
  const jan = await workingDaysOfMonth(pool, OPEN);
  lastDay = jan.at(-1);
  await pool.query(
    "INSERT INTO stock_counts (month, product_id, planned_date) SELECT $1, x, $2 FROM unnest($3::int[]) x",
    [OPEN, lastDay, LEFT.concat(P.Done)]
  );
  await pool.query("INSERT INTO stock_counts (month, product_id, planned_date) VALUES ($1, $2, $3)", [OTHER, P.Other, (await workingDaysOfMonth(pool, OTHER)).at(-1)]);
  await pool.query("UPDATE app_settings SET opening_count_month = $1, excel_stopped_at = $2, excel_last_order_day = $3, excel_stopped_set_at = NULL, stock_recount_pcs = 10, stock_recount_amd = 50000 WHERE id = 1", [OPEN, STOP, STOP_DAY]);
  forgetExcelStopped();
});

test.after(async () => {
  const ids = Object.values(P);
  await pool.query("DELETE FROM stock_baseline_log WHERE product_id = ANY($1::int[])", [ids]);
  // the days and months this file closed / planned (2025, 2027-01/02 of the test calendar: the evening job closes whole days)
  await pool.query("DELETE FROM stock_count_days WHERE day = ANY($1::date[]) OR day BETWEEN '2025-01-01' AND '2025-04-30' OR day BETWEEN '2027-01-01' AND '2027-02-28'", [[...days]]);
  await pool.query("DELETE FROM stock_counts WHERE product_id = ANY($1::int[]) OR month = ANY($2::date[])", [ids, [NEXT, AFTER_OTHER, "2027-02-01"]]);
  await pool.query(
    "UPDATE app_settings SET opening_count_month = $1, stock_recount_pcs = $2, stock_recount_amd = $3, excel_stopped_at = $4, excel_last_order_day = $5, excel_stopped_set_at = $6 WHERE id = 1",
    [saved.opening_count_month, saved.stock_recount_pcs, saved.stock_recount_amd, saved.excel_stopped_at, saved.excel_last_order_day, saved.excel_stopped_set_at]
  );
  forgetExcelStopped();
  await cleanupAll();
  await stopTestServer();
});

const febRows = async (keys) =>
  (await pool.query("SELECT p.k FROM stock_counts s JOIN unnest($2::int[], $3::text[]) AS p(id, k) ON p.id = s.product_id WHERE s.month = $1 ORDER BY 1", [NEXT, keys.map((k) => P[k]), keys])).rows.map((r) => r.k);
const closed = async (day) => (await pool.query("SELECT 1 FROM stock_count_days WHERE day = $1", [day])).rowCount === 1;
const yerevan = (day, hh, mm = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+04:00`);

test("January's last working day: one counted, six left; nothing carries yet inside January", async () => {
  assert.equal((await count("Done", 100, lastDay)).item.recount_needed, false);
  const r = await close(lastDay);
  assert.equal(r.day.left_over, 6);
});

test("live mode: nothing carries over, the next month plans every product as before", async () => {
  await setLive(true);
  try {
    assert.equal(await listed(N(3), "Never"), undefined, "not on the list");
    assert.equal((await count("Never", 5, N(3))).status, 404, "cannot be counted on the opening row");
    await ensurePlan(pool, N(1), { force: true });
    assert.deepEqual(await febRows(["Done", ...LEFT_KEYS]), ["Big", "Done", "Feb3", "Late", "Never", "Stuck", "Sun"], "all planned in February");
    // the opening Month tab lists only what was counted (no "not counted" rows while the Excel is live)
    assert.ok((await openingList(pool, OPEN, N(10))).items.every((i) => i.counted));
  } finally {
    await pool.query("DELETE FROM stock_counts WHERE month = $1", [NEXT]); // the February plan is made again below, with the Excel stopped
    await setLive(false);
  }
});

test("Excel stopped: the left products are on 1-8 February (Sunday included) as 'Left from January', not in February's plan", async () => {
  assert.equal((await workingDaysOfMonth(pool, NEXT))[6], N(8), "the 7th working day of February 2025");
  await ensurePlan(pool, N(1), { force: true });
  assert.deepEqual(await febRows(["Done", ...LEFT_KEYS]), ["Done"], "counted in January: planned in February as usual (report-only); the left ones are not");
  for (const d of [1, 2, 3, 7, 8]) {
    const it = await listed(N(d), "Never");
    assert.ok(it, `on ${N(d)}`);
    assert.deepEqual([it.left_from, it.counted, it.carried], [OPEN, false, true]);
  }
  for (const d of [9, 10]) assert.equal(await listed(N(d), "Never"), undefined, `not on ${N(d)}`);
  assert.equal((await listed(N(7), "Done"))?.left_from, undefined, "a product counted in January is not left over (only February's own plan)");
  const n = await dayNumbers(pool, N(3));
  assert.ok(n.due >= 6 && n.left_over >= 6, JSON.stringify(n));
});

test("a count on Sunday 2 February (no plan of its own): the evening job closes that day after 20:00, then it can be applied", async () => {
  assert.equal((await count("Sun", 99, N(2))).item.recount_needed, false);
  await closeOpenDays(yerevan(N(2), 19, 30));
  assert.equal(await closed(N(2)), false, "before 20:00 the day stays open");
  await closeOpenDays(yerevan(N(2), 20, 30));
  assert.equal(await closed(N(2)), true, "a day with a count is closed like a planned one");
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.Sun] }, admin)).applied.map((a) => a.counted_qty), [99]);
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
  assert.equal((await count("Stuck", 70, N(3))).item.recount_needed, true);
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.Feb3] }, admin)).applied, [], "its day is not closed yet");
  await close(N(3));
  // counted once: not on a later day's list, and a second count is refused
  assert.equal(await listed(N(4), "Feb3"), undefined);
  assert.equal((await count("Feb3", 50, N(4))).status, 404);
  // not planned in February after its count either (the opening count stands for it)
  await ensurePlan(pool, N(4), { force: true });
  assert.deepEqual(await febRows(LEFT_KEYS), []);
  const list = await openingList(pool, OPEN, N(4));
  const of = (k) => list.items.find((i) => i.product_id === P[k]);
  assert.deepEqual([of("Feb3").counted_next_month, of("Feb3").eligible], [true, true]);
  assert.deepEqual([of("Big").recount_needed, of("Big").eligible], [true, false]);
  assert.equal(of("Done").counted_next_month, false);
  assert.deepEqual([of("Never").counted, of("Never").count_by], [false, N(8)], "still to count in the window: by its 7th working day");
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

test("after the window: not counted for good, never applied; the uncounted and the still-to-recount are planned in February (report-only), once", async () => {
  assert.equal((await count("Never", 90, N(10))).status, 404, "outside the window");
  assert.equal((await row(OPEN, "Never")).counted_at, null);
  const list = await openingList(pool, OPEN, N(10));
  const never = list.items.find((i) => i.product_id === P.Never);
  assert.deepEqual([never.counted, never.count_by, never.eligible], [false, null, false]);
  assert.deepEqual([list.totals.counted, list.totals.counted_next_month, list.totals.not_counted], [5, 4, 2], "Done, Sun, Feb3, Big, Stuck counted; Late, Never not");
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.Never, P.Stuck] }, admin)).applied, []);
  await ensurePlan(pool, N(10), { force: true });
  const feb = await row(NEXT, "Never");
  assert.ok(feb && feb.planned_date.toISOString().slice(0, 10) >= N(10), "planned in a remaining day of February");
  assert.deepEqual(await febRows(["Done", ...LEFT_KEYS]), ["Done", "Late", "Never", "Stuck"], "Stuck still needs its recount: counted in February; Feb3, Big, Sun not twice");
});

test("a count of a window day arriving after the window (no signal): saved on January's row, February's row goes, no double count", async () => {
  assert.ok(await row(NEXT, "Late"), "February planned it after the window");
  const r = await count("Late", 95, N(8));
  assert.equal(r.item.recount_needed, false, JSON.stringify(r));
  assert.deepEqual([(await row(OPEN, "Late")).counted_qty, (await row(OPEN, "Late")).day], [95, N(8)]);
  assert.equal(await row(NEXT, "Late"), undefined, "February's uncounted row removed in the same transaction");
  await ensurePlan(pool, N(11), { force: true });
  assert.deepEqual(await febRows(["Done", ...LEFT_KEYS]), ["Done", "Never", "Stuck"], "not planned again");
  const l = await openingList(pool, OPEN, N(11));
  assert.deepEqual([l.totals.counted, l.totals.counted_next_month, l.totals.not_counted], [6, 5, 1]);
});

test("a month that is not the opening month: nothing carries over, no 'not counted' rows", async () => {
  const d3 = "2025-04-03";
  assert.equal(await listed(d3, "Other"), undefined);
  assert.equal((await count("Other", 5, d3)).status, 404);
  await ensurePlan(pool, "2025-04-01", { force: true });
  assert.ok(await row(AFTER_OTHER, "Other"), "planned in April as usual");
  assert.equal((await row(OTHER, "Other")).counted_at, null);
  assert.deepEqual((await openingList(pool, OTHER, "2025-04-10")).items, [], "March: only counted rows, none");
});

test("the real 2027 calendar: Sat 30 Jan the last working day; Sun 7 Feb in the window and closed by the evening job; Mon 8 Feb the last day", async () => {
  const JAN = "2027-01-01";
  const last = (await workingDaysOfMonth(pool, JAN)).at(-1);
  assert.equal(last, "2027-01-30");
  assert.equal((await workingDaysOfMonth(pool, "2027-02-01"))[6], "2027-02-08", "Feb 2027: Mon 1 - Sat 6, Mon 8");
  await pool.query("INSERT INTO stock_counts (month, product_id, planned_date) VALUES ($1, $2, $4), ($1, $3, $4)", [JAN, P.Y1, P.Y2, last]);
  await pool.query("UPDATE app_settings SET opening_count_month = $1 WHERE id = 1", [JAN]);
  try {
    assert.equal((await listed("2027-02-07", "Y1"))?.left_from, JAN, "Sunday 7 February");
    assert.equal((await count("Y1", 100, "2027-02-07")).item.recount_needed, false);
    assert.ok(await listed("2027-02-08", "Y2"), "Monday 8 February: the 7th working day");
    assert.equal((await listed("2027-02-09", "Y2"))?.left_from, undefined, "Tuesday 9 February: outside");
    await closeOpenDays(yerevan("2027-02-07", 19, 0));
    assert.equal(await closed("2027-02-07"), false);
    await closeOpenDays(yerevan("2027-02-07", 21, 0));
    assert.equal(await closed("2027-02-07"), true, "the Sunday with a count is closed");
    const l = await openingList(pool, JAN, "2027-02-07");
    const of = (k) => l.items.find((i) => i.product_id === P[k]);
    assert.deepEqual([of("Y1").counted_next_month, of("Y1").eligible], [true, true]);
    assert.deepEqual([of("Y2").counted, of("Y2").count_by], [false, "2027-02-08"]);
  } finally {
    await pool.query("UPDATE app_settings SET opening_count_month = $1 WHERE id = 1", [OPEN]);
  }
});
