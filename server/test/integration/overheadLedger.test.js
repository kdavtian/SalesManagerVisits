// Overhead items recalculated every month from the cash ledger (docs/data-simplification-plan.md step B5; products/overheadFromLedger.js,
// migration 256) on a real database: the monthly run end to end on a hand-built ledger (expected values worked out by hand), the history
// rows it writes, the notifications, proposals confirmed and rejected, freezing (by a person and by a hand edit), not enough data, the
// old phone's save payload, the 409 on a stale version, who may do what (every role), a confirm and a freeze of the same item at once (no
// deadlock), the time gate, waiting for last month's data, dollar rows without a rate, and a rejected value not proposed again.
// Global state (the one cost model, the cash ledger, the sales lines, the staff): listed in isolated-tests.txt. All figures are made up.
// The run is given a "today" in January 2031 (window 2030-01 .. 2030-12) so no other row of the database falls into it.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { ROLES, canEditCostModel } from "../../src/shared/roles.js";
import { getCostModel, invalidateCostModelCache } from "../../src/products/costModelStore.js";
import { checkMonthlyOverhead, overheadDueAt, overheadStatus, runOverheadMeasurement } from "../../src/products/overheadFromLedger.js";

const TODAY = "2031-01-10"; // "Recalculate now"
const FIRST = "2031-01-01"; // the scheduled run: the 1st (same window)
const MONTHS = Array.from({ length: 12 }, (_, i) => `2030-${String(i + 1).padStart(2, "0")}`);
const URL_ = "/api/settings/cost-model";
const users = {};
const cookies = {};
let logFloor = 0;
const cat = async (name) => (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = $1", [name])).rows[0].id;
const itemValue = async (id) => (await getCostModel(pool)).items.find((i) => i.id === id).value;
const ownLog = () => pool.query("SELECT key, old_value, new_value, changed_by, source, version, note FROM cost_model_log WHERE id > $1 ORDER BY id", [logFloor]).then((r) => r.rows);

async function entry(day, categoryId, amount) {
  await pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, origin) VALUES ($1, $2, $2, $3, 'manual')", [day, amount, categoryId]);
}

test.before(async () => {
  await startTestServer();
  await pool.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  await pool.query("UPDATE app_settings SET cost_model = '{}'::jsonb, cost_model_version = 0 WHERE id = 1");
  await pool.query("UPDATE cost_overhead_rules SET frozen = false, frozen_reason = NULL, frozen_by = NULL, frozen_at = NULL");
  invalidateCostModelCache();
  logFloor = Number((await pool.query("SELECT COALESCE(MAX(id), 0) AS id FROM cost_model_log")).rows[0].id);
  for (const role of ROLES) {
    users[role] = await createUser(role, { name: `Overhead ${role}` });
    cookies[role] = await loginAs(users[role].email);
  }

  // ---- the hand-built ledger, 2030: every month the same ----
  const salary = await cat("salary");
  const office = await cat("office");
  const marketing = await cat("marketing");
  const interest = await cat("interest");
  const fuel = await cat("fuel");
  const maintenance = await cat("maintenance");
  const loan = await cat("loan");
  // a subcategory under Office counts with it; the owner's money below it never does, nor anything below the owner's money or below a
  // financing category (the walk stops there, however deep)
  const sub = async (name, kind, parent, section) =>
    (await pool.query("INSERT INTO cash_categories (name, kind, parent_id, direction, section) VALUES ($1, $2, $3, 'out', $4) RETURNING id", [name, kind, parent, section])).rows[0].id;
  const cleaning = await sub("B5 test office cleaning", "expense", office, "operating");
  const ownerBelow = await sub("B5 test owner cash", "owner", office, "owner");
  const underOwner = await sub("B5 test expense under owner", "expense", ownerBelow, "operating");
  const loanBelow = await sub("B5 test office lease loan", "expense", office, "financing");
  const underLoan = await sub("B5 test expense under loan", "expense", loanBelow, "operating");
  // Marketing renamed: the old name stays as an alias (as the Cashflow screen's rename does) and the mapping still finds it
  await pool.query("UPDATE cash_categories SET name = 'B5 test marketing and ads' WHERE id = $1", [marketing]);
  await pool.query("INSERT INTO cash_category_aliases (name, category_id) VALUES ('marketing', $1) ON CONFLICT (name) DO UPDATE SET category_id = EXCLUDED.category_id", [marketing]);
  for (const m of MONTHS) {
    const d = `${m}-28`; // (from the 25th on: the month's data counts as landed for the scheduled run)
    await entry(d, salary, -1200000); //    14,400,000 in 12 months
    await entry(d, office, -300000); //      3,600,000
    await entry(d, cleaning, -100000); //    1,200,000  -> office 4,800,000
    await entry(d, ownerBelow, -999000); //  never a cost
    await entry(d, underOwner, -777000); //  below the owner's money: never a cost
    await entry(d, loanBelow, -555000); //   a financing category below Office: never a cost
    await entry(d, underLoan, -333000); //   and nothing below it
    await entry(d, marketing, -100000); //   1,200,000
    await entry(d, interest, -24000); //       288,000
    await entry(d, fuel, -90000); //         1,080,000
    await entry(d, fuel, 50000); //          money IN: not a cost
    await entry(d, maintenance, -20000); //    240,000
    await entry(d, loan, -5000000); //       a loan's principal: never a cost
    // sales: 10,000,000 AMD and 750 x 4 L = 3,000 L a month (120,000,000 AMD, 36,000 L)
    await pool.query(
      "INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, revenue_amd, sales_rep) VALUES ('B5T01', $1, $2, 'Castrol', 'B5 test oil', '4', 750, 10000000, 'SM YVN')",
      [`B5-${m}`, d]
    );
  }
  // Payroll holds a commission from July: one person, 1 % of every direction's sales (100,000 a month). January-June have no record:
  // the commission is taken at the cost model's rates (SM YVN = director 2 % + rep 2 % = 400,000 a month).
  await pool.query(
    `INSERT INTO staff_members (name, position, commission_basis, commission_pct, commission_all_channels, start_date)
     VALUES ('B5 test director', 'Sales director', 'sales', 1, true, '2030-07-01')`
  );
});

test.after(async () => {
  await pool.query("DELETE FROM notifications WHERE type = 'cost_overhead'");
  await cleanupAll();
  await stopTestServer();
});

test("the monthly run measures the 12 full months, applies what moved by 25 % or less, holds the rest, and keeps frozen items", async () => {
  // maintenance frozen by the CEO before the run
  const freeze = await apiRequest(`${URL_}/overhead/items/maintenance/freeze`, { method: "PUT", cookie: cookies.ceo, body: { frozen: true } });
  assert.equal(freeze.status, 200, JSON.stringify(freeze.data));
  const versionBefore = (await pool.query("SELECT cost_model_version FROM app_settings WHERE id = 1")).rows[0].cost_model_version;

  const run = await runOverheadMeasurement({ trigger: "schedule", today: FIRST });
  assert.equal(run.status, "done");
  assert.deepEqual(run.window.months, MONTHS);
  // payroll (14,400,000 - 6 x 400,000 - 6 x 100,000) / 120,000,000 x 100 = 11,400,000 / 120,000,000 = 9.5 %   (8.22 -> 9.5: +15.6 %)
  // office 4,800,000 / 120,000,000 = 4 %   (4.61 -> 4: -13.2 %)        interest 288,000 / 120,000,000 = 0.24 %   (0.23 -> 0.24: +4.3 %)
  // fuel 1,080,000 / 36,000 L = 30 AMD/L (34.26 -> 30: -12.4 %)          marketing 1 % (2.46 -> 1: -59.3 %: waits)
  assert.deepEqual(run.applied.sort(), ["finance", "fuel", "office", "payroll"]);
  assert.deepEqual(run.pending, ["marketing"]);
  assert.equal(run.outcome.maintenance.action, "frozen");
  assert.equal(run.outcome.maintenance.measured, 6.67);
  for (const id of ["payroll_tax", "ecology_fee", "vehicle_dep"]) assert.equal(run.outcome[id].action, "manual", id);

  invalidateCostModelCache();
  assert.equal(await itemValue("payroll"), 9.5);
  assert.equal(await itemValue("office"), 4);
  assert.equal(await itemValue("finance"), 0.24);
  assert.equal(await itemValue("fuel"), 30);
  assert.equal(await itemValue("marketing"), 2.46, "more than 25 %: not applied");
  assert.equal(await itemValue("maintenance"), 6.57, "frozen: not changed");
  assert.equal(await itemValue("payroll_tax"), 1.43, "not mapped: as typed");
  const { rows: [settings] } = await pool.query("SELECT cost_model_version FROM app_settings WHERE id = 1");
  assert.equal(settings.cost_model_version, versionBefore + 1, "one version for the whole run (one writer)");

  // history: one row per applied item, by nobody (the job), source "ledger", with the months it measured
  const log = (await ownLog()).filter((l) => l.source === "ledger");
  assert.deepEqual(log.map((l) => l.key).sort(), ["items.finance", "items.fuel", "items.office", "items.payroll"]);
  for (const l of log) {
    assert.equal(l.changed_by, null);
    assert.equal(l.version, versionBefore + 1);
    assert.match(l.note, /2030-01 – 2030-12/);
  }
  assert.equal(log.find((l) => l.key === "items.payroll").old_value.value, 8.22);
  assert.equal(log.find((l) => l.key === "items.payroll").new_value.value, 9.5);

  // the run's record: the breakdown says where each month's commission came from
  const { rows: [r] } = await pool.query("SELECT * FROM cost_overhead_runs WHERE id = $1", [run.run_id]);
  assert.equal(r.trigger, "schedule");
  assert.equal(r.run_by, null);
  assert.equal(r.measured.payroll.spend_amd, 14400000);
  assert.equal(r.measured.payroll.commission_amd, 3000000);
  assert.deepEqual(r.measured.payroll.commission_months, { payroll: 6, rates: 6 });
  assert.equal(r.breakdown.commission_by_month["2030-01"].source, "rates");
  assert.equal(r.breakdown.commission_by_month["2030-01"].amd, 400000);
  assert.equal(r.breakdown.commission_by_month["2030-07"].source, "payroll");
  assert.equal(r.breakdown.commission_by_month["2030-07"].amd, 100000);
  assert.equal(r.measured.office.spend_amd, 4800000, "the subcategory counts; the owner's money, financing, and everything below them do not");
  assert.equal(r.measured.fuel.spend_amd, 1080000, "money in is not a cost");
  assert.equal(r.measured.marketing.categories[0].category, "B5 test marketing and ads", "a renamed category is found by its old name");
  assert.deepEqual(r.breakdown.totals, { sales_amd: 120000000, liters: 36000, months_with_sales: 12, months_with_ledger: 12 });

  // the proposal waits
  const { rows: props } = await pool.query("SELECT item_id, old_value::float8 AS old_value, new_value::float8 AS new_value, status FROM cost_overhead_proposals WHERE run_id = $1", [run.run_id]);
  assert.deepEqual(props, [{ item_id: "marketing", old_value: 2.46, new_value: 1, status: "pending" }]);

  // admin, CEO and accountant are told; nobody else
  const { rows: told } = await pool.query("SELECT DISTINCT u.role FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.type = 'cost_overhead'");
  assert.deepEqual(told.map((x) => x.role).sort(), ["accountant", "admin", "ceo"]);
  const { rows: [note] } = await pool.query("SELECT title, body, url FROM notifications WHERE type = 'cost_overhead' AND user_id = $1", [users.accountant.id]);
  assert.match(note.title, /2030-01 – 2030-12/);
  assert.match(note.body, /Մարքեթինգ/);
  assert.equal(note.url, "/#/settings?section=cost-model");

  // the same window again (another hour, another server copy): nothing new
  const again = await runOverheadMeasurement({ trigger: "schedule", today: "2031-01-02" });
  assert.equal(again.skipped, true);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cost_overhead_runs WHERE trigger = 'schedule'")).rows[0].n, 1);

  // "last changed by": the measurement (the cash ledger, no person), not a later freeze and unfreeze
  assert.equal((await apiRequest(`${URL_}/overhead/items/finance/freeze`, { method: "PUT", cookie: cookies.admin, body: { frozen: true } })).status, 200);
  assert.equal((await apiRequest(`${URL_}/overhead/items/finance/freeze`, { method: "PUT", cookie: cookies.admin, body: { frozen: false } })).status, 200);
  const info = await apiRequest(URL_, { cookie: cookies.accountant });
  assert.equal(info.data.changed_by_name, null);
  assert.equal(info.data.changed_source, "ledger");
});

test("the job runs on the 1st from 10:00 Yerevan, catches up until the 3rd, retries until the 7th, and never later in the month", async () => {
  // Yerevan is UTC+4
  const at = (iso) => overheadDueAt(new Date(iso));
  assert.equal(at("2027-01-01T06:30:00Z"), "2027-01-01", "the 1st at 10:30: runs");
  assert.equal(at("2027-01-01T05:59:00Z"), null, "the 1st at 09:59: too early");
  assert.equal(at("2027-01-02T20:00:00Z"), "2027-01-03", "the 3rd at 00:00: catches up");
  assert.equal(at("2027-01-03T19:30:00Z"), "2027-01-03", "the 3rd at 23:30: runs");
  assert.equal(at("2027-01-03T20:30:00Z"), null, "the 4th at 00:30: does not");
  assert.equal(at("2027-01-04T06:30:00Z"), "2027-01-04", "the 4th at 10:30: a retry of a run that waited (the run decides)");
  assert.equal(at("2027-01-07T19:59:00Z"), "2027-01-07", "the 7th at 23:59: the last retry");
  assert.equal(at("2027-01-08T06:30:00Z"), null, "the 8th: never");
  assert.equal(at("2026-12-19T08:00:00Z"), null, "the 19th: nothing");
  // the job hands the due day to the run, and nothing when it is not due
  const calls = [];
  const fake = async (args) => (calls.push(args), { ok: true });
  assert.deepEqual(await checkMonthlyOverhead(new Date("2027-01-01T06:30:00Z"), fake), { ok: true });
  assert.deepEqual(await checkMonthlyOverhead(new Date("2027-01-03T19:30:00Z"), fake), { ok: true });
  assert.equal(await checkMonthlyOverhead(new Date("2027-01-03T20:30:00Z"), fake), null);
  assert.equal(await checkMonthlyOverhead(new Date("2027-01-01T04:00:00Z"), fake), null);
  assert.deepEqual(calls, [{ trigger: "schedule", today: "2027-01-01" }, { trigger: "schedule", today: "2027-01-03" }]);
});

test("a pending proposal is confirmed by the accountant (applied, logged by the person) and cannot be decided twice", async () => {
  const status = await apiRequest(`${URL_}/overhead`, { cookie: cookies.accountant });
  assert.equal(status.status, 200);
  const prop = status.data.pending.find((p) => p.item_id === "marketing");
  assert.ok(prop);
  assert.equal(status.data.rules.find((r) => r.item_id === "maintenance").frozen, true);
  assert.equal(status.data.last_run.breakdown.spend_by_month, undefined, "the month-by-month spend stays in the record");

  const ok = await apiRequest(`${URL_}/overhead/proposals/${prop.id}/confirm`, { method: "POST", cookie: cookies.accountant });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  invalidateCostModelCache();
  assert.equal(await itemValue("marketing"), 1);
  const row = (await ownLog()).filter((l) => l.source === "ledger_confirmed");
  assert.equal(row.length, 1);
  assert.equal(row[0].key, "items.marketing");
  assert.equal(row[0].changed_by, users.accountant.id);
  assert.equal(ok.data.pending.length, 0);

  const twice = await apiRequest(`${URL_}/overhead/proposals/${prop.id}/confirm`, { method: "POST", cookie: cookies.ceo });
  assert.equal(twice.status, 409);
  assert.equal(twice.data.code, "proposal_closed");
  assert.equal((await apiRequest(`${URL_}/overhead/proposals/${prop.id}/reject`, { method: "POST", cookie: cookies.admin })).status, 409);
  assert.equal((await apiRequest(`${URL_}/overhead/proposals/999999/confirm`, { method: "POST", cookie: cookies.admin })).status, 404);
});

test("a rejected proposal changes nothing; a frozen item is measured but never changed by the next run", async () => {
  // more marketing spend in 2030: 1,200,000 + 600,000 = 1,800,000 -> 1.5 % (1 -> 1.5: +50 %: waits); office frozen by the admin
  await pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, origin) VALUES ('2030-06-20', -600000, -600000, $1, 'manual')", [await cat("b5 test marketing and ads")]);
  await pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, origin) VALUES ('2030-06-20', -2400000, -2400000, $1, 'manual')", [await cat("office")]);
  const fr = await apiRequest(`${URL_}/overhead/items/office/freeze`, { method: "PUT", cookie: cookies.admin, body: { frozen: true } });
  assert.equal(fr.status, 200);
  const freezeLog = (await ownLog()).filter((l) => l.key === "freeze.office");
  assert.equal(freezeLog.length, 1);
  assert.equal(freezeLog[0].source, "freeze");
  assert.equal(freezeLog[0].new_value, true);
  assert.equal(freezeLog[0].changed_by, users.admin.id);

  const run = await runOverheadMeasurement({ trigger: "manual", userId: users.ceo.id, today: TODAY });
  assert.deepEqual(run.pending, ["marketing"]);
  assert.equal(run.outcome.office.action, "frozen");
  assert.equal(run.outcome.office.measured, 6, "measured: (4,800,000 + 2,400,000) / 120,000,000 = 6 %, shown, not applied");
  invalidateCostModelCache();
  assert.equal(await itemValue("office"), 4);
  // "Recalculate now" by the CEO: the CEO is not told about their own run, the others are
  const { rows: told } = await pool.query("SELECT u.role FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.type = 'cost_overhead' ORDER BY n.id DESC LIMIT 2");
  assert.deepEqual(told.map((x) => x.role).sort(), ["accountant", "admin"]);

  const status = await overheadStatus();
  const prop = status.pending.find((p) => p.item_id === "marketing");
  const rej = await apiRequest(`${URL_}/overhead/proposals/${prop.id}/reject`, { method: "POST", cookie: cookies.ceo });
  assert.equal(rej.status, 200);
  invalidateCostModelCache();
  assert.equal(await itemValue("marketing"), 1, "rejected: the value stays");
  const { rows: [p] } = await pool.query("SELECT status, decided_by FROM cost_overhead_proposals WHERE id = $1", [prop.id]);
  assert.deepEqual(p, { status: "rejected", decided_by: users.ceo.id });

  // the same value for the same window is not proposed again ("Recalculate now" or the job); another value is
  const again = await runOverheadMeasurement({ trigger: "manual", userId: users.admin.id, today: TODAY, notify: false });
  assert.equal(again.outcome.marketing.action, "rejected");
  assert.equal(again.outcome.marketing.measured, 1.5);
  assert.deepEqual(again.pending, []);
  assert.equal((await overheadStatus()).pending.filter((x) => x.item_id === "marketing").length, 0);
  invalidateCostModelCache();
  assert.equal(await itemValue("marketing"), 1);
  await pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, origin) VALUES ('2030-07-20', -600000, -600000, $1, 'manual')", [await cat("b5 test marketing and ads")]);
  const other = await runOverheadMeasurement({ trigger: "manual", userId: users.admin.id, today: TODAY, notify: false });
  assert.equal(other.outcome.marketing.measured, 2, "(1,800,000 + 600,000) / 120,000,000 = 2 %: a new value");
  assert.deepEqual(other.pending, ["marketing"]);
  const newer = (await overheadStatus()).pending.find((x) => x.item_id === "marketing");
  assert.equal((await apiRequest(`${URL_}/overhead/proposals/${newer.id}/reject`, { method: "POST", cookie: cookies.ceo })).status, 200);

  // unfreezing hands office back to the ledger (logged)
  const un = await apiRequest(`${URL_}/overhead/items/office/freeze`, { method: "PUT", cookie: cookies.accountant, body: { frozen: false } });
  assert.equal(un.status, 200);
  assert.equal(un.data.rules.find((r) => r.item_id === "office").frozen, false);
  assert.equal((await ownLog()).filter((l) => l.key === "freeze.office").length, 2);
  // an item that is not measured cannot be frozen; a bad value is refused
  assert.equal((await apiRequest(`${URL_}/overhead/items/payroll_tax/freeze`, { method: "PUT", cookie: cookies.admin, body: { frozen: true } })).status, 400);
  assert.equal((await apiRequest(`${URL_}/overhead/items/nope/freeze`, { method: "PUT", cookie: cookies.admin, body: { frozen: true } })).status, 404);
  assert.equal((await apiRequest(`${URL_}/overhead/items/office/freeze`, { method: "PUT", cookie: cookies.admin, body: { frozen: "yes" } })).status, 400);
});

test("a value typed by hand (the old phone's save, unchanged) freezes that measured item; a stale version is still refused with 409", async () => {
  const info = await apiRequest(URL_, { cookie: cookies.accountant });
  assert.equal(info.status, 200);
  assert.ok(info.data.ledger.measured.includes("fuel"));
  assert.equal(info.data.ledger.frozen.includes("fuel"), false);
  // exactly what a 1.677.0 phone sends: { patch: { items: [the whole list] }, version }
  const items = info.data.model.items.map((i) => ({ id: i.id, kind: i.kind, value: i.id === "fuel" ? 33 : i.value, on: i.on !== false }));
  const save = await apiRequest(URL_, { method: "PUT", cookie: cookies.accountant, body: { patch: { items }, version: info.data.version } });
  assert.equal(save.status, 200, JSON.stringify(save.data));
  assert.deepEqual(save.data.frozen, ["fuel"]);
  assert.ok(save.data.ledger.frozen.includes("fuel"));
  const { rows: [rule] } = await pool.query("SELECT frozen, frozen_reason, frozen_by FROM cost_overhead_rules WHERE item_id = 'fuel'");
  assert.deepEqual(rule, { frozen: true, frozen_reason: "hand_edit", frozen_by: users.accountant.id });
  const hand = (await ownLog()).filter((l) => l.key === "freeze.fuel");
  assert.equal(hand.length, 1);
  assert.equal(hand[0].source, "hand_edit");

  // the next run keeps the typed number
  const run = await runOverheadMeasurement({ trigger: "manual", userId: users.admin.id, today: TODAY, notify: false });
  assert.equal(run.outcome.fuel.action, "frozen");
  assert.equal(run.outcome.fuel.measured, 30);
  invalidateCostModelCache();
  assert.equal(await itemValue("fuel"), 33);

  // switching an item off is not a new value: nothing is frozen
  const now = await apiRequest(URL_, { cookie: cookies.ceo });
  const off = now.data.model.items.map((i) => ({ id: i.id, kind: i.kind, value: i.value, on: i.id === "finance" ? false : i.on !== false }));
  const offSave = await apiRequest(URL_, { method: "PUT", cookie: cookies.ceo, body: { patch: { items: off }, version: now.data.version } });
  assert.equal(offSave.status, 200);
  assert.deepEqual(offSave.data.frozen, []);

  // somebody saved meanwhile (the ledger run above moved the version too): the old version is refused, nothing saved
  const stale = await apiRequest(URL_, { method: "PUT", cookie: cookies.admin, body: { patch: { customs: 6 }, version: info.data.version } });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, "cost_model_changed");
  // the older payload without a version is still accepted as before
  const noVersion = await apiRequest(URL_, { method: "PUT", cookie: cookies.admin, body: { patch: { customs: 5 } } });
  assert.equal(noVersion.status, 200);
});

test("dollar rows without a rate: counted nowhere, said in the breakdown, and the item waits for a person even within 25 %", async () => {
  // interest: + 24,000 in 2030 -> 312,000 / 120,000,000 = 0.26 % (0.24 -> 0.26: +8.3 %, would apply) and two dollar rows without a rate
  const interest = await cat("interest");
  await pool.query("INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, origin) VALUES ('2030-03-10', -24000, -24000, $1, 'manual')", [interest]);
  for (const d of ["2030-04-10", "2030-05-10"]) {
    await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, origin, fx_missing) VALUES ($1, -300, 'USD', 0, $2, 'manual', true)", [d, interest]);
  }
  // money IN without a rate is not a cost: not counted as a missing row either
  await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, origin, fx_missing) VALUES ('2030-05-11', 300, 'USD', 0, $1, 'manual', true)", [interest]);
  const run = await runOverheadMeasurement({ trigger: "manual", userId: users.admin.id, today: TODAY, notify: false });
  assert.equal(run.outcome.finance.measured, 0.26);
  assert.equal(run.outcome.finance.action, "pending");
  assert.equal(run.outcome.finance.why, "fx_missing");
  assert.ok(run.pending.includes("finance"));
  invalidateCostModelCache();
  assert.equal(await itemValue("finance"), 0.24, "not applied without a person");
  const { rows: [r] } = await pool.query("SELECT measured FROM cost_overhead_runs WHERE id = $1", [run.run_id]);
  assert.equal(r.measured.finance.fx_missing_rows, 2);
  assert.equal(r.measured.office.fx_missing_rows, 0);
  // tidy: the proposal is rejected (the later tests start from 0.24)
  const prop = (await overheadStatus()).pending.find((x) => x.item_id === "finance");
  assert.equal((await apiRequest(`${URL_}/overhead/proposals/${prop.id}/reject`, { method: "POST", cookie: cookies.accountant })).status, 200);
});

test("not enough data: a window without 12 months of ledger and sales changes nothing, is tried again, and says so once, on the 7th", async () => {
  // 2040: last month landed (a ledger row on the 28th, sales on the 28th), but only one month of data
  await entry("2040-12-28", await cat("office"), -1000);
  await pool.query(
    "INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, revenue_amd, sales_rep) VALUES ('B5T01', 'B5-2040-12', '2040-12-28', 'Castrol', 'B5 test oil', '4', 1, 1000, 'SM YVN')"
  );
  const notes = async () => (await pool.query("SELECT count(*)::int AS n FROM notifications WHERE type = 'cost_overhead' AND user_id = $1", [users.admin.id])).rows[0].n;
  const before = await getCostModel(pool).then((m) => m.items);
  const told = await notes();
  const run = await runOverheadMeasurement({ trigger: "schedule", today: "2041-01-02" });
  assert.equal(run.status, "not_enough_data");
  assert.deepEqual(run.applied, []);
  assert.deepEqual(run.pending, []);
  invalidateCostModelCache();
  assert.deepEqual((await getCostModel(pool)).items, before);
  const { rows: [r] } = await pool.query("SELECT status, note FROM cost_overhead_runs WHERE id = $1", [run.run_id]);
  assert.equal(r.status, "not_enough_data");
  assert.match(r.note, /ledger_months/);
  assert.equal(await notes(), told, "the 2nd: nobody told yet (it is tried again)");
  // the line of every measured item says so; it does not show a value from that run
  const status = await overheadStatus();
  assert.equal(status.last_run.status, "not_enough_data");

  assert.equal((await runOverheadMeasurement({ trigger: "schedule", today: "2041-01-02" })).reason, "tried_today", "once a day");
  const retry = await runOverheadMeasurement({ trigger: "schedule", today: "2041-01-07" });
  assert.equal(retry.status, "not_enough_data", "not blocked by the earlier run of the window");
  assert.equal(await notes(), told + 1, "the 7th, the last try: told once");
  const { rows: [n] } = await pool.query("SELECT body FROM notifications WHERE type = 'cost_overhead' AND user_id = $1 ORDER BY id DESC LIMIT 1", [users.admin.id]);
  assert.match(n.body, /բավարար չեն/);
  assert.equal((await runOverheadMeasurement({ trigger: "schedule", today: "2041-01-08" })).reason, "too_late");
});

test("waiting for last month: a scheduled run before the month's ledger and sales are in measures nothing, keeps the slot free, retries daily", async () => {
  const notes = async () => (await pool.query("SELECT count(*)::int AS n FROM notifications WHERE type = 'cost_overhead' AND user_id = $1", [users.ceo.id])).rows[0].n;
  const told = await notes();
  const versionBefore = (await pool.query("SELECT cost_model_version FROM app_settings WHERE id = 1")).rows[0].cost_model_version;
  // 2051: November and December in the ledger and sold, but December's month-end rows are not in (last ledger row on the 20th)
  for (const m of ["2051-11", "2051-12"]) {
    await entry(`${m}-20`, await cat("office"), -1000);
    await pool.query(
      "INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, revenue_amd, sales_rep) VALUES ('B5T01', $1, $2, 'Castrol', 'B5 test oil', '4', 1, 1000, 'SM YVN')",
      [`B5-${m}`, `${m}-20`]
    );
  }
  const first = await runOverheadMeasurement({ trigger: "schedule", today: "2052-01-01" });
  assert.equal(first.status, "waiting_for_data");
  assert.deepEqual(first.landed && { ledger: first.landed.ledger, sales: first.landed.sales }, { ledger: false, sales: false });
  assert.equal((await pool.query("SELECT cost_model_version FROM app_settings WHERE id = 1")).rows[0].cost_model_version, versionBefore, "nothing measured");
  assert.equal(await notes(), told, "not told on the 1st");
  assert.equal((await overheadStatus()).last_run.status, "waiting_for_data");
  // the 4th: a retry (the earlier run waited); the ledger came in, the sales did not
  await entry("2051-12-29", await cat("office"), -1000);
  const fourth = await runOverheadMeasurement({ trigger: "schedule", today: "2052-01-04" });
  assert.equal(fourth.status, "waiting_for_data");
  assert.deepEqual({ ledger: fourth.landed.ledger, sales: fourth.landed.sales }, { ledger: true, sales: false });
  // the 7th: still no sales: told once, that the data is missing
  const seventh = await runOverheadMeasurement({ trigger: "schedule", today: "2052-01-07" });
  assert.equal(seventh.status, "waiting_for_data");
  assert.equal(await notes(), told + 1);
  const { rows: [n] } = await pool.query("SELECT body FROM notifications WHERE type = 'cost_overhead' AND user_id = $1 ORDER BY id DESC LIMIT 1", [users.ceo.id]);
  assert.match(n.body, /2051-12/);
  const { rows } = await pool.query("SELECT status FROM cost_overhead_runs WHERE trigger = 'schedule' AND period_to = '2051-12-31' ORDER BY id");
  assert.deepEqual(rows.map((x) => x.status), ["waiting_for_data", "waiting_for_data", "waiting_for_data"], "none took the window's slot");
  // a window with no earlier run is not started after the 3rd
  assert.equal((await runOverheadMeasurement({ trigger: "schedule", today: "2053-01-05" })).reason, "too_late");
});

test("who may: admin, CEO and accountant read, freeze, decide and recalculate; every other role gets 403 and sees values only", async () => {
  const { rows: [{ id: pendingId }] } = await pool.query(
    "INSERT INTO cost_overhead_proposals (run_id, item_id, old_value, new_value) VALUES ((SELECT max(id) FROM cost_overhead_runs), 'payroll', 9.5, 20) RETURNING id"
  );
  for (const role of ROLES) {
    const editor = canEditCostModel(role);
    const read = await apiRequest(`${URL_}/overhead`, { cookie: cookies[role] });
    assert.equal(read.status, editor ? 200 : 403, `${role} GET overhead`);
    if (editor) continue;
    assert.equal((await apiRequest(`${URL_}/overhead/items/payroll/freeze`, { method: "PUT", cookie: cookies[role], body: { frozen: true } })).status, 403, `${role} freeze`);
    assert.equal((await apiRequest(`${URL_}/overhead/proposals/${pendingId}/confirm`, { method: "POST", cookie: cookies[role] })).status, 403, `${role} confirm`);
    assert.equal((await apiRequest(`${URL_}/overhead/proposals/${pendingId}/reject`, { method: "POST", cookie: cookies[role] })).status, 403, `${role} reject`);
    assert.equal((await apiRequest(`${URL_}/overhead/recalculate`, { method: "POST", cookie: cookies[role] })).status, 403, `${role} recalculate`);
    // a role that reads the cost model sees the values, not where they come from
    const model = await apiRequest(URL_, { cookie: cookies[role] });
    if (model.status === 200) assert.equal(model.data.ledger, undefined, `${role} sees no ledger flags`);
  }
  // nothing of the above changed anything
  const { rows: [p] } = await pool.query("SELECT status FROM cost_overhead_proposals WHERE id = $1", [pendingId]);
  assert.equal(p.status, "pending");
  assert.equal((await pool.query("SELECT frozen FROM cost_overhead_rules WHERE item_id = 'payroll'")).rows[0].frozen, false);
  // the editors may: the CEO rejects it, the accountant freezes and unfreezes, the admin recalculates (today's window: no data here)
  assert.equal((await apiRequest(`${URL_}/overhead/proposals/${pendingId}/reject`, { method: "POST", cookie: cookies.ceo })).status, 200);
  assert.equal((await apiRequest(`${URL_}/overhead/items/payroll/freeze`, { method: "PUT", cookie: cookies.accountant, body: { frozen: true } })).status, 200);
  assert.equal((await apiRequest(`${URL_}/overhead/items/payroll/freeze`, { method: "PUT", cookie: cookies.accountant, body: { frozen: false } })).status, 200);
  const recalc = await apiRequest(`${URL_}/overhead/recalculate`, { method: "POST", cookie: cookies.admin });
  assert.equal(recalc.status, 200, JSON.stringify(recalc.data));
  assert.ok(recalc.data.run.id);
  assert.equal(recalc.data.last_run.run_by_name, "Overhead admin");
});

test("a confirm and a freeze of the same item at the same time never deadlock: each answers 200 or 409, never 500", async () => {
  const runId = (await pool.query("SELECT max(id) AS id FROM cost_overhead_runs")).rows[0].id;
  for (let i = 0; i < 6; i += 1) {
    await pool.query("UPDATE cost_overhead_rules SET frozen = false, frozen_reason = NULL, frozen_by = NULL, frozen_at = NULL WHERE item_id = 'payroll'");
    await pool.query("UPDATE cost_overhead_proposals SET status = 'superseded' WHERE status = 'pending' AND item_id = 'payroll'");
    const current = await itemValue("payroll");
    const { rows: [{ id }] } = await pool.query(
      "INSERT INTO cost_overhead_proposals (run_id, item_id, old_value, new_value) VALUES ($1, 'payroll', $2, $3) RETURNING id",
      [runId, current, i % 2 ? 9.5 : 9.6]
    );
    const [confirm, freeze] = await Promise.all([
      apiRequest(`${URL_}/overhead/proposals/${id}/confirm`, { method: "POST", cookie: cookies.accountant }),
      apiRequest(`${URL_}/overhead/items/payroll/freeze`, { method: "PUT", cookie: cookies.ceo, body: { frozen: true } }),
    ]);
    assert.ok([200, 409].includes(confirm.status), `confirm ${confirm.status} ${JSON.stringify(confirm.data)}`);
    assert.equal(freeze.status, 200, `freeze ${freeze.status} ${JSON.stringify(freeze.data)}`);
    const { rows: [p] } = await pool.query("SELECT status FROM cost_overhead_proposals WHERE id = $1", [id]);
    // either the confirm came first (confirmed, then frozen) or the freeze did (the proposal closed, the confirm refused)
    assert.equal(p.status, confirm.status === 200 ? "confirmed" : "superseded");
    invalidateCostModelCache();
  }
  await pool.query("UPDATE cost_overhead_rules SET frozen = false, frozen_reason = NULL, frozen_by = NULL, frozen_at = NULL WHERE item_id = 'payroll'");
});
