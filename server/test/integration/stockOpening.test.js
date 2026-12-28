// Plan step X4 (owner decisions 2026-12-26): the opening month's stock count sets the stock (orders/stockBaseline.js), a big difference
// must be counted again first (orders/stockCount.js), a hand edit of the stock is logged, and while the Excel is stopped the demand screens
// take the app's own deliveries (products/appDemandLines.js). The clock is faked by dating the data in the past: the Excel stopped
// about two months before the opening month, which is the month before this one. Made-up data only.
// Runs alone (isolated-tests.txt): it stops / restarts the Excel and sets the opening month, company-wide settings.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { APP_STOCK_SQL } from "../../src/orders/appStock.js";
import { saveCount, closeDay, clearCount, dayList, deviceTime } from "../../src/orders/stockCount.js";
import { applyCount, openingList, saveOpeningSettings } from "../../src/orders/stockBaseline.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { loadDemandInputs } from "../../src/products/demandInputs.js";
import { forgetAppDemand } from "../../src/products/appDemandLines.js";
import { loadSalesByMonth } from "../../src/products/salesByMonth.js";
import { buildPurchaseSuggestions } from "../../src/products/purchaseSuggestionsData.js";
import { productMarket } from "../../src/reports/market/productMarket.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now().toString(36);
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const TODAY = yerevanToday();
const OPEN = (() => {
  const d = new Date(`${TODAY.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
})(); // the opening month: last month
const D1 = shift(OPEN, 2);
const D2 = shift(OPEN, 6);
const D3 = shift(OPEN, 9);
const NEXT = (() => {
  const d = new Date(`${OPEN}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
})(); // the month after the opening month
const N3 = shift(NEXT, 2); // its 3rd day: inside the recount window (the first 7 working days)
const N9 = shift(NEXT, 14); // its 15th day: outside, whatever the month's Sundays and holidays
const at = (day, hh, mm = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+04:00`).toISOString(); // Yerevan
const STOP = new Date(Date.parse(`${OPEN}T00:00:00Z`) - 40 * 86400000).toISOString();
const STOP_MONTH_BEFORE = (() => {
  const d = new Date(STOP);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
})(); // the month before the stop's month

const users = {};
const cookies = {};
const P = {}; // products
let cust;
let seq = 0;

async function product(key, { stock = 100, landing = 1000, erp = null } = {}) {
  const p = await createProduct({ name: `X4 ${key} ${stamp}` });
  await pool.query("UPDATE products SET stock_qty = $2, landing_cost_amd = $3, erp_product_id = $4, stock_changed_at = $5::timestamptz - interval '30 days', synced_at = $5 WHERE id = $1", [p.id, stock, landing, erp, STOP]);
  P[key] = p.id;
  return p.id;
}
// an order of `qty` pieces of product `pid`; history: [[status, isoTime], ...]; the order's last change = the last of them
async function order(pid, qty, history, status = history.at(-1)[0]) {
  const last = history.at(-1)[1];
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, updated_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $6::timestamptz - interval '1 day') RETURNING id`,
    [cust.id, users.sales_manager.id, status, qty * 1000, `X4-${stamp}-${(seq += 1)}`, last]
  );
  trackOrder(o.id);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_name, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, 'x', 1000, $3, $4)", [o.id, pid, qty, qty * 1000]);
  let prev = "confirmed";
  for (const [st, when] of history) {
    await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, $2, $3, $4)", [o.id, prev, st, when]);
    prev = st;
  }
  return o.id;
}
const appStock = async (pid) => Number((await pool.query(`SELECT ${APP_STOCK_SQL} AS s FROM products p WHERE p.id = $1`, [pid])).rows[0].s);
const row = async (pid) => (await pool.query("SELECT * FROM stock_counts WHERE month = $1 AND product_id = $2", [OPEN, pid])).rows[0];
const count = (pid, qty, day, countedAt = null) => saveCount(pool, users.warehouse_manager, { productId: pid, qty, countedAt }, day);
const setStopped = async (stopped) => {
  const r = await apiRequest("/api/excel-stopped", { method: "PUT", cookie: cookies.admin, body: { stopped } });
  forgetExcelStopped();
  return r;
};
let saved;

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT opening_count_month, stock_recount_pcs, stock_recount_amd, excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  for (const role of ["admin", "ceo", "accountant", "sales_manager", "warehouse_manager", "operations_director"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
  cust = await createCustomer({ created_by: users.sales_manager.id, erp_customer_id: `X4C${stamp}` });
  await pool.query(`INSERT INTO erp_sync_runs (at, workbook_modified_at, workbook_name) VALUES ($1, $1::timestamptz - interval '1 day', 'made-up.xlsx')`, [STOP]);
  for (const k of ["A", "B", "C", "D", "F", "G", "H", "R", "S"]) await product(k);
  await pool.query("UPDATE products SET landing_cost_amd = 10000 WHERE id = $1", [P.C]); // 6 pieces = 60,000 AMD
  await product("E", { erp: `X4E${stamp}` });
  await pool.query(
    "INSERT INTO stock_counts (month, product_id, planned_date) SELECT $1, x, $2 FROM unnest($3::int[]) x",
    [OPEN, D1, Object.values(P)]
  );
  const r = await setStopped(true);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const s = await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.ceo, body: { month: OPEN.slice(0, 7), recount_pcs: 10, recount_amd: 50000 } });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(s.data.month, OPEN);
});

test.after(async () => {
  await pool.query("DELETE FROM stock_baseline_log WHERE product_id = ANY($1::int[])", [Object.values(P)]);
  await pool.query("DELETE FROM stock_count_days WHERE day = ANY($1::date[])", [[D1, D2, D3, N3]]);
  await pool.query("DELETE FROM stock_counts WHERE product_id = ANY($1::int[])", [Object.values(P)]);
  await pool.query(
    "UPDATE app_settings SET opening_count_month = $1, stock_recount_pcs = $2, stock_recount_amd = $3, excel_stopped_at = $4, excel_last_order_day = $5, excel_stopped_set_at = $6 WHERE id = 1",
    [saved.opening_count_month, saved.stock_recount_pcs, saved.stock_recount_amd, saved.excel_stopped_at, saved.excel_last_order_day, saved.excel_stopped_set_at]
  );
  forgetExcelStopped();
  await cleanupAll();
  await stopTestServer();
});

test("settings: only admin / CEO change them, bad values refused", async () => {
  assert.equal((await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.accountant, body: { recount_pcs: 1 } })).status, 403);
  assert.equal((await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.admin, body: { month: "2027-13" } })).status, 400);
  assert.equal((await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.admin, body: { recount_amd: -1 } })).status, 400);
  // the opening month cannot start before the month the Excel stopped (review of X4)
  const before = await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.admin, body: { month: STOP_MONTH_BEFORE } });
  assert.equal(before.status, 400);
  assert.equal(before.data.code, "opening_before_stop");
  // an apply committing while the month is being changed: the change waits for it and is then refused (one lock, Codex review of X4)
  const other = await pool.connect();
  try {
    await other.query("BEGIN");
    await other.query("SELECT id FROM app_settings WHERE id = 1 FOR UPDATE"); // what applyCount takes first
    await other.query("UPDATE stock_counts SET applied_at = now() WHERE month = $1 AND product_id = $2", [OPEN, P.G]);
    const change = saveOpeningSettings(pool, { month: TODAY.slice(0, 7) });
    await new Promise((r) => setTimeout(r, 300));
    await other.query("COMMIT");
    const r = await change;
    assert.equal(r.status, 409, JSON.stringify(r));
    assert.equal(r.code, "opening_locked");
  } finally {
    other.release();
    await pool.query("UPDATE stock_counts SET applied_at = NULL WHERE month = $1 AND product_id = $2", [OPEN, P.G]);
  }
  const g = await apiRequest("/api/stock-count/opening-settings", { cookie: cookies.accountant });
  assert.equal(g.status, 200);
  assert.deepEqual([g.data.month, g.data.recount_pcs, g.data.recount_amd, g.data.excel_stopped], [OPEN, 10, 50000, true]);
});

test("the count moment: the phone's time, clamped to that day and never later than now", async () => {
  const early = await count(P.G, 100, D1, at(shift(D1, -3), 10));
  assert.equal(early.item.counted_at.toISOString(), at(D1, 0), "a time before the day: the day's start");
  const late = await count(P.G, 100, D1, at(shift(D1, 2), 10));
  assert.equal(late.item.counted_at.toISOString(), new Date(Date.parse(at(shift(D1, 1), 0)) - 1).toISOString(), "a time after the day: the day's end");
  const right = await count(P.G, 100, D1, at(D1, 9, 30));
  assert.equal(right.item.counted_at.toISOString(), at(D1, 9, 30));
  const none = await count(P.G, 100, D1, "not a time");
  assert.equal(none.item.counted_at.toISOString(), new Date(Date.parse(at(shift(D1, 1), 0)) - 1).toISOString(), "no time, a past day: the day's end");
  // through the route (today): a future phone time is never later than now
  const today = await apiRequest(`/api/stock-count/items/${P.G}`, { method: "PUT", cookie: cookies.admin, body: { qty: 1, counted_at: "2099-01-01T00:00:00Z" } });
  assert.equal(today.status, 404, "G is not in this month's count");
  // a same-day correction of a typo is checked against the limits again (review of X4): 1000 vs 100, then 100 -> no recount
  assert.equal((await count(P.G, 1000, D1, at(D1, 9, 30))).item.recount_needed, true);
  assert.equal((await count(P.G, 100, D1, at(D1, 9, 35))).item.recount_needed, false, "the typo corrected the same day");
  assert.equal((await clearCount(pool, P.G, D1)).ok, true, "G stays uncounted");
});

test("a phone time without a zone is Yerevan time; with a zone it is kept", () => {
  assert.equal(deviceTime("2026-12-20T10:00:00"), "2026-12-20T10:00:00+04:00");
  assert.equal(new Date(deviceTime("2026-12-20 10:00")).toISOString(), "2026-12-20T06:00:00.000Z");
  assert.equal(deviceTime("2026-12-20T10:00:00Z"), "2026-12-20T10:00:00Z");
  assert.equal(deviceTime("2026-12-20T10:00:00+02:00"), "2026-12-20T10:00:00+02:00");
  assert.equal(deviceTime(""), null);
  assert.equal(deviceTime(42), null);
});

test("recount: above 10 pieces or above 50,000 AMD the product must be counted again on a later day", async () => {
  // A: packed before the count, delivered after it -> inside the counted number (not subtracted twice)
  await order(P.A, 3, [["packed_stock_out", at(D1, 8)], ["delivered", at(D1, 12)]]);
  assert.equal(await appStock(P.A), 97, "100 - 3 delivered after the stop");
  const a = await count(P.A, 97, D1, at(D1, 10));
  assert.equal(a.item.expected_qty, 97);
  assert.equal(a.item.recount_needed, false);
  const b = await count(P.B, 80, D1, at(D1, 10)); // 20 pieces off
  assert.equal(b.item.recount_needed, true);
  const b2 = await count(P.B, 79, D1, at(D1, 11)); // the same day again: a correction, no recount
  assert.equal(b2.item.recount_needed, true, "a same-day overwrite is not a recount");
  const c = await count(P.C, 94, D1, at(D1, 10)); // 6 pieces x 10,000 = 60,000 AMD
  assert.equal(c.item.recount_needed, true, "the money limit");
  const d = await count(P.D, 95, D1, at(D1, 10)); // 5 pieces x 1,000
  assert.equal(d.item.recount_needed, false);
  // H: 4 pieces left at 14:00 / 15:00, AFTER the 10:00 count that is sent later: the expected number is the stock AS OF 10:00
  await order(P.H, 4, [["packed_stock_out", at(D1, 14)], ["delivered", at(D1, 15)]]);
  assert.equal(await appStock(P.H), 96);
  for (const k of ["F", "H", "E"]) await count(P[k], 100, D1, at(D1, 10));
  assert.equal((await row(P.H)).expected_qty, 100, "as of the count, not 96 of the moment it reached the server");
  for (const k of ["R", "S"]) assert.equal((await count(P[k], 80, D1, at(D1, 10))).item.recount_needed, true);
  assert.equal((await clearCount(pool, P.H, D1)).ok, true, "a first count can be taken back");
  await count(P.H, 100, D1, at(D1, 10));
  await closeDay(pool, D1, users.warehouse_manager.id);
  // the recount is listed again only on today's (or a later) list: an earlier day is only looked at
  const list = await dayList(pool, D2, { showExpected: false });
  assert.ok(!list.items.some((i) => i.product_id === P.B));
});

test("only admin / CEO / accountant see and apply; only the opening month, only while the Excel is stopped", async () => {
  for (const role of ["warehouse_manager", "operations_director"]) {
    assert.equal((await apiRequest("/api/stock-count/opening", { cookie: cookies[role] })).status, 403, role);
    assert.equal((await apiRequest("/api/stock-count/apply", { method: "POST", cookie: cookies[role], body: { month: OPEN.slice(0, 7) } })).status, 403, role);
  }
  assert.equal((await apiRequest("/api/stock-count/apply", { method: "POST", cookie: cookies.sales_manager, body: { month: OPEN.slice(0, 7) } })).status, 403);
  const other = await apiRequest("/api/stock-count/apply", { method: "POST", cookie: cookies.accountant, body: { month: TODAY.slice(0, 7) } });
  assert.equal(other.status, 409);
  assert.equal(other.data.code, "not_opening_month");
  assert.equal((await setStopped(false)).status, 200, "nothing applied yet: Excel can be live again");
  const live = await apiRequest("/api/stock-count/apply", { method: "POST", cookie: cookies.accountant, body: { month: OPEN.slice(0, 7) } });
  assert.equal(live.status, 409);
  assert.equal(live.data.code, "excel_live");
  const liveCount = await count(P.G, 500, D2, at(D2, 9));
  assert.equal(liveCount.item.recount_needed, false, "Excel live: no recount asked");
  assert.equal((await clearCount(pool, P.G, D2)).ok, true);
  const liveList = await apiRequest(`/api/stock-count/opening?month=${OPEN.slice(0, 7)}`, { cookie: cookies.ceo });
  assert.equal(liveList.data.can_apply, false);
  assert.ok(liveList.data.items.every((i) => !i.eligible));
  assert.equal((await setStopped(true)).status, 200);
  const list = (await apiRequest(`/api/stock-count/opening?month=${OPEN.slice(0, 7)}`, { cookie: cookies.accountant })).data;
  assert.equal(list.can_apply, true);
  const of = (pid) => list.items.find((i) => i.product_id === pid);
  assert.deepEqual([of(P.B).recount_needed, of(P.B).eligible, of(P.B).diff_qty], [true, false, -21]);
  assert.deepEqual([of(P.C).diff_qty, of(P.C).diff_amd, of(P.C).eligible], [-6, -60000, false]);
  assert.deepEqual([of(P.D).diff_qty, of(P.D).diff_amd, of(P.D).eligible], [-5, -5000, true]);
  assert.equal(of(P.A).eligible, true);
});

test("partial apply: only the chosen product; a movement between counting and applying still counts", async () => {
  // A: delivered after the count, before the apply
  await order(P.A, 5, [["packed_stock_out", at(D1, 14)], ["delivered", at(D1, 15)]]);
  assert.equal(await appStock(P.A), 92, "before the apply: 100 - 3 - 5");
  const r = await apiRequest("/api/stock-count/apply", { method: "POST", cookie: cookies.accountant, body: { month: OPEN.slice(0, 7), product_ids: [P.A, P.B] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.applied.map((x) => x.product_id), [P.A], "B waits for its recount");
  assert.equal(r.data.skipped, 1);
  const p = (await pool.query("SELECT stock_qty, stock_changed_at FROM products WHERE id = $1", [P.A])).rows[0];
  assert.equal(p.stock_qty, 97);
  assert.equal(p.stock_changed_at.toISOString(), at(D1, 10), "the baseline is the counted moment");
  assert.equal(await appStock(P.A), 92, "97 counted - 5 delivered after the count (the 3 packed before it are inside the count)");
  const log = (await pool.query("SELECT * FROM stock_baseline_log WHERE product_id = $1", [P.A])).rows;
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].source, log[0].qty_before, log[0].counted_qty, log[0].applied_by, Number(log[0].value_diff_amd)], ["count", 100, 97, users.accountant.id, 0]);
  assert.equal((await row(P.A)).stock_before, 100);
  assert.ok((await row(P.A)).applied_at);
  assert.equal((await row(P.D)).applied_at, null, "D was not chosen");
  // applied twice: nothing more
  const again = await applyCount(pool, { month: OPEN, productIds: [P.A] }, users.admin);
  assert.deepEqual(again.applied, []);
  // the counter cannot change an applied count
  assert.equal((await count(P.A, 50, D2)).status, 409);
});

test("the recount clears the flag (the first count kept); applied once its day is closed", async () => {
  const b = await count(P.B, 81, D2, at(D2, 10));
  assert.equal(b.item.recount_needed, false);
  const r = await row(P.B);
  assert.deepEqual([r.first_counted_qty, r.counted_qty, r.first_counted_at.toISOString()], [79, 81, at(D1, 11)]);
  // a recount taken back the same day brings the first count back, "recount needed" again; then counted again
  assert.equal((await clearCount(pool, P.B, D2)).ok, true);
  const back = await row(P.B);
  assert.deepEqual([back.counted_qty, back.first_counted_qty, Boolean(back.recount_required_at)], [79, null, true]);
  assert.equal((await count(P.B, 81, D2, at(D2, 10))).item.recount_needed, false);
  const before = await applyCount(pool, { month: OPEN, productIds: [P.B] }, users.ceo);
  assert.deepEqual(before.applied, [], "its day is not closed yet");
  await closeDay(pool, D2, users.warehouse_manager.id);
  const after = await applyCount(pool, { month: OPEN, productIds: [P.B] }, users.ceo);
  assert.deepEqual(after.applied.map((x) => [x.product_id, x.counted_qty]), [[P.B, 81]]);
  // C: its recount on a later day, then the rest in one go
  await count(P.C, 94, D3, at(D3, 10));
  await closeDay(pool, D3, users.warehouse_manager.id);
  const all = await apiRequest("/api/stock-count/apply", { method: "POST", cookie: cookies.admin, body: { month: OPEN.slice(0, 7) } });
  assert.equal(all.status, 200, JSON.stringify(all.data));
  assert.deepEqual(all.data.applied.map((x) => x.product_id).sort((x, y) => x - y), [P.C, P.D, P.E, P.F, P.H].sort((x, y) => x - y));
  assert.equal(all.data.list.totals.eligible, 0);
  assert.equal(all.data.list.totals.applied, 7);
  const c = all.data.applied.find((x) => x.product_id === P.C);
  assert.equal(c.value_diff_amd, -60000);
  assert.equal(all.data.applied.find((x) => x.product_id === P.H).value_diff_amd, 0, "the list's difference (0) is what the apply changed");
  assert.equal(await appStock(P.H), 96, "100 counted at 10:00 - 4 left after it");
  // the applied product on the counter's screen: "Opening stock (counted)" (appStockParts.opening)
  const { appStockParts } = await import("../../src/orders/appStock.js");
  assert.equal((await appStockParts(pool, [P.C])).get(P.C).opening, true);
});

test("a purchase received after the apply finds the counted stock (cost ledger stock-before)", async () => {
  const supplier = `X4 supplier ${stamp}`;
  const r = await apiRequest("/api/purchases", {
    method: "POST", cookie: cookies.accountant,
    body: { supplier_name: supplier, invoice_date: TODAY, invoice_no: `X4-${stamp}-P`, usd_rate: 400, status: "arrived", lines: [{ product_id: P.F, qty: 10, cost_usd: 3 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const { rows: [l] } = await pool.query("SELECT stock_before::float8 AS before FROM product_cost_layers WHERE product_id = $1 ORDER BY id DESC LIMIT 1", [P.F]);
  assert.equal(l.before, 100, "the counted 100 (nothing moved since)");
  assert.equal(await appStock(P.F), 110);
  await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [r.data.id]);
  await pool.query("DELETE FROM suppliers WHERE name = $1", [supplier]);
});

test("a hand edit of the stock is logged; Excel live again is refused after an apply", async () => {
  const r = await apiRequest(`/api/products/${P.G}`, { method: "PATCH", cookie: cookies.admin, body: { stock_qty: 42 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const log = (await pool.query("SELECT source, qty_before, counted_qty, applied_by FROM stock_baseline_log WHERE product_id = $1", [P.G])).rows;
  assert.deepEqual(log, [{ source: "manual", qty_before: 100, counted_qty: 42, applied_by: users.admin.id }]);
  await apiRequest(`/api/products/${P.G}`, { method: "PATCH", cookie: cookies.admin, body: { stock_qty: 42 } });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM stock_baseline_log WHERE product_id = $1", [P.G])).rows[0].n, 1, "the same number: no new row");
  const undo = await setStopped(false);
  assert.equal(undo.status, 409);
  assert.equal(undo.data.code, "opening_applied");
  assert.ok((await pool.query("SELECT excel_stopped_at FROM app_settings WHERE id = 1")).rows[0].excel_stopped_at, "still stopped");
});

test("demand: a product delivered in the app after the stop counts in every demand screen; live Excel unchanged", async () => {
  const day = shift(TODAY, -3);
  await order(P.E, 7, [["packed_stock_out", at(day, 9)], ["delivered", at(day, 11)]]);
  forgetAppDemand();
  const erp = `X4E${stamp}`;
  const weeks = await loadDemandInputs(pool, TODAY);
  assert.equal((weeks.weekly.get(erp) ?? []).reduce((n, q) => n + Number(q), 0), 7, "the demand model's weeks");
  const next = (() => {
    const d = new Date(`${TODAY.slice(0, 7)}-15T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    return d.toISOString().slice(0, 10);
  })();
  const months = await loadSalesByMonth(pool, next);
  assert.equal(months.byProduct.get(erp)?.months.at(-1), 7, "the closed month of the delivery");
  assert.equal(months.byProduct.get(erp)?.sold12m, 7);
  const inv = await apiRequest("/api/warehouse/inventory?q=" + encodeURIComponent(`X4 E ${stamp}`), { cookie: cookies.admin });
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const invRow = inv.data.find((x) => x.id === P.E);
  assert.ok(invRow && invRow.daily_demand > 0, `inventory demand: ${JSON.stringify(invRow)}`);
  const sug = await buildPurchaseSuggestions(pool, TODAY, { all: true });
  const line = sug.suppliers.flatMap((s) => s.lines).find((l) => l.product_id === P.E);
  assert.ok(!line || line.sold_12m === 7, "purchase suggestions' 12 months");
  const market = await productMarket(P.E, { now: new Date(`${next}T12:00:00Z`) });
  assert.ok(market.sales.monthly_qty > 0, "the product card's sales a month");

  // live Excel: the Excel's lines only (re-stopped right after); the apply above refuses "live" through the route, so the setting is
  // switched directly here and put back
  const keep = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL WHERE id = 1");
  forgetExcelStopped();
  try {
    assert.equal((await loadDemandInputs(pool, TODAY)).weekly.get(erp), undefined);
    assert.equal((await loadSalesByMonth(pool, next)).byProduct.get(erp), undefined);
    assert.equal((await productMarket(P.E, { now: new Date(`${next}T12:00:00Z`) })).sales.monthly_qty, 0);
    const liveInv = (await apiRequest("/api/warehouse/inventory?q=" + encodeURIComponent(`X4 E ${stamp}`), { cookie: cookies.admin })).data.find((x) => x.id === P.E);
    assert.ok(!(liveInv.daily_demand > 0), "live: no app demand");
  } finally {
    await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [keep.excel_stopped_at, keep.excel_last_order_day, keep.excel_stopped_set_at]);
    forgetExcelStopped();
  }
});

test("the last-day recount: in the next month's first 7 working days it is saved on the opening month's row and can be applied; day 15 cannot", async () => {
  // R also has a row in the new month: the recount still goes to the opening month's row
  await pool.query("INSERT INTO stock_counts (month, product_id, planned_date) VALUES ($1, $2, $3)", [NEXT, P.R, N3]);
  assert.equal((await count(P.R, 70, N3, at(N3, 9))).item.recount_needed, false);
  assert.equal((await clearCount(pool, P.R, N3)).ok, true, "the window recount can be taken back the same day");
  assert.deepEqual([(await row(P.R)).counted_qty, Boolean((await row(P.R)).recount_required_at)], [80, true]);
  const r = await count(P.R, 79, N3, at(N3, 10));
  assert.equal(r.item.recount_needed, false, JSON.stringify(r));
  const opening = await row(P.R);
  assert.deepEqual([opening.counted_qty, opening.first_counted_qty, opening.recount_required_at], [79, 80, null]);
  const dayOf = (await pool.query("SELECT to_char(counted_day, 'YYYY-MM-DD') AS d FROM stock_counts WHERE id = $1", [opening.id])).rows[0].d;
  assert.equal(dayOf, N3, "saved on the opening month's row, on the day of the recount");
  const newMonth = (await pool.query("SELECT counted_at FROM stock_counts WHERE month = $1 AND product_id = $2", [NEXT, P.R])).rows[0];
  assert.equal(newMonth.counted_at, null, "the new month's row is untouched");
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.R] }, users.accountant)).applied, [], "its day is not closed yet");
  await closeDay(pool, N3, users.warehouse_manager.id);
  // the day's saved numbers are those of the list it showed: the recount stands in for R's row of the new month (Codex review of X4)
  const saved = (await pool.query("SELECT counted, differences, left_over FROM stock_count_days WHERE day = $1", [N3])).rows[0];
  const list = await dayList(pool, N3, { showExpected: true });
  assert.deepEqual(list.items.filter((i) => i.product_id === P.R).map((i) => [i.counted, i.counted_qty]), [[true, 79]], "R once, as the recount");
  assert.deepEqual(saved, {
    counted: list.items.filter((i) => i.counted).length,
    differences: list.items.filter((i) => i.counted && i.difference).length,
    left_over: list.items.filter((i) => !i.counted).length,
  });
  assert.ok(saved.counted >= 1 && saved.differences >= 1, JSON.stringify(saved));
  const applied = await applyCount(pool, { month: OPEN, productIds: [P.R] }, users.accountant);
  assert.deepEqual(applied.applied.map((x) => [x.product_id, x.counted_qty]), [[P.R, 79]]);
  // S on the 15th: outside the window, it stays "recount needed" and is never applied
  const s9 = await count(P.S, 79, N9, at(N9, 10));
  assert.equal(s9.status, 404);
  assert.ok((await row(P.S)).recount_required_at, "still recount needed");
  assert.deepEqual((await applyCount(pool, { month: OPEN, productIds: [P.S] }, users.accountant)).applied, []);
});

test("openingList totals", async () => {
  const l = await openingList(pool, OPEN);
  assert.equal(l.totals.counted, 9);
  assert.equal(l.totals.applied, 8);
  assert.equal(l.totals.recount, 1, "S");
});

test("Settings opening-count: admin / CEO save, the accountant reads only, others 403", async () => {
  for (const role of ["admin", "ceo"]) {
    const r = await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies[role], body: { month: OPEN.slice(0, 7), recount_pcs: role === "admin" ? 12 : 10, recount_amd: 50000 } });
    assert.equal(r.status, 200, role);
  }
  assert.equal((await apiRequest("/api/stock-count/opening-settings", { cookie: cookies.ceo })).data.recount_pcs, 10);
  const acc = await apiRequest("/api/stock-count/opening-settings", { cookie: cookies.accountant });
  assert.equal(acc.status, 200);
  assert.equal(acc.data.month, OPEN);
  assert.equal((await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.accountant, body: { recount_pcs: 1 } })).status, 403);
  for (const role of ["warehouse_manager", "operations_director", "sales_manager"]) {
    assert.equal((await apiRequest("/api/stock-count/opening-settings", { cookie: cookies[role] })).status, 403, `${role} reads`);
    assert.equal((await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies[role], body: { recount_pcs: 1 } })).status, 403, `${role} saves`);
  }
  assert.equal((await openingList(pool, OPEN)).recount_pcs, 10, "nothing changed by the refused saves");
  // a count is applied: the month is fixed, the limits stay editable (review of X4)
  const locked = await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.admin, body: { month: TODAY.slice(0, 7) } });
  assert.equal(locked.status, 409);
  assert.equal(locked.data.code, "opening_locked");
  assert.equal((await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.admin, body: { month: OPEN.slice(0, 7), recount_pcs: 11 } })).status, 200);
  assert.equal((await apiRequest("/api/stock-count/opening-settings", { method: "PUT", cookie: cookies.admin, body: { recount_pcs: 10 } })).status, 200);
});

test("a count taken before the Excel stop is never applied (the stop in the opening month)", async () => {
  // the probe: Excel stock 100, 5 delivered on the 5th, counted 95 on the 9th, the Excel stopped on the 11th of the opening month
  const keep = (await pool.query("SELECT excel_stopped_at FROM app_settings WHERE id = 1")).rows[0].excel_stopped_at;
  const pid = await product("T");
  const d5 = shift(OPEN, 4);
  const d9 = shift(OPEN, 8);
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1 WHERE id = 1", [at(shift(OPEN, 10), 10)]);
  forgetExcelStopped();
  try {
    await order(pid, 5, [["delivered", at(d5, 12)]]);
    assert.equal(await appStock(pid), 95);
    await pool.query("INSERT INTO stock_counts (month, product_id, planned_date) VALUES ($1, $2, $3)", [OPEN, pid, d9]);
    await count(pid, 95, d9, at(d9, 12));
    await closeDay(pool, d9, users.warehouse_manager.id);
    const r = await applyCount(pool, { month: OPEN, productIds: [pid] }, users.admin);
    assert.deepEqual(r.applied, [], "counted before the stop: never applied");
    assert.equal((await pool.query("SELECT stock_qty FROM products WHERE id = $1", [pid])).rows[0].stock_qty, 100);
    assert.equal(await appStock(pid), 95, "the stock stays 95");
    assert.equal((await openingList(pool, OPEN)).items.find((i) => i.product_id === pid).eligible, false);
  } finally {
    await pool.query("UPDATE app_settings SET excel_stopped_at = $1 WHERE id = 1", [keep]);
    await pool.query("DELETE FROM stock_count_days WHERE day = $1", [d9]);
    forgetExcelStopped();
  }
});
