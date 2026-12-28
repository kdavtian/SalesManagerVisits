// Plan step X5a (owner decisions 2026-12-27): team results from the app once the Excel stopped -- plan vs actual, the month close, a rep's
// "my progress", Home's collected and Ask KAD plan_vs_actual count sales on the RECORDED basis exactly as pay (money/paySales.js) and
// collected = the Cashflow "Oil order" rows; delivered-not-recorded orders and pending rep payments show apart as "pending".
// Made-up data only. Runs alone (isolated-tests.txt): it sets the one company-wide "Excel stopped" setting.
import test from "node:test";
import assert from "node:assert/strict";
import { recordedSales } from "../../src/reports/recordedSales.js";
import { appSaleLines, forgetAppSaleLines } from "../../src/reports/appSaleLines.js";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder, trackPayment } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { forgetExcelStopped } from "../../src/erp/excelStopped.js";
import { commissionSegmentsOf } from "../../src/money/payroll.js";
import { refreshChannelRules } from "../../src/shared/salesChannelRules.js";
import { monthActuals, monthBasis, PENDING_COLLECTED_SQL } from "../../src/reports/teamActuals.js";
import { channelCodesForUser } from "../../src/reports/channelsOfUser.js";
import { computeKpis } from "../../src/reports/dashboardKpis.js";
import { runTool } from "../../src/team/askKad/tools.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const stamp = Date.now().toString(36).slice(-6);
const CH_A = `X5A${stamp}`;
const CH_B = `X5B${stamp}`;
const CH_X = `X5X${stamp}`; // a direction with sales but not in the plan
const CH_C = `X5C${stamp}`; // the rep's second direction (no plan target)
const CH_N = `X5N${stamp}`; // a direction for the per-customer netting cases (not in the plan, nobody's)
const STOP_AT = "2026-12-11T06:00:00Z"; // 10:00 Yerevan
const LAST_DAY = "2026-12-09";
const DEC = "2026-12-01";
const JAN = "2027-01-01";
const noon = (day) => `${day}T12:00:00+04:00`;

const users = {};
const cookies = {};
const cust = {};
const staff = {};
const chId = {};
let oilCat;
let planId;
let settingsBefore;
let seq = 0;

async function setStopped(on) {
  if (on) await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $1 WHERE id = 1", [STOP_AT, LAST_DAY]);
  else await pool.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL WHERE id = 1");
  forgetExcelStopped();
}
async function order(customer, day, total, { status = "recorded" } = {}) {
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, recorded, total_amd, order_code, updated_at, created_at)
     VALUES ($1, $2, $3, $3 = 'recorded', $4, $5, $6::timestamptz + interval '1 hour', $6::timestamptz - interval '1 day') RETURNING id`,
    [customer.id, users.rep.id, status, total, `X5-${stamp}-${(seq += 1)}`, noon(day)]
  );
  trackOrder(o.id);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'on_the_way', 'delivered', $2)", [o.id, noon(day)]);
  if (status === "recorded") await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'delivered', 'recorded', $2::timestamptz + interval '1 day')", [o.id, noon(day)]);
  return o.id;
}
async function returnOf(orderId, customer, day, credit) {
  await pool.query(
    `INSERT INTO order_returns (order_id, customer_id, kind, status, reason, order_status_at_request, credit_amd, requested_at, decided_at)
     VALUES ($1, $2, 'return', 'approved', 'other', 'recorded', $3, $4, $4)`,
    [orderId, customer.id, credit, noon(day)]
  );
}
async function payment(customer, day, amount, holder = null) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by,
                           current_holder_id, erp_customer_id_snapshot, sales_channel)
     VALUES ($1, $2, $3, $4, $5, 'X5 Rep', 'pending', $5, $8, $6, $7) RETURNING id`,
    [customer.id, customer.name, amount, noon(day), users.rep.id, customer.erp_customer_id, customer.sales_channel, holder ?? users.rep.id]
  );
  trackPayment(p.id);
  return p.id;
}
async function staffMember(name, basis, channel) {
  const { rows: [s] } = await pool.query(
    `INSERT INTO staff_members (name, position, kind, commission_basis, commission_pct, start_date)
     VALUES ($1, $1, 'rep', $2, 1, '2026-01-01') RETURNING *, start_date::text AS start_date, commission_pct::float8 AS commission_pct`,
    [`${name} ${stamp}`, basis]
  );
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2026-01-01')", [s.id, channel]);
  return s;
}
// payroll's commission base of the month ("YYYY-MM")
const payBase = async (s, month) => (await commissionSegmentsOf(s, month.slice(0, 7), null, pool)).reduce((n, g) => n + g.base, 0);
const get = (path, role = "admin") => apiRequest(path, { cookie: cookies[role] });
const card = (rows, code) => rows.find((r) => r.channel_code === code);
async function planVsActual(month) {
  const r = await runTool("plan_vs_actual", { month: month.slice(0, 7) }, { db: pool, today: "2026-12-27" });
  assert.equal(r.isError, false, r.content);
  return JSON.parse(r.content);
}
// every team endpoint the owner's decision touches, as the screens read them
async function teamAnswers() {
  return {
    dashboard: (await get(`/api/team-performance/plans/${planId}/dashboard`)).data,
    mine: (await get(`/api/team-performance/my-performance?month=${DEC}`, "rep")).data,
    me: (await get("/api/sales-performance/me", "rep")).data,
    quality: (await get("/api/team-performance/data-quality")).data,
    ask: await planVsActual(DEC),
  };
}

test.before(async () => {
  await startTestServer();
  settingsBefore = (await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  for (const role of ["admin", "accountant", "sales_manager"]) users[role] = await createUser(role);
  users.rep = users.sales_manager;
  await pool.query("UPDATE users SET position = $1 WHERE id = $2", [CH_A, users.rep.id]);
  for (const role of ["admin", "accountant", "sales_manager"]) cookies[role] = await loginAs(users[role].email);
  cookies.rep = cookies.sales_manager;
  for (const [k, code] of [["A", CH_A], ["B", CH_B], ["X", CH_X], ["C", CH_C], ["N", CH_N]]) {
    chId[k] = (await pool.query("INSERT INTO sales_channels (code, name, manager_user_id) VALUES ($1, $1, $2) RETURNING id", [code, ["A", "C"].includes(k) ? users.rep.id : null])).rows[0].id;
  }
  await refreshChannelRules(pool);
  oilCat = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order'")).rows[0]?.id
    ?? (await pool.query("INSERT INTO cash_categories (name, kind) VALUES ('Oil order', 'income') RETURNING id")).rows[0].id;
  cust.c1 = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X5E1${stamp}`, sales_channel: CH_A });
  cust.c3 = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X5E3${stamp}`, sales_channel: CH_A }); // moves to B on 20 Dec
  cust.cx = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X5EX${stamp}`, sales_channel: CH_X });
  await pool.query("SELECT customer_channel_set($1, $2, '2026-12-20', 'X5 test', NULL)", [cust.c3.id, CH_B]);
  cust.stock = (await pool.query("SELECT * FROM customers WHERE erp_customer_id = '10000'")).rows[0] ?? (await createCustomer({ created_by: users.rep.id, erp_customer_id: "10000", sales_channel: CH_A }));
  staff.A = await staffMember("X5 Rep A", "sales", CH_A);
  staff.AC = { ...staff.A, commission_basis: "collected" }; // the same rep, paid on money collected
  staff.B = await staffMember("X5 Rep B", "sales", CH_B);
  // the approved December plan: A and B (X has sales but no target)
  planId = (await pool.query("INSERT INTO perf_plans (month, version, status, created_by) VALUES ($1, 977, 'approved', $2) RETURNING id", [DEC, users.admin.id])).rows[0].id;
  await pool.query("INSERT INTO perf_plan_targets (plan_id, channel_id, sales_target_amd, collection_target_amd) VALUES ($1, $2, 300000, 0), ($1, $3, 100000, 0)", [planId, chId.A, chId.B]);
  // the Excel: its frozen month figures (sales_performance) and its order lines -- one before its last day, one stray line after it
  await pool.query("INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd, budget_amd, synced_at) VALUES ($1, $2, 59999, 8888, 0, now())", [CH_A, DEC]);
  // the Excel's December for the direction outside the plan, and November of the rep's two directions
  await pool.query(
    `INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd, budget_amd, synced_at)
     VALUES ($1, $2, 0, 70000, 0, now()), ($3, '2026-11-01', 1000, 100, 10, now()), ($4, '2026-11-01', 2000, 200, 20, now())`,
    [CH_X, DEC, CH_A, CH_C]
  );
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, revenue_amd, sales_rep) VALUES ($1, $2, '2026-12-05', 50000, $3), ($1, $4, '2026-12-15', 9999, $3)", [
    cust.c1.erp_customer_id, `X5-XL1-${stamp}`, CH_A, `X5-XL2-${stamp}`,
  ]);
});

test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [
    settingsBefore.excel_stopped_at, settingsBefore.excel_last_order_day, settingsBefore.excel_stopped_set_at,
  ]);
  forgetExcelStopped();
  await pool.query("DELETE FROM perf_plans WHERE id = $1", [planId]);
  await pool.query("DELETE FROM sales_performance WHERE rep_name = ANY($1)", [[CH_A, CH_B, CH_X, CH_C, CH_N, ` ${CH_A.toLowerCase()} `]]);
  await pool.query("DELETE FROM payment_cash_checks").catch(() => {});
  await pool.query("DELETE FROM cash_entries WHERE customer_id = ANY($1) OR btrim(erp_customer_id) = ANY($2)", [
    Object.values(cust).map((c) => c.id), Object.values(cust).map((c) => c.erp_customer_id).filter((e) => e && e !== "10000"),
  ]);
  await cleanupAll();
  await stopTestServer();
  await pool.end();
});

test("live mode: every team endpoint answers exactly as before, whatever the app holds", async () => {
  await setStopped(false);
  const before = await teamAnswers();
  assert.equal(card(before.dashboard.channels, CH_A).sales.actual, 59999, "the Excel's month figure");
  assert.equal(card(before.dashboard.channels, CH_A).collections.actual, 8888);

  // the app's month: recorded and delivered orders, a return in January, Cashflow rows, an approved and a pending payment
  const o28 = await order(cust.c1, "2026-12-28", 60000);
  await order(cust.c1, "2026-12-15", 100000);
  await order(cust.c1, "2026-12-16", 7000, { status: "delivered" }); // delivered, not recorded: pending
  await order(cust.c3, "2026-12-19", 1000); // before the move: A
  await order(cust.c3, "2026-12-22", 40000); // after the move: B
  await order(cust.c3, "2026-12-23", 3000, { status: "delivered" }); // pending for B
  await order(cust.cx, "2026-12-18", 5000); // a direction outside the plan
  await order(cust.stock, "2026-12-18", 77000, { status: "delivered" }); // the internal stock account: never
  await returnOf(o28, cust.c1, "2027-01-05", 10000); // comes off January
  await setStopped(true); // the approval writes its Cashflow row only once the Excel stopped (plan X2)
  const paid = await payment(cust.c1, "2026-12-17", 2000, users.accountant.id); // cash the accountant holds
  const approved = await apiRequest(`/api/payments/${paid}/approve`, { method: "POST", cookie: cookies.accountant });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  await payment(cust.c1, "2026-12-23", 1500); // waiting for approval (no free row of hers within 5 days of it)
  // the accountant's own "Oil order" row (no Sales Rep: the customer's channel that day), typed after the approval
  await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, origin, created_by)
     VALUES ('2026-12-16', 4000, 'AMD', 4000, $1, $2, 'manual', $3)`,
    [oilCat, cust.c1.erp_customer_id, users.accountant.id]
  );
  await setStopped(false);

  const after = await teamAnswers();
  assert.deepEqual(after, before, "live: nothing the app holds moves a team figure");
  assert.equal(after.dashboard.basis, undefined);
  assert.equal(card(after.dashboard.channels, CH_A).sales.pending_amd, undefined);
  // Home and the company dashboard: no new fields in live mode
  const kpis = await computeKpis(new Date("2026-12-27T08:00:00Z"));
  assert.equal(kpis.sales.collected_mtd_amd, undefined);
  assert.equal(kpis.payments.excel_stopped, undefined);
  const board = await get("/api/sales-performance/?period=ytd");
  assert.equal(board.status, 200);
  assert.ok(board.data.every((r) => !("collected_from_cashflow" in r)));
});

test("stopped December: Excel lines to the last day + recorded app orders by delivery day and channel; pending apart; January's return", async () => {
  await setStopped(true);
  assert.deepEqual(await monthBasis(pool, DEC), { stopped: true, excel_last_order_day: LAST_DAY, app_from: "2026-12-10", mixed: true });
  assert.deepEqual(await monthBasis(pool, "2026-11-01"), { stopped: false, excel_last_order_day: null, app_from: null, mixed: false });
  const dec = await monthActuals(pool, DEC);
  const a = dec.get(CH_A.toLowerCase());
  assert.deepEqual(
    { ...a },
    { code: CH_A, sales: 50000 + 100000 + 1000 + 60000, excel_part: 50000, app_part: 161000, pending_sales: 7000, collected: 4000 + 2000, pending_collected: 1500 }
  );
  const b = dec.get(CH_B.toLowerCase());
  assert.deepEqual([b.sales, b.pending_sales, b.collected], [40000, 3000, 0], "B: the customer moved on the 20th");
  assert.equal(dec.get(CH_X.toLowerCase()).sales, 5000);
  assert.equal(await payBase(staff.A, DEC), a.sales, "the same number as payroll's commission base");
  assert.equal(await payBase(staff.AC, DEC), a.collected, "collected = payroll's collected base (the approval's row counted once)");
  assert.equal(await payBase(staff.B, DEC), b.sales);
  const jan = await monthActuals(pool, JAN);
  assert.equal(jan.get(CH_A.toLowerCase()).sales, -10000, "the return comes off January");
  assert.equal(await payBase(staff.A, JAN), -10000);
});

test("stopped: plan dashboard, my performance, /me, Ask KAD, Home, outside plan, drill-down and data quality agree", async () => {
  await setStopped(true);
  const dec = await monthActuals(pool, DEC);
  const a = dec.get(CH_A.toLowerCase());
  const { dashboard, mine, me, quality, ask } = await teamAnswers();

  assert.deepEqual(dashboard.basis, { recorded: true, mixed: true, excel_last_order_day: LAST_DAY, app_from: "2026-12-10" });
  const cardA = card(dashboard.channels, CH_A);
  assert.deepEqual(
    [cardA.sales.actual, cardA.sales.pending_amd, cardA.sales.excel_part, cardA.sales.app_part, cardA.collections.actual, cardA.collections.pending_amd],
    [a.sales, 7000, 50000, 161000, 6000, 1500]
  );
  assert.equal(card(dashboard.channels, CH_B).sales.actual, 40000);
  const outside = dashboard.outside_plan.filter((r) => [CH_A, CH_B, CH_X].includes(r.rep_name));
  assert.deepEqual(outside, [{ rep_name: CH_X, sales_amd: 5000, collected_amd: 0, pending_sales_amd: 0, pending_collected_amd: 0 }], "the Map's, not the Excel's 70,000");

  const mineA = card(mine, CH_A);
  assert.deepEqual([mineA.sales.actual, mineA.sales.pending_amd, mineA.collections.actual, mineA.collections.pending_amd], [a.sales, 7000, 6000, 1500]);

  // /me: the months of this year from the stop month on come from the same Map
  const expected = { "2026-12": { sales: a.sales, collected: 6000, pending: 7000 }, "2027-01": { sales: -10000, collected: 0, pending: 0 } };
  const month = yerevanToday().slice(0, 7);
  if (expected[month]) {
    const row = me.monthly.find((r) => String(r.month).slice(0, 7) === month || new Date(r.month).toISOString().slice(0, 7) === month);
    assert.ok(row, JSON.stringify(me));
    assert.deepEqual([Number(row.sales_amd), Number(row.collected_amd), row.pending_sales_amd], [expected[month].sales, expected[month].collected, expected[month].pending]);
  }

  const askA = ask.channels.find((c) => c.channel === CH_A);
  assert.deepEqual([askA.revenue_so_far_amd, askA.pending_sales_amd, askA.collected_so_far_amd], [a.sales, 7000, 6000]);
  assert.ok(ask.sales_basis.includes(LAST_DAY));

  // Home: collected this month = the Cashflow rows (the Map's), the payments tile = rep payments waiting for approval
  const kpis = await computeKpis(new Date("2026-12-27T08:00:00Z"));
  const decCollected = [...dec.values()].reduce((n, v) => n + v.collected, 0);
  assert.equal(kpis.sales.collected_mtd_amd, decCollected);
  assert.equal(kpis.payments.excel_stopped, true);
  assert.ok(kpis.payments.pending_approval_amd >= 1500);

  // the pending drill-downs list the same rows
  const drill = async (kpi) => (await get(`/api/team-performance/plans/${planId}/channels/${chId.A}/drilldown?kpi=${kpi}`)).data;
  const sales = await drill("sales_pending");
  assert.deepEqual(sales.map((r) => r.amount_amd), [7000]);
  assert.ok(sales[0].order_code);
  assert.deepEqual((await drill("collections_pending")).map((r) => r.amount_collected_amd), [1500]);

  // the 45-day "no Excel sync" check is off while stopped (B never had a sync)
  assert.ok(!quality.staleChannels.some((c) => c.code === CH_B));
  await setStopped(false);
  assert.ok((await get("/api/team-performance/data-quality")).data.staleChannels.some((c) => c.code === CH_B), "live: still listed");
  await setStopped(true);

  // the company dashboard: the same month, sales and collected
  const period = { "2026-12": "mtd", "2027-01": "last_month" }[month];
  if (period) {
    const board = (await get(`/api/sales-performance/?period=${period}`)).data;
    const rowA = board.find((r) => r.rep_name === CH_A);
    assert.equal(Number(rowA.sales_amd), a.sales, "the same sales as the team results and pay");
    assert.equal(Number(rowA.collected_amd), 6000, "not the frozen 8,888");
    assert.equal(rowA.collected_from_cashflow, true);
  }
});

test("one number everywhere: the Sales screen, Home, the company dashboard, the team results, the reports and pay count RECORDED orders only (owner, 2026-12-28)", async () => {
  await setStopped(true);
  const month = async (from, to) => {
    forgetAppSaleLines();
    const map = await monthActuals(pool, from);
    const team = [...map.values()].reduce((n, v) => n + v.sales, 0);
    const screen = (await get(`/api/sales?from=${from}&to=${to}`)).data;
    const perChannel = (code) => screen.rows.filter((r) => r.channel === code).reduce((n, r) => n + Number(r.total_amd), 0);
    const app = await recordedSales({ from, to });
    const lines = await appSaleLines({ from, to });
    return {
      map, team, screen, perChannel, app,
      totals: [
        screen.rows.reduce((n, r) => n + Number(r.total_amd), 0),
        app.amount + [...map.values()].reduce((n, v) => n + v.excel_part, 0),
        Math.round(lines.lines.reduce((n, l) => n + l.amount, 0)) + [...map.values()].reduce((n, v) => n + v.excel_part, 0),
      ],
    };
  };
  const dec = await month(DEC, "2026-12-31");
  assert.deepEqual(dec.totals, [dec.team, dec.team, dec.team]);
  for (const [code, s] of [[CH_A, staff.A], [CH_B, staff.B]]) assert.equal(dec.perChannel(code), await payBase(s, DEC), `${code}: the screen's direction = pay`);
  const kpis = await computeKpis(new Date("2026-12-31T18:00:00Z"));
  assert.equal(kpis.sales.mtd_amd, dec.team, "Home");
  // delivered, not recorded: beside the total, the same on both screens, never inside
  const mine = new Set([cust.c1, cust.c3, cust.cx].map((c) => c.id));
  assert.deepEqual(dec.app.waiting.filter((o) => mine.has(o.customer_id)).map((o) => o.amount).sort((x, y) => x - y), [3000, 7000]);
  assert.equal(dec.screen.waiting.reduce((n, o) => n + o.amount, 0), [...dec.map.values()].reduce((n, v) => n + v.pending_sales, 0));
  assert.equal(kpis.sales.waiting_amd, dec.app.waiting_amount);
  // January's return: its own row with a minus, in January, on every screen; December stays
  const jan = await month(JAN, "2027-01-31");
  assert.deepEqual(jan.totals, [jan.team, jan.team, jan.team]);
  const back = jan.screen.rows.filter((r) => r.is_return);
  assert.deepEqual(back.map((r) => [Number(r.total_amd), r.channel]), [[-10000, CH_A]]);
  // the accountant records them: they are sales now, everywhere
  const ids = dec.app.waiting.filter((o) => mine.has(o.customer_id)).map((o) => o.id);
  await pool.query("UPDATE orders SET status = 'recorded', recorded = true WHERE id = ANY($1)", [ids]);
  const after = await month(DEC, "2026-12-31");
  await pool.query("UPDATE orders SET status = 'delivered', recorded = false WHERE id = ANY($1)", [ids]);
  forgetAppSaleLines();
  assert.equal(after.team, dec.team + 10000);
  assert.deepEqual(after.totals, [after.team, after.team, after.team]);
});

test("collected money everywhere: the weekly results, the payments report, Ask KAD, the team results and pay read the Cashflow only (owner, 2026-12-28)", async () => {
  await setStopped(true);
  const team = await monthActuals(pool, DEC);
  const ofA = team.get(CH_A.toLowerCase()).collected;
  const company = [...team.values()].reduce((n, v) => n + v.collected, 0);
  assert.equal(ofA, 6000, "his approved payment's row (2,000) and the accountant's own row (4,000)");
  assert.equal(await payBase(staff.AC, DEC), ofA, "pay");
  // the week that holds both rows: his own result, and the company's total for management only
  const week = (await get("/api/biz-reports/scorecard?week=2026-12-16")).data;
  assert.deepEqual([week.from, week.to], ["2026-12-14", "2026-12-20"]);
  assert.equal(week.reps.find((r) => r.id === users.rep.id).collected_amd, ofA);
  assert.equal(week.collected_total_amd, company);
  const own = (await get("/api/biz-reports/scorecard?week=2026-12-16", "rep")).data;
  assert.deepEqual([own.reps.length, own.reps[0].collected_amd, own.collected_total_amd], [1, ofA, undefined]);
  assert.equal("position" in own.reps[0], false);
  const ask = JSON.parse((await runTool("visits", { from: DEC, to: "2026-12-31" }, { db: pool, today: "2026-12-31" })).content);
  assert.equal(ask.reps.find((r) => r.rep.endsWith(`-${users.rep.id}`)).collected_amd, ofA);
  // the payments report: the Cashflow's figure beside the approvals; none when a filter it cannot follow is on
  const report = (await get("/api/reports/payments?period=all")).data;
  const { rows: [cash] } = await pool.query("SELECT sum(e.amount_amd)::float8 AS amount, count(*)::int AS n FROM cash_entries e WHERE e.category_id = $1", [oilCat]);
  assert.deepEqual([report.collected.amount_amd, report.collected.count], [cash.amount, cash.n]);
  assert.equal((await get("/api/reports/payments?period=all&status=pending")).data.collected, null);
});

test("pending collected: a payment held on Check with Cashflow counts; one her free row of its amount holds does not (counted once)", async () => {
  await setStopped(true);
  const before = await monthActuals(pool, DEC);
  const a0 = before.get(CH_A.toLowerCase());
  const b0 = before.get(CH_B.toLowerCase());
  // approved, held on the "Check with Cashflow" list, no row linked: no Cashflow row holds it yet -> pending (B: the customer moved there)
  const held = await payment(cust.c3, "2026-12-24", 300000, users.accountant.id);
  await pool.query("UPDATE payments SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1", [held, users.accountant.id]);
  await pool.query("INSERT INTO payment_cash_checks (payment_id) VALUES ($1)", [held]);
  // a payment still pending, and her own row of exactly its amount typed while it waits: the row is collected, the payment is not pending
  await payment(cust.c1, "2026-12-26", 2500);
  await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, origin, created_by)
     VALUES ('2026-12-26', 2500, 'AMD', 2500, $1, $2, 'manual', $3)`,
    [oilCat, cust.c1.erp_customer_id, users.accountant.id]
  );
  const after = await monthActuals(pool, DEC);
  const a1 = after.get(CH_A.toLowerCase());
  const b1 = after.get(CH_B.toLowerCase());
  assert.equal(b1.pending_collected - b0.pending_collected, 300000, "the held payment is pending");
  assert.equal(a1.collected - a0.collected, 2500, "her row is collected");
  assert.equal(a1.pending_collected, a0.pending_collected, "... and its payment is not pending as well");
  assert.equal(await payBase(staff.AC, DEC), a1.collected, "still payroll's collected base");
  const drill = (await get(`/api/team-performance/plans/${planId}/channels/${chId.B}/drilldown?kpi=collections_pending`)).data;
  assert.deepEqual(drill.map((r) => r.amount_collected_amd), [300000]);
});

test("leaderboard collected: one row per channel, whatever the case and spaces of the Cashflow's Sales Rep", async () => {
  await setStopped(true);
  await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, sales_rep, origin, created_by)
     VALUES ('2026-12-03', 500, 'AMD', 500, $1, $2, $3, 'manual', $4)`,
    [oilCat, cust.cx.erp_customer_id, ` ${CH_A.toLowerCase()} `, users.accountant.id]
  );
  // the Excel's figure and a customer of the app under the same channel, spelled in lower case with spaces
  await pool.query("INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd, budget_amd, synced_at) VALUES ($1, $2, 1, 0, 0, now())", [` ${CH_A.toLowerCase()} `, DEC]);
  const a = (await monthActuals(pool, DEC)).get(CH_A.toLowerCase());
  const period = { "2026-12": "mtd", "2027-01": "last_month" }[yerevanToday().slice(0, 7)];
  if (!period) return;
  const board = (await get(`/api/sales-performance/?period=${period}`)).data;
  const mine = board.filter((r) => r.rep_name.trim().toLowerCase() === CH_A.toLowerCase());
  assert.equal(mine.length, 1, JSON.stringify(mine));
  assert.equal(mine[0].rep_name, CH_A);
  assert.equal(Number(mine[0].collected_amd), a.collected);
});

test("/me reads one set of directions for the year; a manager opens his second direction's list, not another's", async () => {
  await setStopped(true);
  if (yerevanToday().slice(0, 4) === "2026") {
    const me = (await get("/api/sales-performance/me", "rep")).data;
    const nov = me.monthly.find((r) => new Date(r.month).toISOString().slice(0, 7) === "2026-11");
    assert.deepEqual([Number(nov.sales_amd), Number(nov.collected_amd), Number(nov.budget_amd)], [3000, 300, 30], "November = the Excel over both his directions, budget too");
  }
  assert.equal((await get(`/api/team-performance/plans/${planId}/channels/${chId.C}/drilldown?kpi=sales_pending`, "rep")).status, 200);
  assert.equal((await get(`/api/team-performance/plans/${planId}/channels/${chId.B}/drilldown?kpi=sales_pending`, "rep")).status, 403);
});

test("pending collected is netted per customer against her free rows, oldest payment first", async () => {
  await setStopped(true);
  const pendingOf = async (c) => (await pool.query(`SELECT COALESCE(sum(s.amount), 0)::float8 AS n FROM ${PENDING_COLLECTED_SQL} s WHERE s.customer_id = $3`, [DEC, "2026-12-31", c.id])).rows[0].n;
  const row = (c, day, amount) => pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, origin, created_by)
     VALUES ($1, $2, 'AMD', $2, $3, $4, 'manual', $5)`,
    [day, amount, oilCat, c.erp_customer_id, users.accountant.id]
  );
  const n = [];
  for (let i = 1; i <= 3; i++) n.push((cust[`n${i}`] = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X5N${i}${stamp}`, sales_channel: CH_N })));
  // one 150,000 row holds payments of 100,000 + 50,000: nothing pending (it was 150,000 collected AND 150,000 pending)
  await payment(n[0], "2026-12-12", 100000);
  await payment(n[0], "2026-12-13", 50000);
  await row(n[0], "2026-12-13", 150000);
  assert.equal(await pendingOf(n[0]), 0);
  // two payments of 100,000, one 100,000 row: one stays pending (it was 0)
  await payment(n[1], "2026-12-14", 100000);
  const later = await payment(n[1], "2026-12-15", 100000);
  await row(n[1], "2026-12-15", 100000);
  assert.equal(await pendingOf(n[1]), 100000);
  const rows = (await pool.query(`SELECT s.id, s.amount FROM ${PENDING_COLLECTED_SQL} s WHERE s.customer_id = $3 AND s.amount > 0`, [DEC, "2026-12-31", n[1].id])).rows;
  assert.deepEqual(rows.map((r) => r.id), [later], "the oldest payment is the one covered");
  // one 100,000 payment, two rows of 60,000 + 40,000: nothing pending
  await payment(n[2], "2026-12-16", 100000);
  await row(n[2], "2026-12-16", 60000);
  await row(n[2], "2026-12-17", 40000);
  assert.equal(await pendingOf(n[2]), 0);
  const dec = await monthActuals(pool, DEC);
  const nn = dec.get(CH_N.toLowerCase());
  assert.deepEqual([nn.collected, nn.pending_collected], [350000, 100000], "the money once: collected 350,000, pending 100,000");
  // Home's tile = the same rows as the team figure (held payments included, netted the same way)
  const kpis = await computeKpis(new Date("2026-12-27T08:00:00Z"));
  const all = (await pool.query(`SELECT COALESCE(sum(s.amount), 0)::float8 AS n FROM ${PENDING_COLLECTED_SQL} s`, ["2000-01-01", "2026-12-27"])).rows[0].n;
  assert.equal(kpis.payments.pending_approval_amd, Math.round(all));
  assert.ok(kpis.payments.pending_approval_amd >= 300000 + 100000, "the held 300,000 and the uncovered 100,000 are on the tile");
});

test("one free row is shared out once across months: 31 Dec + 1 Jan payments of 100,000, one 100,000 row -> 100,000 pending in all, as Home", async () => {
  await setStopped(true);
  const c = (cust.n4 = await createCustomer({ created_by: users.rep.id, erp_customer_id: `X5N4${stamp}`, sales_channel: CH_N }));
  await payment(c, "2026-12-31", 100000);
  const jan1 = await payment(c, "2027-01-01", 100000);
  await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, origin, created_by)
     VALUES ('2027-01-01', 100000, 'AMD', 100000, $1, $2, 'manual', $3)`,
    [oilCat, c.erp_customer_id, users.accountant.id]
  );
  const pendingOf = async (from, to) =>
    (await pool.query(`SELECT COALESCE(sum(s.amount), 0)::float8 AS n FROM ${PENDING_COLLECTED_SQL} s WHERE s.customer_id = $3`, [from, to, c.id])).rows[0].n;
  const dec = await pendingOf(DEC, "2026-12-31");
  const jan = await pendingOf(JAN, "2027-01-31");
  const home = await pendingOf("2000-01-01", "2027-01-02"); // Home's range
  assert.deepEqual([dec, jan], [0, 100000], "the oldest (31 Dec) is covered, 1 Jan stays pending");
  assert.equal(dec + jan, 100000);
  assert.equal(dec + jan, home);
  const rows = (await pool.query(`SELECT s.id FROM ${PENDING_COLLECTED_SQL} s WHERE s.customer_id = $3 AND s.amount > 0`, [JAN, "2027-01-31", c.id])).rows;
  assert.deepEqual(rows.map((r) => r.id), [jan1]);
});

test("Home's tile link: the payments list's 'Not in Cashflow' filter shows a held-only payment (status=pending does not)", async () => {
  const { rows: [held] } = await pool.query(
    "SELECT k.payment_id AS id FROM payment_cash_checks k JOIN payments p ON p.id = k.payment_id WHERE k.decision IS NULL AND p.status = 'approved' AND p.amount_amd = 300000 AND p.customer_id = $1",
    [cust.c3.id]
  );
  assert.ok(held, "the held 300,000 payment of the earlier test");
  const ids = async (query) => {
    const r = await get(`/api/payments?${query}&customer_id=${cust.c3.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return (r.data.rows ?? r.data).map((p) => p.id);
  };
  assert.ok((await ids("waiting=1")).includes(held.id));
  assert.ok(!(await ids("status=pending")).includes(held.id));
});

test("a manager's position never borrows another manager's direction", async () => {
  const other = await createUser("sales_manager");
  const me = await createUser("sales_manager");
  await pool.query("UPDATE sales_channels SET manager_user_id = $1 WHERE id = $2", [other.id, chId.X]);
  try {
    assert.deepEqual(await channelCodesForUser({ ...me, position: CH_X }), [], "X is another manager's");
    assert.deepEqual(await channelCodesForUser({ ...me, position: CH_N }), [CH_N], "N is nobody's: the position still names it");
    assert.deepEqual(await channelCodesForUser({ ...other, position: "" }), [CH_X]);
  } finally {
    await pool.query("UPDATE sales_channels SET manager_user_id = NULL WHERE id = $1", [chId.X]);
  }
});

test("a month closed on the Excel's figures (before X5a) keeps them: no app label, outside plan from the Excel, a note", async () => {
  await setStopped(true);
  const old = (await pool.query("INSERT INTO perf_plans (month, version, status, created_by, closed_at) VALUES ($1, 978, 'closed', $2, now()) RETURNING id", [JAN, users.admin.id])).rows[0].id;
  try {
    await pool.query(
      `INSERT INTO perf_plan_closed_snapshot (plan_id, channel_id, channel_code, channel_name, sales_target_amd, sales_actual_amd, collection_target_amd,
                                              collection_actual_amd, new_customers_target, new_customers_actual, brand_actuals)
       VALUES ($1, $2, $3, $3, 300000, 59999, 0, 8888, 0, 0, '[]')`,
      [old, chId.A, CH_A]
    );
    await pool.query("INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd, budget_amd, synced_at) VALUES ($1, $2, 0, 70000, 0, now())", [CH_X, JAN]);
    const dash = (await get(`/api/team-performance/plans/${old}/dashboard`)).data;
    assert.equal(dash.basis, undefined);
    assert.equal(dash.closed_on_excel, true);
    assert.deepEqual(dash.outside_plan.filter((r) => r.rep_name === CH_X), [{ rep_name: CH_X, sales_amd: 0, collected_amd: 70000 }]);
  } finally {
    await pool.query("DELETE FROM perf_plans WHERE id = $1", [old]);
    await pool.query("DELETE FROM sales_performance WHERE rep_name = $1 AND month = $2", [CH_X, JAN]);
  }
});

test("closing December stores the Map's numbers with the Excel and app parts; the closed month reads them", async () => {
  await setStopped(true);
  const a = (await monthActuals(pool, DEC)).get(CH_A.toLowerCase());
  // two closes at once: one closes, the other is refused (409) and changes nothing
  const close = () => apiRequest(`/api/team-performance/plans/${planId}/close`, { method: "POST", cookie: cookies.accountant });
  const both = await Promise.all([close(), close()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.data)));
  const frozenAt = (await pool.query("SELECT closed_outside_plan, closed_at FROM perf_plans WHERE id = $1", [planId])).rows[0];
  assert.equal((await close()).status, 409, "closing again: refused");
  assert.deepEqual((await pool.query("SELECT closed_outside_plan, closed_at FROM perf_plans WHERE id = $1", [planId])).rows[0], frozenAt, "... and the frozen rows stay");
  const { rows } = await pool.query(
    "SELECT channel_code, sales_actual_amd::float8 AS s, collection_actual_amd::float8 AS c, excel_part_amd::float8 AS x, app_part_amd::float8 AS p FROM perf_plan_closed_snapshot WHERE plan_id = $1 ORDER BY channel_code",
    [planId]
  );
  assert.deepEqual(rows, [
    { channel_code: CH_A, s: a.sales, c: a.collected, x: 50000, p: 161000 },
    { channel_code: CH_B, s: 40000, c: 0, x: 0, p: 40000 },
  ]);
  const dash = (await get(`/api/team-performance/plans/${planId}/dashboard`)).data;
  const cardA = card(dash.channels, CH_A);
  assert.deepEqual([cardA.closed, cardA.sales.actual, cardA.sales.excel_part, cardA.sales.app_part], [true, a.sales, 50000, 161000]);
  assert.equal(dash.basis.mixed, true);
  // the "Not in this total" directions frozen with the close: the Map's figures, not the Excel's 70,000; they no longer move
  const frozen = dash.outside_plan.filter((r) => r.rep_name === CH_X);
  assert.deepEqual(frozen, [{ rep_name: CH_X, sales_amd: 5000, collected_amd: 0, pending_sales_amd: 0, pending_collected_amd: 0 }]);
  await order(cust.cx, "2026-12-19", 999);
  assert.deepEqual((await get(`/api/team-performance/plans/${planId}/dashboard`)).data.outside_plan.filter((r) => r.rep_name === CH_X), frozen);
  assert.equal(card((await get(`/api/team-performance/my-performance?month=${DEC}`, "rep")).data, CH_A).sales.actual, a.sales);
});
