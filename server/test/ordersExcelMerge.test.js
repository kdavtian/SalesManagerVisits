// The Orders list's Excel rows (client/public/js/views/orders/excelRows.js): app orders (paged by time) and Excel-only orders (only a day,
// paged in windows / by offset) are merged newest day first, app orders before the Excel ones of the same day. Simulates the screen's
// load + "Load more" against fake servers and checks that what is shown is always the start of the full merged list (nothing out of order,
// nothing skipped, nothing twice) and that paging reaches the end.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage ??= { getItem: () => null, setItem() {} };
const m = await import("../../client/public/js/views/orders/excelRows.js");

function rng(seed) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}
const day = (n) => new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString().slice(0, 10);

function scenario(seed, { days, appPerDay, excelPerDay }) {
  const r = rng(seed);
  const app = [];
  const excel = [];
  for (let d = 0; d < days; d++) {
    const nApp = Math.floor(r() * appPerDay);
    for (let i = 0; i < nApp; i++) app.push({ id: app.length + 1, created_at: `${day(d)}T${String(Math.floor(r() * 19)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z` });
    const nExcel = Math.floor(r() * excelPerDay);
    for (let i = 0; i < nExcel; i++) excel.push({ kind: "excel", erp_order_id: `E${d}-${String(i).padStart(4, "0")}`, erp_customer_id: "C", order_date: day(d) });
  }
  app.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  excel.sort((a, b) => b.order_date.localeCompare(a.order_date) || b.erp_order_id.localeCompare(a.erp_order_id));
  return { app, excel };
}

async function run({ app, excel }, appPage = 100, periodFrom = "", to = "") {
  const appRows = periodFrom ? app.filter((o) => m.appOrderDay(o) >= periodFrom && (!to || m.appOrderDay(o) < to)) : app;
  const excelRows = periodFrom ? excel.filter((r) => r.order_date >= periodFrom && (!to || r.order_date < to)) : excel;
  const expected = m.mergeByDay(appRows, excelRows);
  const fetchExcel = async ({ from, to: upto, offset, limit }) => {
    const all = excel.filter((r) => (!from || r.order_date >= from) && (!upto || r.order_date < upto));
    return { rows: all.slice(offset, offset + limit), has_more: all.length > offset + limit };
  };
  const query = { base: to ? { to } : {}, periodFrom };
  let orders = appRows.slice(0, appPage);
  let hasMore = appRows.length > appPage;
  let state = m.emptyExcel();
  const shown = () => m.mergeByDay(m.shownAppOrders(orders, state), m.shownExcelRows(state, m.appFloor(orders, hasMore)));
  const fill = async () => {
    const floor = m.appFloor(orders, hasMore);
    if (m.needsMoreExcel(state, floor)) state = await m.fetchMoreExcel(state, floor, query, fetchExcel);
  };
  await fill();
  let steps = 0;
  for (;;) {
    const list = shown();
    assert.deepEqual(list, expected.slice(0, list.length), "what is shown is the start of the full list");
    if (!(hasMore || !state.exhausted)) break;
    const before = orders.length + state.rows.length;
    if (hasMore && m.allAppShown(state, orders)) {
      orders = orders.concat(appRows.slice(orders.length, orders.length + appPage));
      hasMore = appRows.length > orders.length;
    }
    await fill();
    assert.ok(orders.length + state.rows.length > before || !(hasMore || !state.exhausted), "every Load more loads something");
    assert.ok(++steps < 500);
  }
  assert.deepEqual(shown(), expected, "the end of the list is reached with everything on it");
}

test("app orders and Excel orders merge newest day first, app orders first on a day", () => {
  const app = [{ id: 2, created_at: "2026-03-10T08:00:00Z" }, { id: 1, created_at: "2026-03-08T08:00:00Z" }];
  const excel = [{ order_date: "2026-03-11" }, { order_date: "2026-03-10" }, { order_date: "2026-03-09" }, { order_date: "2026-03-01" }];
  assert.deepEqual(m.mergeByDay(app, excel), [excel[0], app[0], excel[1], excel[2], app[1], excel[3]]);
  // Yerevan's day: 22:00 UTC is already the next day there
  assert.equal(m.appOrderDay({ created_at: "2026-03-10T22:00:00Z" }), "2026-03-11");
});

test("the Excel rows apply only to All / Recorded, newest first", () => {
  assert.equal(m.excelRowsApply({ status: "", sortKey: "date", sortReversed: false }), true);
  assert.equal(m.excelRowsApply({ status: "recorded", sortKey: "date", sortReversed: false }), true);
  assert.equal(m.excelRowsApply({ status: "submitted", sortKey: "date", sortReversed: false }), false);
  assert.equal(m.excelRowsApply({ status: "", sortKey: "amount", sortReversed: false }), false);
  assert.equal(m.excelRowsApply({ status: "", sortKey: "date", sortReversed: true }), false);
  assert.equal(m.nextDay("2026-12-31"), "2027-01-01");
});

test("paging: few app orders, many Excel orders (windows hit the 300 cap)", async () => {
  for (const seed of [1, 2, 3]) await run(scenario(seed, { days: 60, appPerDay: 3, excelPerDay: 60 }));
});

test("paging: many app orders, few Excel orders", async () => {
  for (const seed of [4, 5, 6]) await run(scenario(seed, { days: 40, appPerDay: 40, excelPerDay: 4 }));
});

test("paging: empty sides, small app pages, and the desktop period", async () => {
  await run(scenario(7, { days: 30, appPerDay: 0, excelPerDay: 30 }));
  await run(scenario(8, { days: 30, appPerDay: 10, excelPerDay: 0 }));
  await run(scenario(9, { days: 30, appPerDay: 8, excelPerDay: 20 }), 7);
  await run(scenario(10, { days: 60, appPerDay: 5, excelPerDay: 25 }), 20, day(10), day(40));
});
