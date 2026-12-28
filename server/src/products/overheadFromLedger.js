// Overhead items recalculated every month from the cash ledger; admin, CEO and accountant can freeze them (owner, 2026-12-19;
// docs/data-simplification-plan.md step B5, migration 256). The maths and the rules: overheadMeasure.js (pure). Mapping and freeze:
// overheadState.js. The values are written ONLY through costModelStore.js setCostModel (version bump, history, read cache) -- one writer.
//
// The run (runOverheadMeasurement), on the 1st of every month (job "cost-overhead-ledger", from 10:00 Yerevan, caught up until the 3rd;
// not before last month's ledger and sales are in, retried daily until the 7th) and on "Recalculate now":
//   1. measure every mapped item over the last 12 full months (overheadMeasure.js windowFor / measureOverhead);
//   2. inside ONE transaction with the cost model locked: decide per item (decideItems) against the CURRENT values and freeze state,
//      apply the items within 25 % (cost_model_log source "ledger", user null for the job), record the run (cost_overhead_runs) and a
//      pending proposal per item that moved more than 25 % or has dollar rows without a rate (cost_overhead_proposals); a value
//      rejected for the same item and window is not proposed again;
//   3. tell admin, CEO and accountant (notification "cost_overhead").
// A proposal is confirmed (applied, source "ledger_confirmed", by the person) or rejected in Settings > Finance > Cost model.
import { pool } from "../db/pool.js";
import { notifyUser } from "../shared/notifications.js";
import { refreshChannelRules } from "../shared/salesChannelRules.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { excelStopped } from "../erp/excelStopped.js";
import { appSaleLines, byMonth } from "../reports/appSaleLines.js";
import { commissionSegmentsOf, commissionSpans, monthBounds, onPayrollOf } from "../money/payroll.js";
import { rulesOf, ruleOn, ruleFieldsOf } from "../money/payRules.js";
import { categoryNames } from "../money/cashCategoryNames.js";
import { getCostModel, setCostModel } from "./costModelStore.js";
import { commissionByMonth, decideItems, measureOverhead, rejectedKey, windowFor } from "./overheadMeasure.js";
import { OverheadError, isMapped, lockCostModelRow, overheadRules } from "./overheadState.js";

export const NOTIFY_ROLES = Object.freeze(["admin", "ceo", "accountant"]);
const RUN_LOCK = 72560256; // pg advisory lock: one measurement at a time (the job and a "Recalculate now" never run side by side)
const SEND_HOUR = 10;
const LAST_DAY = 3; // a server that was down on the 1st catches up until the 3rd
const LAST_RETRY_DAY = 7; // a run that waited for last month's data (or had too little) is tried again daily until the 7th, never later

// ---- loaders --------------------------------------------------------------------------------------------------------------------------

/** The rule's category names -> [{ name, id | null }]: a current category of that name, else the category an old name was moved to. */
export async function resolveCategories(rules, db = pool) {
  const names = [...new Set([...rules.values()].flatMap((r) => r.categories ?? []).map((n) => String(n).toLowerCase()))];
  const { rows } = names.length
    ? await db.query(
        `SELECT n.name, COALESCE(c.id, a.category_id) AS id, COALESCE(c.name, ac.name) AS category
           FROM unnest($1::text[]) AS n(name)
           LEFT JOIN cash_categories c ON lower(c.name) = n.name
           LEFT JOIN cash_category_aliases a ON c.id IS NULL AND a.name = n.name
           LEFT JOIN cash_categories ac ON ac.id = a.category_id`,
        [names]
      )
    : { rows: [] };
  const byName = new Map(rows.map((r) => [r.name, r]));
  const out = new Map();
  for (const [id, rule] of rules) {
    out.set(id, (rule.categories ?? []).map((n) => {
      const r = byName.get(String(n).toLowerCase());
      return { name: String(n).toLowerCase(), id: r?.id ?? null, category: r?.category ?? null };
    }));
  }
  return out;
}

// The categories of each item: the mapped ones and every subcategory below them. The walk never goes below a category that is never a
// cost -- internal transfers, the owner's money, financing (a loan's principal) -- so nothing under one of those counts, however deep.
// A financing category counts only when it is mapped by its own name (depth 0), as "interest" is; its own subcategories never do.
// $1 / $2: the (item, category id) pairs.
const ITEM_CATEGORIES = `
  WITH RECURSIVE tree AS (
    SELECT r.item_id, c.id, c.kind, c.section, 0 AS depth
      FROM unnest($1::text[], $2::int[]) AS r(item_id, category_id) JOIN cash_categories c ON c.id = r.category_id
    UNION
    SELECT t.item_id, c.id, c.kind, c.section, t.depth + 1
      FROM tree t JOIN cash_categories c ON c.parent_id = t.id
     WHERE t.depth < 10 AND t.kind NOT IN ('internal', 'owner') AND t.section NOT IN ('internal', 'owner', 'financing')
  ), cats AS (
    SELECT DISTINCT item_id, id FROM tree
     WHERE kind NOT IN ('internal', 'owner') AND section NOT IN ('internal', 'owner') AND (section <> 'financing' OR depth = 0)
  )`;

const categoryPairs = (resolved) => [...resolved].flatMap(([item, names]) => names.filter((n) => n.id != null).map((n) => [item, n.id]));

/**
 * Money out per item per month: { itemId: { "YYYY-MM": amd } }. A mapped category counts with every subcategory below it (ITEM_CATEGORIES:
 * never internal transfers, the owner's money or a loan's principal). Expenses only (amount_amd < 0), in AMD.
 */
export async function spendByItem(resolved, { from, to }, db = pool) {
  const pairs = categoryPairs(resolved);
  if (!pairs.length) return {};
  const { rows } = await db.query(
    `${ITEM_CATEGORIES}
     SELECT k.item_id, to_char(e.entry_date, 'YYYY-MM') AS month, -SUM(e.amount_amd)::float8 AS amd
       FROM cats k JOIN cash_entries e ON e.category_id = k.id
      WHERE e.entry_date BETWEEN $3 AND $4 AND e.amount_amd < 0
      GROUP BY 1, 2`,
    [pairs.map((p) => p[0]), pairs.map((p) => p[1]), from, to]
  );
  const out = {};
  for (const r of rows) (out[r.item_id] ??= {})[r.month] = r.amd;
  return out;
}

/**
 * Money-out dollar rows of each item's categories that have no rate (cash_entries.fx_missing): they are stored at 0 AMD until the accountant
 * types a rate on the Cashflow screen, so the spend above misses them. { itemId: rows }. Such an item is never applied without a person.
 */
export async function fxMissingByItem(resolved, { from, to }, db = pool) {
  const pairs = categoryPairs(resolved);
  if (!pairs.length) return {};
  const { rows } = await db.query(
    `${ITEM_CATEGORIES}
     SELECT k.item_id, COUNT(*)::int AS n
       FROM cats k JOIN cash_entries e ON e.category_id = k.id
      WHERE e.entry_date BETWEEN $3 AND $4 AND e.fx_missing AND e.amount < 0
      GROUP BY 1`,
    [pairs.map((p) => p[0]), pairs.map((p) => p[1]), from, to]
  );
  return Object.fromEntries(rows.map((r) => [r.item_id, r.n]));
}

/**
 * Has last month (the window's last) landed? A scheduled run must not measure a month whose data is not in yet:
 *   ledger: at least one cash_entries row on or after the month's 25th (the accountant's month-end rows came in);
 *   sales:  an Excel order line dated in the month's last 4 days or later, or an Excel sync that ran after the month ended (Yerevan).
 *           Once the Excel stopped (plan X5b) the app is the only source of sales and holds them as they are delivered: landed, no Excel
 *           line or sync is waited for (the 1 Jan run after the 11 Dec stop would otherwise wait until the 7th and give up).
 * -> { ok, ledger, sales, ledger_last, sales_last, synced_at, excel_stopped }
 */
export async function monthLanded({ to }, db = pool) {
  const from25 = `${to.slice(0, 7)}-25`;
  const { rows: [r] } = await db.query(
    `SELECT (SELECT max(entry_date)::text FROM cash_entries WHERE entry_date >= $1) AS ledger_last,
            (SELECT max(order_date)::text FROM erp_order_lines WHERE order_date >= $2::date - 3) AS sales_last,
            (SELECT max(at) FROM erp_sync_runs WHERE at >= (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan')) AS synced_at`,
    [from25, to]
  );
  const stopped = !!(await excelStopped(db));
  const ledger = r.ledger_last != null;
  const sales = stopped || r.sales_last != null || r.synced_at != null;
  return { ok: ledger && sales, ledger, sales, ledger_last: r.ledger_last, sales_last: r.sales_last, synced_at: r.synced_at, excel_stopped: stopped };
}

/**
 * Sales and litres per month, exactly as the Sales report counts them (reports/routes/sales.js): every Excel order line
 * (erp_order_lines) by its order date, revenue_amd (VAT-inclusive selling prices) and qty x line_liters(size_l) (migration 255).
 * Once the Excel stopped (plan X5b): + the app's recorded sales the Excel does not hold, on the delivery day (reports/recordedSales.js);
 * `app` = appSaleLines' answer for the window when the caller already has it.
 */
export async function salesByMonth({ from, to }, db = pool, app) {
  const { rows } = await db.query(
    `SELECT to_char(order_date, 'YYYY-MM') AS month, COALESCE(SUM(revenue_amd), 0)::float8 AS sales, COALESCE(SUM(qty * line_liters(size_l)), 0)::float8 AS liters
       FROM erp_order_lines WHERE order_date BETWEEN $1 AND $2 GROUP BY 1`,
    [from, to]
  );
  const a = app === undefined ? await appSaleLines({ from, to }, db, { withLines: false }) : app;
  const sales = Object.fromEntries(rows.map((r) => [r.month, r.sales]));
  const liters = Object.fromEntries(rows.map((r) => [r.month, r.liters]));
  for (const [month, m] of Object.entries(byMonth(a?.orders ?? []))) {
    sales[month] = (sales[month] ?? 0) + m.amount;
    liters[month] = (liters[month] ?? 0) + m.liters;
  }
  return { sales, liters };
}

/** Months of the window with at least one ledger row (any category). */
export async function ledgerMonths({ from, to }, db = pool) {
  const { rows } = await db.query("SELECT DISTINCT to_char(entry_date, 'YYYY-MM') AS month FROM cash_entries WHERE entry_date BETWEEN $1 AND $2", [from, to]);
  return rows.map((r) => r.month);
}

/**
 * The month's sales by direction (the line's Sales Rep column, else the customer's channel), for the commission at the model's rates.
 * Once the Excel stopped (plan X5b): + the app's recorded sales, by the customer's channel on the delivery day (reports/appSaleLines.js).
 */
export async function salesByChannel({ from, to }, db = pool, app) {
  const { rows } = await db.query(
    `SELECT to_char(l.order_date, 'YYYY-MM') AS month, COALESCE(NULLIF(trim(l.sales_rep), ''), c.sales_channel, '') AS channel, SUM(l.revenue_amd)::float8 AS amd
       FROM erp_order_lines l LEFT JOIN customers c ON c.erp_customer_id = l.erp_customer_id
      WHERE l.order_date BETWEEN $1 AND $2 GROUP BY 1, 2`,
    [from, to]
  );
  const a = app === undefined ? await appSaleLines({ from, to }, db, { withLines: false }) : app;
  const out = {};
  for (const r of rows) (out[r.month] ??= []).push({ channel: r.channel, amd: r.amd });
  for (const o of a?.orders ?? []) (out[o.date.slice(0, 7)] ??= []).push({ channel: o.channel ?? "", amd: o.amount });
  return out;
}

/**
 * The commission the app's Payroll pays per month (money/payroll.js: % x collected or sales of the person's directions, the rule of each
 * day), only for the months where the app holds one: at least one person on that month's payroll with a % rule. { "YYYY-MM": amd }.
 */
export async function payrollCommission(months, db = pool) {
  const { rows: staff } = await db.query(
    `SELECT id, user_id, active, start_date::text AS start_date, end_date::text AS end_date, commission_basis, commission_pct::float8 AS commission_pct,
            commission_all_channels, commission_excluded, fixed_salary_amd::float8 AS fixed_salary_amd FROM staff_members`
  );
  if (!staff.length) return {};
  const rules = await rulesOf(staff.map((s) => s.id), db);
  const out = {};
  for (const month of months) {
    const end = monthBounds(month).end;
    let total = 0;
    let held = false;
    for (const s0 of staff) {
      if (!onPayrollOf(s0, month)) continue;
      const own = rules.get(s0.id) ?? [];
      const s = own.length ? { ...s0, ...ruleFieldsOf(ruleOn(own, end)) } : s0;
      if (!commissionSpans(s, month, own.length ? own : null).some((g) => g.basis && g.basis !== "none")) continue;
      held = true;
      const segs = await commissionSegmentsOf(s, month, own.length ? own : null, db);
      // as computeMonthPay: the parts at their own % added exactly, rounded once per person
      total += Math.round(segs.filter((g) => g.basis && g.basis !== "none").reduce((sum, g) => sum + ((Number(g.base) || 0) * (Number(g.pct) || 0)) / 100, 0));
    }
    if (held) out[month] = total;
  }
  return out;
}

/**
 * Everything one measurement needs, read from ONE database snapshot: an ERP sync that commits during the measurement (it replaces
 * erp_order_lines) must not mix sales from before it with commission or spend from after it (Codex review on PR #793). Given a pool,
 * the reads run on one client inside a REPEATABLE READ READ ONLY transaction; given a client, the caller owns the snapshot.
 */
export async function measureFromLedger({ today = yerevanToday(), db = pool } = {}) {
  if (db !== pool) return measureInSnapshot(today, db);
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // TRUNCATE is not MVCC-safe: the ERP sync empties and reloads erp_order_lines, and a snapshot taken before that TRUNCATE reads the
    // table as empty. Locking it BEFORE the first query (which takes the snapshot) makes the sync's TRUNCATE wait for this measurement
    // (Codex review on PR #794; PostgreSQL docs, LOCK). The other tables the sync truncates are not read here.
    await client.query("LOCK TABLE erp_order_lines IN ACCESS SHARE MODE");
    const out = await measureInSnapshot(today, client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function measureInSnapshot(today, db) {
  const window = windowFor(today);
  const model = await getCostModel(db);
  const rules = await overheadRules(db);
  const resolved = await resolveCategories(rules, db);
  const needsCommission = [...rules.values()].some((r) => r.subtract_commission && isMapped(r));
  await refreshChannelRules(db).catch(() => {}); // the directions' commission kinds for the rates (a failure keeps the last copy)
  const app = await appSaleLines(window, db, { withLines: false }); // once for both: the same snapshot, one read of the app's sales
  // one after another: a pg client runs one query at a time (several at once on one client is deprecated in pg 9)
  const spend = await spendByItem(resolved, window, db);
  const fxMissing = await fxMissingByItem(resolved, window, db);
  const { sales, liters } = await salesByMonth(window, db, app);
  const months = await ledgerMonths(window, db);
  const payroll = needsCommission ? await payrollCommission(window.months, db) : {};
  const byChannel = needsCommission ? await salesByChannel(window, db, app) : {};
  const commission = needsCommission ? commissionByMonth(window.months, { payroll, salesByChannel: byChannel, model }) : {};
  const measurement = measureOverhead({ months: window.months, items: model.items, rules, resolved, spend, sales, liters, ledgerMonths: months, commission, fxMissing });
  return { window, measurement, commission, sales, liters, spend };
}

// ---- the run ----------------------------------------------------------------------------------------------------------------------------

const itemsPatch = (items, values) =>
  items.map((i) => ({ id: i.id, ...(i.custom ? { label: i.label } : {}), kind: i.kind, value: Object.hasOwn(values, i.id) ? values[i.id] : i.value, on: i.on !== false }));

const periodText = (w) => `${w.months[0]} – ${w.months[w.months.length - 1]}`;

async function withRunLock(fn) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS ok", [RUN_LOCK]);
    if (!rows[0].ok) throw new OverheadError("A recalculation is already running. Try again in a minute.", 409, "overhead_busy");
    try {
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [RUN_LOCK]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

const dayOf = (today) => Number(String(today).slice(8, 10));

// the values a person rejected for this window: never proposed or applied again for it (another value may be)
async function rejectedFor(window, db) {
  const { rows } = await db.query(
    `SELECT p.item_id, p.new_value::float8 AS value FROM cost_overhead_proposals p JOIN cost_overhead_runs r ON r.id = p.run_id
      WHERE p.status = 'rejected' AND r.period_to = $1`,
    [window.to]
  );
  return new Set(rows.map((r) => rejectedKey(r.item_id, r.value)));
}

/**
 * Measures and applies. trigger: "schedule" | "manual"; userId: who pressed "Recalculate now" (null for the job).
 * Returns { run_id, status, outcome, applied, pending, skipped? }.
 * A scheduled run: once per window when it measured ("done"); not before last month's data is in (monthLanded: else "waiting_for_data",
 * nothing measured); a "waiting_for_data" or "not_enough_data" run is tried again the next day until the 7th (from the 4th only as such a
 * retry). The editors are told once: when the run measured, or on the 7th when the data is still missing.
 */
export async function runOverheadMeasurement({ trigger = "manual", userId = null, today = yerevanToday(), notify = true } = {}) {
  return withRunLock(async () => {
    const window = windowFor(today);
    const day = dayOf(today);
    if (trigger === "schedule") {
      const { rows: earlier } = await pool.query(
        `SELECT id, status, run_on::text AS ran_on FROM cost_overhead_runs
          WHERE trigger = 'schedule' AND period_to = $1 ORDER BY id DESC`,
        [window.to]
      );
      const done = earlier.find((r) => r.status === "done");
      if (done) return { skipped: true, run_id: Number(done.id) };
      if (earlier.some((r) => r.ran_on === today)) return { skipped: true, run_id: Number(earlier[0].id), reason: "tried_today" };
      if (day > LAST_RETRY_DAY || (day > LAST_DAY && !earlier.length)) return { skipped: true, run_id: null, reason: "too_late" };
    }
    const lastTry = trigger === "schedule" && day >= LAST_RETRY_DAY;
    if (trigger === "schedule") {
      const landed = await monthLanded(window);
      if (!landed.ok) {
        const { rows } = await pool.query(
          `INSERT INTO cost_overhead_runs (period_from, period_to, trigger, run_by, status, breakdown, note, run_on)
           VALUES ($1, $2, 'schedule', NULL, 'waiting_for_data', $3::jsonb, $4, $5) RETURNING id`,
          [window.from, window.to, JSON.stringify({ months: window.months, landed }), `Waiting for ${window.months[11]}: ${[!landed.ledger && "cash ledger", !landed.sales && "sales"].filter(Boolean).join(", ")}`, today]
        );
        const result = { run_id: Number(rows[0].id), status: "waiting_for_data", window, outcome: {}, applied: [], pending: [], landed };
        if (notify && lastTry) await notifyRun(result, { trigger, userId }).catch((err) => console.error("cost overhead: notification not sent:", err.message));
        return result;
      }
    }
    const { measurement, commission, sales, liters, spend } = await measureFromLedger({ today });
    let outcome = {};
    const res = await setCostModel(
      async (before, client) => {
        // the CURRENT values and freeze state, with the model locked: an edit or a freeze made since the measurement counts
        const rules = await overheadRules(client, { forUpdate: true });
        outcome = decideItems({ items: before.items, rules, measurement, rejected: await rejectedFor(window, client) });
        const values = Object.fromEntries(Object.entries(outcome).filter(([, o]) => o.action === "apply").map(([id, o]) => [id, o.measured]));
        return Object.keys(values).length ? { items: itemsPatch(before.items, values) } : {};
      },
      {
        userId,
        source: "ledger",
        note: `Measured from the cash ledger, ${periodText(window)}`,
        inTransaction: async (client) => {
          const status = measurement.enough ? "done" : "not_enough_data";
          const breakdown = {
            months: window.months,
            totals: measurement.totals,
            reasons: measurement.reasons,
            sales_by_month: sales,
            liters_by_month: liters,
            commission_by_month: commission,
            spend_by_month: spend,
          };
          const { rows } = await client.query(
            `INSERT INTO cost_overhead_runs (period_from, period_to, trigger, run_by, status, measured, breakdown, outcome, note, run_on)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10) RETURNING id`,
            [window.from, window.to, trigger, userId, status, JSON.stringify(measurement.items), JSON.stringify(breakdown), JSON.stringify(outcome), measurement.enough ? null : `Not enough data: ${measurement.reasons.join(", ")}`, today]
          );
          const runId = Number(rows[0].id);
          // the newest measurement decides: an older pending proposal is closed, a new one opened for each item that waits
          // (the rules are locked above; the proposals after them: lockCostModelRow's order)
          const measuredIds = Object.entries(outcome).filter(([, o]) => o.action !== "manual" && o.action !== "not_enough_data").map(([id]) => id);
          if (measuredIds.length) {
            await client.query("UPDATE cost_overhead_proposals SET status = 'superseded', decided_at = now() WHERE status = 'pending' AND item_id = ANY($1::text[])", [measuredIds]);
          }
          const pending = Object.entries(outcome).filter(([, o]) => o.action === "pending");
          for (const [id, o] of pending) {
            await client.query("INSERT INTO cost_overhead_proposals (run_id, item_id, old_value, new_value) VALUES ($1, $2, $3, $4)", [runId, id, o.current, o.measured]);
          }
          return { runId, status };
        },
      }
    );
    const applied = Object.entries(outcome).filter(([, o]) => o.action === "apply").map(([id]) => id);
    const pending = Object.entries(outcome).filter(([, o]) => o.action === "pending").map(([id]) => id);
    const result = { run_id: res.extra.runId, status: res.extra.status, window, outcome, applied, pending, version: res.version };
    // a scheduled "not enough data" is tried again tomorrow: the editors hear of it once, on the last try
    const tell = notify && (trigger !== "schedule" || result.status === "done" || lastTry);
    if (tell) await notifyRun(result, { trigger, userId }).catch((err) => console.error("cost overhead: notification not sent:", err.message));
    return result;
  });
}

// ---- notification -----------------------------------------------------------------------------------------------------------------------
// Armenian, as the other company notifications (market report). The screen shows the details.
const ITEM_HY = {
  payroll: "Աշխատավարձ", payroll_tax: "Աշխատավարձի հարկեր", office: "Գրասենյակ", marketing: "Մարքեթինգ", ecology_fee: "Բնապահպանական վճար",
  finance: "Տոկոսներ և բանկ", fuel: "Վառելիք", maintenance: "Մեքենաների սպասարկում", vehicle_dep: "Մեքենաների մաշվածք",
};
export function notificationText({ status, window, outcome }) {
  const names = (action) => Object.entries(outcome).filter(([, o]) => o.action === action).map(([id]) => ITEM_HY[id] ?? id);
  const title = `Ինքնարժեքի մոդել․ վերադիր ծախսերը Դրամական հոսքից (${periodText(window)})`;
  const lines = [];
  if (status === "not_enough_data") lines.push("Տվյալները բավարար չեն (12 լրիվ ամիս դրամական հոսք և վաճառք)․ արժեքները չեն փոխվել");
  if (status === "waiting_for_data") lines.push(`${window.months[window.months.length - 1]}-ի դրամական հոսքը կամ վաճառքը դեռ չկա․ արժեքները չեն փոխվել`);
  const applied = names("apply");
  const pending = names("pending");
  const frozen = names("frozen");
  if (applied.length) lines.push(`Թարմացվել է՝ ${applied.join(", ")}`);
  if (pending.length) lines.push(`Սպասում է հաստատման (փոփոխությունը 25%-ից ավելի է)՝ ${pending.join(", ")}`);
  if (frozen.length) lines.push(`Սառեցված (չի փոխվում)՝ ${frozen.join(", ")}`);
  if (status === "done" && !applied.length && !pending.length) lines.push("Փոփոխություն չկա");
  return { title, body: lines.map((l) => `• ${l}`).join("\n") };
}

async function notifyRun(result, { trigger, userId }) {
  // a scheduled run always says what happened; "Recalculate now" tells the others only when something changed or waits for them
  if (trigger !== "schedule" && !result.applied.length && !result.pending.length) return 0;
  const { rows } = await pool.query("SELECT id FROM users WHERE role = ANY($1::text[]) AND status = 'active' AND ($2::int IS NULL OR id <> $2)", [[...NOTIFY_ROLES], userId]);
  const { title, body } = notificationText(result);
  for (const u of rows) await notifyUser(u.id, "cost_overhead", { title, body, url: "/#/settings?section=cost-model" });
  return rows.length;
}

// ---- proposals --------------------------------------------------------------------------------------------------------------------------

/** Confirms a pending proposal: its value becomes the item's value (source "ledger_confirmed", by the person). */
export async function confirmProposal(id, { userId }) {
  const proposalId = Number(id);
  if (!Number.isInteger(proposalId) || proposalId <= 0) throw new OverheadError("Unknown proposal", 404, "not_found");
  let proposal = null;
  const res = await setCostModel(
    async (before, client) => {
      // lock order (overheadState.js lockCostModelRow): app_settings (setCostModel holds it), the rules, then the proposal
      const rules = await overheadRules(client, { forUpdate: true });
      const { rows } = await client.query("SELECT id, item_id, new_value::float8 AS new_value, status FROM cost_overhead_proposals WHERE id = $1 FOR UPDATE", [proposalId]);
      proposal = rows[0];
      if (!proposal) throw new OverheadError("Unknown proposal", 404, "not_found");
      if (proposal.status !== "pending") throw new OverheadError("This proposal was already decided or replaced. Reload.", 409, "proposal_closed");
      const rule = rules.get(proposal.item_id);
      if (rule?.frozen) throw new OverheadError("This item is frozen: unfreeze it first", 409, "item_frozen");
      if (!before.items.some((i) => i.id === proposal.item_id)) throw new OverheadError("This cost item no longer exists", 409, "proposal_closed");
      return { items: itemsPatch(before.items, { [proposal.item_id]: proposal.new_value }) };
    },
    {
      userId,
      source: "ledger_confirmed",
      note: "Measured from the cash ledger, confirmed",
      inTransaction: (client) => client.query("UPDATE cost_overhead_proposals SET status = 'confirmed', decided_by = $2, decided_at = now() WHERE id = $1", [proposalId, userId]),
    }
  );
  return { item_id: proposal.item_id, value: proposal.new_value, version: res.version };
}

/** Rejects a pending proposal: the value stays, and this value is not proposed again for this window (rejectedFor). */
export async function rejectProposal(id, { userId }) {
  const proposalId = Number(id);
  if (!Number.isInteger(proposalId) || proposalId <= 0) throw new OverheadError("Unknown proposal", 404, "not_found");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockCostModelRow(client); // 1. app_settings, 2. the rules, 3. the proposal
    await overheadRules(client, { forUpdate: true });
    const { rows } = await client.query(
      "UPDATE cost_overhead_proposals SET status = 'rejected', decided_by = $2, decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING item_id",
      [proposalId, userId]
    );
    if (!rows.length) {
      const { rowCount } = await client.query("SELECT 1 FROM cost_overhead_proposals WHERE id = $1", [proposalId]);
      throw rowCount ? new OverheadError("This proposal was already decided or replaced. Reload.", 409, "proposal_closed") : new OverheadError("Unknown proposal", 404, "not_found");
    }
    await client.query("COMMIT");
    return { item_id: rows[0].item_id };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ---- what the Cost model screen shows ---------------------------------------------------------------------------------------------------

/** { rules: [...], last_run, pending: [...], next_window } for the editors' Cost model screen. */
export async function overheadStatus({ today = yerevanToday(), db = pool } = {}) {
  const rules = await overheadRules(db);
  const resolved = await resolveCategories(rules, db);
  const [{ rows: runs }, { rows: pending }] = await Promise.all([
    db.query(
      `SELECT r.id, r.period_from::text AS period_from, r.period_to::text AS period_to, r.trigger, r.ran_at, u.name AS run_by_name, r.status, r.measured, r.breakdown, r.outcome, r.note
         FROM cost_overhead_runs r LEFT JOIN users u ON u.id = r.run_by ORDER BY r.ran_at DESC, r.id DESC LIMIT 1`
    ),
    db.query(
      `SELECT p.id, p.item_id, p.old_value::float8 AS old_value, p.new_value::float8 AS new_value, p.created_at, r.period_from::text AS period_from, r.period_to::text AS period_to
         FROM cost_overhead_proposals p JOIN cost_overhead_runs r ON r.id = p.run_id WHERE p.status = 'pending' ORDER BY p.item_id`
    ),
  ]);
  const run = runs[0] ? { ...runs[0], id: Number(runs[0].id) } : null;
  if (run) {
    // the month-by-month spend is for the run's own record; the screen needs the totals
    const { spend_by_month: _spend, ...breakdown } = run.breakdown ?? {};
    run.breakdown = breakdown;
  }
  return {
    category_names: await categoryNames(db),
    rules: [...rules.values()].map((r) => ({
      item_id: r.item_id,
      categories: resolved.get(r.item_id) ?? [],
      subtract_commission: r.subtract_commission,
      measured_from_ledger: isMapped(r),
      frozen: r.frozen,
      frozen_reason: r.frozen_reason,
      frozen_at: r.frozen_at,
      frozen_by_name: r.frozen_by_name,
    })),
    last_run: run,
    pending: pending.map((p) => ({ ...p, id: Number(p.id) })),
    change_limit_pct: 25,
    next_window: windowFor(nextFirst(today)),
  };
}

const nextFirst = (today) => {
  const [y, m] = today.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
};

// ---- the monthly job --------------------------------------------------------------------------------------------------------------------

/**
 * Is a scheduled run due at `now`? (Yerevan) The 1st from 10:00; the 2nd and 3rd at any hour (a server that was down catches up); the 4th
 * to the 7th from 10:00, only as the daily retry of a run that waited for data (runOverheadMeasurement decides that). -> today or null.
 */
export function overheadDueAt(now = new Date()) {
  const fmt = (opts) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Yerevan", ...opts }).format(now));
  const day = fmt({ day: "numeric" });
  const hour = fmt({ hour: "2-digit", hourCycle: "h23" });
  if (day > LAST_RETRY_DAY) return null;
  if ((day === 1 || day > LAST_DAY) && hour < SEND_HOUR) return null;
  return yerevanToday(now);
}

/** The scheduler's hourly turn (job "cost-overhead-ledger"). `run` is replaced only by the test of the time gate. */
export async function checkMonthlyOverhead(now = new Date(), run = runOverheadMeasurement) {
  const today = overheadDueAt(now);
  if (!today) return null;
  try {
    return await run({ trigger: "schedule", today });
  } catch (err) {
    if (err instanceof OverheadError && err.code === "overhead_busy") return null; // a "Recalculate now" is running: next hour
    throw err;
  }
}
