// The opening stock from the stock count (plan step X4, owner decisions 2026-12-26). While the Excel is stopped the app is the only source
// of stock; the January full count (the normal monthly spread of stockCount.js) is the OPENING stock:
//   - only a count of the opening month (app_settings.opening_count_month) can be applied, and only while the Excel is stopped; every other
//     month stays report-only, as before;
//   - it is applied only by an explicit "Apply to stock" of admin, CEO or accountant (roles.js canApplyStockCount), who first sees every
//     product's difference in pieces and money; selected products or every eligible one;
//   - a product is eligible once counted, its counting day closed, no recount needed (a big difference: stockCount.js saveCount), not applied
//     yet, and its stock not typed by hand after the count;
//   - applying sets products.stock_qty = the counted number and stock_changed_at = the moment it was counted (always stamped, even when the
//     number is the same): appStock.js afterStockBaselineSql then takes that moment as the product's baseline, so what left or came back
//     BETWEEN the count and the apply still counts, and what happened before it is inside the counted number;
//   - every apply (and every hand edit of a product's stock, products.js PATCH) is logged per product in stock_baseline_log.
// Once a count is applied, "Excel live again" is refused (erp/routes/excelStopped.js): the live Excel would ignore the baselines.
import { pool } from "../db/pool.js";
import { lockProductsInOrder } from "../products/productLocks.js";
import { forgetExcelStopped, setExcelStopped } from "../erp/excelStopped.js";
import { APP_STOCK_KNOWN_SQL, APP_STOCK_SQL } from "./appStock.js";
import { yerevanToday } from "../utils/yerevanDate.js";

const MONTH = /^\d{4}-\d{2}-01$/;
/** The next month's first WORKING days in which the opening month's recount and its carry-over are counted (stockCount.js). */
export const OPENING_WINDOW_DAYS = 7;
/**
 * SQL (a date): the LAST day of the opening window of the month `monthSql` (a date expression, "YYYY-MM-01") -- the 7th working day of the
 * next month, on the plan's own calendar (Mon-Sat, company holidays skipped: stockCount.js workingDaysOfMonth). A day of the window is any
 * day from the next month's 1st up to this one, a Sunday or holiday in between included (review of the carry-over, 2026-12-28).
 * The one rule for both the last-day recount and the carry-over.
 */
export const openingWindowLastDaySql = (monthSql) => `(SELECT d::date FROM generate_series((${monthSql})::date + interval '1 month', (${monthSql})::date + interval '1 month' + interval '27 days', interval '1 day') d
     WHERE extract(isodow FROM d) <> 7 AND NOT EXISTS (SELECT 1 FROM company_holidays h WHERE h.holiday_date = d::date)
     ORDER BY d OFFSET ${OPENING_WINDOW_DAYS - 1} LIMIT 1)`;

/** { month: "YYYY-MM-01", recount_pcs, recount_amd, excel_stopped: bool, applied: number of counts applied ever }. */
export async function openingSettings(db = pool) {
  const { rows: [r] } = await db.query(
    `SELECT to_char(opening_count_month, 'YYYY-MM-DD') AS month, stock_recount_pcs AS recount_pcs, stock_recount_amd AS recount_amd,
            excel_stopped_at IS NOT NULL AS excel_stopped,
            (SELECT count(*)::int FROM stock_counts WHERE applied_at IS NOT NULL) AS applied
       FROM app_settings WHERE id = 1`
  );
  return r ?? { month: "2027-01-01", recount_pcs: 10, recount_amd: 50000, excel_stopped: false, applied: 0 };
}

/** Settings: the opening month ("YYYY-MM-01" or "YYYY-MM") and the recount limits. Returns { error, status } or the new settings. */
export async function saveOpeningSettings(db, { month, recountPcs, recountAmd }) {
  const m = typeof month === "string" && /^\d{4}-\d{2}$/.test(month) ? `${month}-01` : month;
  if (m != null && !(typeof m === "string" && MONTH.test(m) && Number(m.slice(5, 7)) >= 1 && Number(m.slice(5, 7)) <= 12)) return { status: 400, error: "Month must be YYYY-MM" };
  const limit = (v, max) => v == null || (Number.isInteger(v) && v >= 0 && v <= max);
  if (!limit(recountPcs, 1_000_000) || !limit(recountAmd, 1_000_000_000)) return { status: 400, error: "Limits must be whole numbers, 0 or more" };
  // the check and the change in ONE transaction that first locks the settings row, the same row applyCount locks: an apply committed at the
  // same moment is seen here, and the month is never changed after it (Codex review of X4)
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: [now] } = await client.query(
      `SELECT to_char(opening_count_month, 'YYYY-MM-DD') AS month,
              to_char(date_trunc('month', excel_stopped_at AT TIME ZONE 'Asia/Yerevan'), 'YYYY-MM-DD') AS stop_month
         FROM app_settings WHERE id = 1 FOR UPDATE`
    );
    if (m != null && m !== now.month) {
      // a count already applied belongs to the opening month: the month is fixed from then on (the limits stay editable)
      if (await anyCountApplied(client)) {
        await client.query("ROLLBACK");
        return { status: 409, code: "opening_locked", error: "A count of the opening month is already applied; the month cannot change" };
      }
      // the opening count must be taken after the Excel stopped: a month that starts before the stop's month cannot be the opening month
      if (now.stop_month && m < now.stop_month) {
        await client.query("ROLLBACK");
        return { status: 400, code: "opening_before_stop", error: "The opening month cannot start before the month the Excel stopped" };
      }
    }
    await client.query(
      `UPDATE app_settings SET opening_count_month = COALESCE($1::date, opening_count_month), stock_recount_pcs = COALESCE($2::int, stock_recount_pcs),
              stock_recount_amd = COALESCE($3::int, stock_recount_amd) WHERE id = 1`,
      [m ?? null, recountPcs ?? null, recountAmd ?? null]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return openingSettings(db);
}

/** true once any count has been applied to the stock (then "Excel live again" is refused). */
export async function anyCountApplied(db = pool) {
  const { rows } = await db.query("SELECT EXISTS (SELECT 1 FROM stock_counts WHERE applied_at IS NOT NULL) AS yes");
  return rows[0].yes;
}

// A count row (alias s, its product p) that can be applied now, apart from the month / Excel checks.
// Counted after the Excel stop only (review of X4): a count from before it is inside the Excel's stock, its baseline would be ignored.
const ELIGIBLE_SQL = `(s.counted_at IS NOT NULL AND s.applied_at IS NULL AND s.recount_required_at IS NULL
     AND s.counted_at > (SELECT excel_stopped_at FROM app_settings WHERE id = 1)
     AND EXISTS (SELECT 1 FROM stock_count_days d WHERE d.day = s.counted_day)
     AND NOT COALESCE(p.stock_changed_at > s.counted_at, false))`;

/** Why a month cannot be applied: null = it can. */
function refusal(settings, month) {
  if (!settings.excel_stopped) return { status: 409, code: "excel_live", error: "The count sets the stock only while the Excel is stopped" };
  if (month !== settings.month) return { status: 409, code: "not_opening_month", error: "Only the opening month's count sets the stock; other months are report-only" };
  return null;
}

/**
 * The month's list for the approver: per product the app's stock at the count (expected), counted, the difference in pieces and money
 * (x landing cost), recount needed, applied, eligible. { month, opening_month, can_apply, refusal, recount_pcs, recount_amd, items, totals }.
 */
export async function openingList(db, month, today = yerevanToday()) {
  const settings = await openingSettings(db);
  const m = month ?? settings.month;
  const why = refusal(settings, m);
  // the carry-over (stockCount.js, owner 2026-12-28): once the opening month is over, while the Excel is stopped, its products not counted are
  // listed too -- in the window (the next month's first 7 working days) "to count by", after it "not counted" (never applied); a product
  // first counted in the next month is marked so. Any other month (or live): only what was counted, as before.
  const carry = settings.excel_stopped && m === settings.month;
  const { rows } = await db.query(
    `SELECT s.id AS count_id, s.product_id, p.name, p.brand, p.unit AS size, p.family, s.counted_qty, s.expected_qty, s.counted_at IS NOT NULL AS counted,
            COALESCE((s.first_counted_at AT TIME ZONE 'Asia/Yerevan')::date, s.counted_day) >= (s.month + interval '1 month')::date AS counted_next_month,
            CASE WHEN s.counted_at IS NULL THEN to_char(${openingWindowLastDaySql("$1::date")}, 'YYYY-MM-DD') END AS count_by,
            to_char(s.counted_day, 'YYYY-MM-DD') AS counted_day, s.counted_at, s.note,
            s.counted_qty - COALESCE(s.expected_qty, 0) AS diff_qty,
            p.landing_cost_amd::float8 AS landing_cost_amd,
            round((s.counted_qty - COALESCE(s.expected_qty, 0)) * p.landing_cost_amd)::float8 AS diff_amd,
            s.recount_required_at IS NOT NULL AS recount_needed, s.first_counted_qty,
            s.applied_at, u.name AS applied_by_name, s.stock_before,
            EXISTS (SELECT 1 FROM stock_count_days d WHERE d.day = s.counted_day) AS day_closed,
            COALESCE(p.stock_changed_at > s.counted_at, false) AND s.applied_at IS NULL AS changed_after_count,
            ${ELIGIBLE_SQL} AS eligible
       FROM stock_counts s JOIN products p ON p.id = s.product_id LEFT JOIN users u ON u.id = s.applied_by
      WHERE s.month = $1 AND (s.counted_at IS NOT NULL OR ($3::boolean AND $2::date >= (s.month + interval '1 month')::date AND p.active))
      ORDER BY (s.counted_at IS NULL), (s.applied_at IS NOT NULL), lower(COALESCE(p.brand, '')), lower(p.name), p.id`,
    [m, today, carry]
  );
  const items = rows.map(({ count_by: by, ...r }) => ({
    ...r,
    eligible: !why && r.eligible,
    // not counted: still to count in the window (while the Excel is stopped), or "not counted" for good
    ...(r.counted ? {} : { count_by: carry && today <= by ? by : null }),
  }));
  const eligible = items.filter((i) => i.eligible);
  const totals = {
    counted: items.filter((i) => i.counted).length,
    counted_next_month: items.filter((i) => i.counted && i.counted_next_month).length,
    not_counted: items.filter((i) => !i.counted).length,
    applied: items.filter((i) => i.applied_at).length,
    recount: items.filter((i) => i.recount_needed && !i.applied_at).length,
    eligible: eligible.length,
    eligible_diff_qty: eligible.reduce((n, i) => n + i.diff_qty, 0),
    eligible_diff_amd: eligible.reduce((n, i) => n + (i.diff_amd ?? 0), 0),
    eligible_no_cost: eligible.filter((i) => i.landing_cost_amd == null).length,
  };
  const { rows: [{ total }] } = await db.query("SELECT count(*)::int AS total FROM stock_counts WHERE month = $1", [m]);
  return {
    month: m, opening_month: settings.month, can_apply: !why, refusal: why?.error ?? null, refusal_code: why?.code ?? null,
    recount_pcs: settings.recount_pcs, recount_amd: settings.recount_amd, planned: total, items, totals,
  };
}

/**
 * "Apply to stock": the eligible counts of `month` (only `productIds` when given) become the products' stock, in one transaction, the
 * products locked in id order (productLocks.js). Returns { applied: [{ product_id, qty_before, counted_qty, value_diff_amd }], skipped }
 * or { status, error, code }.
 */
export async function applyCount(db, { month, productIds = null }, user) {
  const settings = await openingSettings(db);
  const why = refusal(settings, month);
  if (why) return why;
  if (productIds != null && !(Array.isArray(productIds) && productIds.length && productIds.every((id) => Number.isInteger(id) && id > 0 && id <= 2147483647))) {
    return { status: 400, error: "productIds must be a list of product ids" };
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // the Excel setting and the opening month again, inside the transaction (a restart of the Excel at the same moment waits on this row)
    const { rows: [now] } = await client.query(
      "SELECT excel_stopped_at IS NOT NULL AS stopped, to_char(opening_count_month, 'YYYY-MM-DD') AS month FROM app_settings WHERE id = 1 FOR UPDATE"
    );
    const again = refusal({ excel_stopped: now.stopped, month: now.month }, month);
    if (again) {
      await client.query("ROLLBACK");
      return again;
    }
    const { rows: wanted } = await client.query(
      "SELECT DISTINCT product_id FROM stock_counts WHERE month = $1 AND counted_at IS NOT NULL AND applied_at IS NULL AND ($2::int[] IS NULL OR product_id = ANY($2::int[])) ORDER BY product_id",
      [month, productIds]
    );
    const ids = wanted.map((r) => r.product_id);
    await lockProductsInOrder(client, ids);
    const { rows: list } = await client.query(
      `SELECT s.id, s.product_id, s.counted_qty, s.counted_at, p.stock_qty, p.landing_cost_amd, (${APP_STOCK_KNOWN_SQL})::int AS app_before
         FROM stock_counts s JOIN products p ON p.id = s.product_id
        WHERE s.month = $1 AND s.product_id = ANY($2::int[]) AND ${ELIGIBLE_SQL}
        ORDER BY s.product_id FOR UPDATE OF s`,
      [month, ids]
    );
    if (!list.length) {
      await client.query("ROLLBACK");
      return { applied: [], skipped: ids.length };
    }
    const applyIds = list.map((r) => r.product_id);
    await client.query(
      `UPDATE products p SET stock_qty = s.counted_qty, stock_changed_at = s.counted_at, updated_at = now()
         FROM stock_counts s WHERE s.month = $1 AND s.product_id = p.id AND p.id = ANY($2::int[])`,
      [month, applyIds]
    );
    const { rows: after } = await client.query(`SELECT p.id, (${APP_STOCK_KNOWN_SQL})::int AS app_after FROM products p WHERE p.id = ANY($1::int[])`, [applyIds]);
    const afterOf = new Map(after.map((r) => [r.id, r.app_after]));
    await client.query(
      `UPDATE stock_counts s SET applied_at = now(), applied_by = $3, stock_before = x.before
         FROM unnest($2::int[], $4::int[]) AS x(id, before) WHERE s.id = x.id AND s.month = $1`,
      [month, list.map((r) => r.id), user.id, list.map((r) => r.stock_qty)]
    );
    const applied = list.map((r) => {
      const diff = (afterOf.get(r.product_id) ?? 0) - (r.app_before ?? 0);
      const cost = r.landing_cost_amd == null ? null : Number(r.landing_cost_amd);
      return { count_id: r.id, product_id: r.product_id, qty_before: r.stock_qty, counted_qty: r.counted_qty, counted_at: r.counted_at, app_before: r.app_before, app_after: afterOf.get(r.product_id) ?? null, landing_cost_amd: cost, value_diff_amd: cost == null ? null : Math.round(diff * cost) };
    });
    await client.query(
      `INSERT INTO stock_baseline_log (product_id, count_id, source, qty_before, counted_qty, counted_at, app_stock_before, app_stock_after, landing_cost_amd, value_diff_amd, applied_by)
       SELECT x.product_id, x.count_id, 'count', x.qty_before, x.counted_qty, x.counted_at, x.app_before, x.app_after, x.cost, x.value, $1
         FROM unnest($2::int[], $3::int[], $4::int[], $5::int[], $6::timestamptz[], $7::int[], $8::int[], $9::numeric[], $10::numeric[])
              AS x(product_id, count_id, qty_before, counted_qty, counted_at, app_before, app_after, cost, value)`,
      [
        user.id, applied.map((a) => a.product_id), applied.map((a) => a.count_id), applied.map((a) => a.qty_before), applied.map((a) => a.counted_qty),
        applied.map((a) => a.counted_at), applied.map((a) => a.app_before), applied.map((a) => a.app_after), applied.map((a) => a.landing_cost_amd), applied.map((a) => a.value_diff_amd),
      ]
    );
    await client.query("COMMIT");
    return { applied: applied.map(({ product_id, qty_before, counted_qty, value_diff_amd }) => ({ product_id, qty_before, counted_qty, value_diff_amd })), skipped: ids.length - applied.length };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** A hand edit of a product's stock (products.js PATCH), inside the caller's transaction: one log row when the number really changed. */
export async function logManualStock(client, before, after, userId) {
  if (before.stock_qty === after.stock_qty || (before.stock_qty != null && after.stock_qty != null && Number(before.stock_qty) === Number(after.stock_qty))) return;
  await client.query(
    `INSERT INTO stock_baseline_log (product_id, source, qty_before, counted_qty, counted_at, landing_cost_amd, applied_by)
     VALUES ($1, 'manual', $2, $3, $4, $5, $6)`,
    [after.id, before.stock_qty, after.stock_qty, after.stock_changed_at, after.landing_cost_amd, userId]
  );
}

/**
 * The app's stock of product `productId` AS OF the moment `at` (review of X4): the stock now less what moved after `at`, by the very rules
 * of the stock itself -- the product is given the baseline 0 at `at` inside a savepoint (what an apply would do), its app stock is read
 * (= the movements after `at`) and the change is undone. So the approver's difference (counted - this) is exactly what an apply changes
 * (stock_baseline_log.value_diff_amd). While the Excel is live, or for a moment before the stop, the baseline rules do not apply: the app's
 * stock of now, as before X4. Inside the caller's transaction.
 */
export async function expectedAsOf(client, productId, at) {
  const { rows: [r] } = await client.query(
    `SELECT (${APP_STOCK_SQL})::int AS now_stock, (${APP_STOCK_KNOWN_SQL})::int AS now_known,
            COALESCE((SELECT excel_stopped_at < $2::timestamptz FROM app_settings WHERE id = 1), false) AS as_of
       FROM products p WHERE p.id = $1`,
    [productId, at]
  );
  if (!r) return null;
  if (!r.as_of) return r.now_stock;
  await client.query("SAVEPOINT stock_as_of");
  try {
    await client.query("UPDATE products SET stock_qty = 0, stock_changed_at = $2 WHERE id = $1", [productId, at]);
    const { rows: [after] } = await client.query(`SELECT (${APP_STOCK_KNOWN_SQL})::int AS v FROM products p WHERE p.id = $1`, [productId]);
    return r.now_known - after.v;
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT stock_as_of");
  }
}

/**
 * "Excel live again" (erp/routes/excelStopped.js), refused once a count is applied: the check and the restart in ONE transaction that first
 * locks the settings row, the same row applyCount locks, so an apply and a restart at the same moment cannot both pass (review of X4).
 * Returns { refused: true } or { stopped } (the setting after, null = live).
 */
export async function restartExcelUnlessApplied(db, userId) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM app_settings WHERE id = 1 FOR UPDATE");
    if (await anyCountApplied(client)) {
      await client.query("ROLLBACK");
      return { refused: true };
    }
    await setExcelStopped(client, { stopped: false, userId });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    forgetExcelStopped();
  }
  return { stopped: null };
}
