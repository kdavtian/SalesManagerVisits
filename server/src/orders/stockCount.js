// Stock count (Գույքագրում), owner 2026-10-30: "the system should divide the products into working days so that the warehouse manager
// counts the stock every single day; have planning for him and he should complete plans daily". Decided with the owner:
//  - every ACTIVE product is counted once a month; the month's products are split evenly over its working days (Mon-Sat, company
//    holidays skipped), in the Products order (productSort.js: Edge, Magnatec, GTX, ...), so a day's list is one walk along the shelves;
//  - a product not counted on its day moves to the next working day, and that day is "not finished";
//  - a counted quantity that differs from the stock the app knows (appStock.js: the Excel stock minus what left the warehouse since the
//    last sync, owner 2026-11-04) is reported to the CEO / admin (and in Vaghinak's evening digest) and becomes
//    ONE task for the accountant per day, one checklist line per product;
//  - the counter counts blind: he does not see the expected number before the day is closed (seesStockCountExpected).
// A day is closed by "Finish the day" or automatically in the evening (closeOpenDays, from the job scheduler).
// The very first plan (the month the feature is deployed in) leaves out the products whose day has already passed: they are counted
// from the next month on, so the daily amount stays the same instead of piling the whole month into its last days.
import { pool } from "../db/pool.js";
import { yerevanToday, yerevanMonthStart } from "../utils/yerevanDate.js";
import { notifyUser } from "../shared/notifications.js";
import { yerevanMinutesOfDay } from "../team/taskReminders.js";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { stockCountDirPath } from "../shared/upload.js";
import { buildStockCountPdf, readIfExists, PDF_LAYOUT } from "./stockCountPdf.js";
import { APP_STOCK_SQL, appStockParts } from "./appStock.js";
import { expectedAsOf, OPENING_WINDOW_DAYS, openingWindowLastDaySql } from "./stockBaseline.js";
import { compareProducts } from "../../../client/public/js/productSort.js";

export const AUTO_CLOSE_MIN = 20 * 60; // 20:00 Yerevan: an unclosed day is closed automatically
const PLAN_RECHECK_MS = 10 * 60 * 1000; // new / reactivated products are added to the plan at most every 10 minutes
const planChecked = new Map(); // month -> time of the last check (per process; the check itself is idempotent)

const monthOf = (day) => `${day.slice(0, 7)}-01`;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dateText = (day) => `${day.slice(8, 10)}.${day.slice(5, 7)}`;

/** The working days ("YYYY-MM-DD") of the month that `month` ("YYYY-MM-01") starts. */
export async function workingDaysOfMonth(db, month) {
  const { rows } = await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day FROM generate_series($1::date, ($1::date + interval '1 month' - interval '1 day')::date, interval '1 day') d
     WHERE extract(isodow FROM d) <> 7 AND NOT EXISTS (SELECT 1 FROM company_holidays h WHERE h.holiday_date = d::date)
     ORDER BY d`,
    [month]
  );
  return rows.map((r) => r.day);
}

/** Pure: product i of n goes to working day floor(i * days / n), so every day gets the same share (+-1) in shelf order. */
export function spreadOverDays(productIds, days) {
  const n = productIds.length;
  return productIds.map((id, i) => ({ product_id: id, planned_date: days[Math.floor((i * days.length) / n)] }));
}

/** The next working day after `day` (looks up to 2 weeks ahead). */
export async function nextWorkingDay(db, day) {
  const { rows } = await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day FROM generate_series($1::date + 1, $1::date + 14, interval '1 day') d
     WHERE extract(isodow FROM d) <> 7 AND NOT EXISTS (SELECT 1 FROM company_holidays h WHERE h.holiday_date = d::date)
     ORDER BY d LIMIT 1`,
    [day]
  );
  return rows[0]?.day ?? addDays(day, 1);
}

// Puts every active product that has no row this month into the plan. A fresh month is spread over all its working days; a product that
// turns up mid-month (new in Excel, made active again) goes to the remaining working day with the fewest products.
export async function ensurePlan(db, today = yerevanToday(), { force = false } = {}) {
  const month = monthOf(today);
  const last = planChecked.get(month);
  if (!force && last && Date.now() - last < PLAN_RECHECK_MS) return 0;
  planChecked.set(month, Date.now());
  // the opening month's carry-over (owner 2026-12-28): a product left from it is not planned again in the next month while it may still be
  // counted in the window (the next month's first 7 working days), nor once its opening count was made there (that count stands for it).
  // After the window, a product never counted there, or still waiting for its recount, is planned in the month's remaining days like a new
  // product (report-only), so it is counted somewhere
  const { rows: missing } = await db.query(
    `SELECT p.id, p.name, p.brand, p.family, p.unit FROM products p
     WHERE p.active AND NOT EXISTS (SELECT 1 FROM stock_counts s WHERE s.month = $1 AND s.product_id = p.id)
       AND NOT EXISTS (SELECT 1 FROM stock_counts s JOIN app_settings c ON c.id = 1
                        WHERE s.product_id = p.id AND s.month = c.opening_count_month AND c.excel_stopped_at IS NOT NULL
                          AND (s.month + interval '1 month')::date = $1
                          AND CASE WHEN ${FIRST_DAY_SQL} < $1 THEN false
                                   WHEN $2::date <= ${openingWindowLastDaySql("c.opening_count_month")} THEN true
                                   ELSE ${FIRST_DAY_SQL} IS NOT NULL AND s.recount_required_at IS NULL END)
     ORDER BY p.id`,
    [month, today]
  );
  if (!missing.length) return 0;
  missing.sort((a, b) => compareProducts(a, b) || a.id - b.id); // the Products / pricelist order (Edge, Magnatec, GTX, ...): one walk along the shelves
  const days = await workingDaysOfMonth(db, month);
  if (!days.length) return 0;
  const { rows: [state] } = await db.query(
    "SELECT EXISTS (SELECT 1 FROM stock_counts WHERE month = $1) AS has_month, EXISTS (SELECT 1 FROM stock_counts WHERE month < $1) AS has_earlier",
    [month]
  );
  let plan;
  if (!state.has_month) {
    plan = spreadOverDays(missing.map((r) => r.id), days);
    // the very first plan: the days already gone are not piled onto the rest of the month
    if (!state.has_earlier) plan = plan.filter((p) => p.planned_date >= today);
  } else {
    const remaining = days.filter((d) => d >= today);
    if (!remaining.length) return 0;
    const { rows: load } = await db.query(
      "SELECT to_char(planned_date, 'YYYY-MM-DD') AS day, count(*)::int AS n FROM stock_counts WHERE month = $1 AND planned_date >= $2 GROUP BY planned_date",
      [month, today]
    );
    const count = new Map(remaining.map((d) => [d, 0]));
    for (const r of load) if (count.has(r.day)) count.set(r.day, r.n);
    plan = missing.map((r) => {
      let best = remaining[0];
      for (const d of remaining) if (count.get(d) < count.get(best)) best = d;
      count.set(best, count.get(best) + 1);
      return { product_id: r.id, planned_date: best };
    });
  }
  if (!plan.length) return 0;
  const { rowCount } = await db.query(
    `INSERT INTO stock_counts (month, product_id, planned_date)
     SELECT $1, x.product_id, x.planned_date FROM unnest($2::int[], $3::date[]) AS x(product_id, planned_date)
     ON CONFLICT (month, product_id) DO NOTHING`,
    [month, plan.map((p) => p.product_id), plan.map((p) => p.planned_date)]
  );
  return rowCount;
}

async function closedDay(db, day) {
  const { rows } = await db.query(
    "SELECT day, planned, counted, differences, left_over, finished_at, finished_by, task_id, (signature_path IS NOT NULL) AS signed, (pdf_path IS NOT NULL) AS has_pdf, (attachment_path IS NOT NULL) AS has_attachment FROM stock_count_days WHERE day = $1",
    [day]
  );
  return rows[0] ?? null;
}

// The opening month's recount may also be made in the first 7 working days of the next month (any day up to the 7th working day) (orchestrator decision 2026-12-26: a product counted
// on the month's last working day has no later day in it). It is saved on the OPENING month's row; on the day of such a recount that
// product's counts go to that row (the new month's row is counted on another day). After the window it stays "recount needed": report-only,
// never applied. `s` = stock_counts, `$4` = the day of the count, `$1` = its month.
// The window's last day: stockBaseline.js openingWindowLastDaySql, the one rule for both (review 2026-12-28).
// The carry-over (owner 2026-12-28): the same window also takes the opening month's products NOT counted by its last working day, only
// while the Excel is stopped. They are listed as "Left from <month>", counted once (a recount above the limits in the same window), saved on
// the opening month's row (an opening count: applied on its Month tab), and not planned in the new month meanwhile (ensurePlan). After the
// window they stay "not counted", never applied. Live, or any other month: nothing carries over, as before.
const OPENING_RECOUNT_WINDOW_SQL = `(s.month = (SELECT opening_count_month FROM app_settings WHERE id = 1) AND s.month < $1
     AND $4::date <= ${openingWindowLastDaySql("(SELECT opening_count_month FROM app_settings WHERE id = 1)")})`;
// the day an opening row was FIRST counted (a recount keeps the first one in first_counted_at); null = not counted
const FIRST_DAY_SQL = "COALESCE((s.first_counted_at AT TIME ZONE 'Asia/Yerevan')::date, s.counted_day)";
/** The opening month's rows (alias s, product p) on day `d` of the window: a recount due (`later` = the day is today or ahead), counted that
 *  day (a recount or a carried product), or a carried product not counted yet (Excel stopped, product active). `$1` = the day's month. */
const openingWindowSql = (d, later) => `(${OPENING_RECOUNT_WINDOW_SQL.replaceAll("$4", d)}
     AND ((s.recount_required_at IS NOT NULL AND s.counted_day < ${d} AND ${later}) OR s.counted_day = ${d}
          OR (s.counted_at IS NULL AND p.active AND (SELECT excel_stopped_at IS NOT NULL FROM app_settings WHERE id = 1))))`;

/**
 * The numbers of `day`: due (its plan + carried over to it, minus what was counted earlier), counted that day, left, differences.
 * The same rows as the day's list (dayList, plan X4): a product of this month waiting for its recount (an earlier day's count was too far
 * off) is due again, and in the next month's first 7 days an opening-month recount stands in for that product's row of this month.
 * Counted on a day before today, a waiting recount is not due (the list shows it from today on). month_* = this month's rows.
 */
export async function dayNumbers(db, day) {
  const { rows: [n] } = await db.query(
    `WITH win AS (
       SELECT s.product_id, s.planned_date, s.counted_day, s.counted_qty, s.expected_qty, s.counted_at IS NULL OR s.counted_day < $2 AS waiting
         FROM stock_counts s JOIN products p ON p.id = s.product_id
        WHERE ${openingWindowSql("$2", "$3::boolean")}
     ),
     day_rows AS (
       SELECT s.planned_date, s.counted_day, s.counted_qty, s.expected_qty,
              s.counted_at IS NULL OR (s.recount_required_at IS NOT NULL AND s.applied_at IS NULL AND s.counted_day < $2 AND $3::boolean) AS waiting
         FROM stock_counts s JOIN products p ON p.id = s.product_id
        WHERE s.month = $1 AND (p.active OR s.counted_at IS NOT NULL) AND s.product_id NOT IN (SELECT product_id FROM win)
       UNION ALL
       SELECT planned_date, counted_day, counted_qty, expected_qty, waiting FROM win
     ),
     day_n AS (
       SELECT count(*) FILTER (WHERE planned_date <= $2 AND (waiting OR counted_day = $2))::int AS due,
              count(*) FILTER (WHERE planned_date = $2)::int AS own,
              count(*) FILTER (WHERE planned_date < $2 AND (waiting OR counted_day = $2))::int AS carried,
              count(*) FILTER (WHERE counted_day = $2 AND NOT waiting)::int AS counted,
              count(*) FILTER (WHERE counted_day = $2 AND NOT waiting AND expected_qty IS NOT NULL AND counted_qty <> expected_qty)::int AS differences,
              count(*) FILTER (WHERE planned_date <= $2 AND waiting)::int AS left_over
         FROM day_rows
     )
     SELECT day_n.*, m.month_total, m.month_counted FROM day_n,
            (SELECT count(*)::int AS month_total, count(*) FILTER (WHERE s.counted_at IS NOT NULL)::int AS month_counted
               FROM stock_counts s JOIN products p ON p.id = s.product_id
              WHERE s.month = $1 AND (p.active OR s.counted_at IS NOT NULL)) m`,
    [monthOf(day), day, day >= yerevanToday()]
  );
  return n;
}

/** The day's report as a PDF file (stock-count/<uuid>.pdf), its path kept on the day. Also used to make a missing one again. */
export async function savePdf(db, day) {
  const { rows: [d] } = await db.query(
    `SELECT s.*, to_char(s.day, 'YYYY-MM-DD') AS day_text, COALESCE(NULLIF(btrim(u.name_hy), ''), u.name) AS counter_name,
            NULLIF(btrim(u.position), '') AS counter_position
     FROM stock_count_days s LEFT JOIN users u ON u.id = s.finished_by WHERE s.day = $1`,
    [day]
  );
  if (!d) return null;
  const { rows: items } = await db.query(
    `SELECT p.id, p.name, p.brand, p.family, p.unit, p.unit AS size, s.counted_qty, s.expected_qty, s.note
     FROM stock_counts s JOIN products p ON p.id = s.product_id WHERE s.counted_day = $1`,
    [day]
  );
  items.sort((a, b) => compareProducts(a, b) || a.id - b.id); // the Products order (Edge, Magnatec, GTX, ...), owner 2026-11-04
  const attachmentIsPdf = d.attachment_mime === "application/pdf";
  const pdf = await buildStockCountPdf({
    day: d.day_text,
    counter: d.finished_by ? d.counter_name : null,
    counterPosition: d.finished_by ? d.counter_position : null,
    finishedAt: d.finished_at,
    auto: !d.finished_by,
    planned: d.planned,
    counted: d.counted,
    left_over: d.left_over,
    items,
    signaturePng: await readIfExists(d.signature_path && path.join(stockCountDirPath, path.basename(d.signature_path))),
    signedAt: d.signed_at,
    attachmentImage: attachmentIsPdf ? null : await readIfExists(d.attachment_path && path.join(stockCountDirPath, path.basename(d.attachment_path))),
    attachmentIsPdf,
  });
  const file = `${d.day_text}-${PDF_LAYOUT}-${crypto.randomUUID()}.pdf`; // the layout in the name: an older one is made again when opened
  await fs.promises.writeFile(path.join(stockCountDirPath, file), pdf);
  await db.query("UPDATE stock_count_days SET pdf_path = $2 WHERE day = $1", [day, file]);
  return file;
}

/** For the warehouse Home and the digest: today's progress (no product list). */
export async function stockCountToday(db = pool, today = yerevanToday()) {
  await ensurePlan(db, today);
  const [n, closed] = await Promise.all([dayNumbers(db, today), closedDay(db, today)]);
  return { day: today, ...n, finished: Boolean(closed), not_finished: Boolean(closed && closed.left_over > 0) };
}

/** The counting list of `day`: what is due (carried over first) and what was counted that day. */
export async function dayList(db, day, { showExpected }) {
  if (day >= yerevanToday()) await ensurePlan(db, day); // an earlier day is only looked at: new products never go into the past

  const closed = await closedDay(db, day);
  const reveal = showExpected || Boolean(closed);
  // plan X4: a product of the opening month whose count differed too much is due again, on a later day (today or ahead only)
  const recountSql = `(s.recount_required_at IS NOT NULL AND s.applied_at IS NULL AND s.counted_day < $2 AND $3::boolean)`;
  const { rows } = await db.query(
    `SELECT s.product_id, p.name, p.brand, p.unit AS size, p.family, to_char(s.planned_date, 'YYYY-MM-DD') AS planned_date,
            s.counted_qty, s.expected_qty, s.counted_at, s.note, s.planned_date < $2 AS carried, ${recountSql} AS recount,
            s.applied_at IS NOT NULL AS applied, s.month <> $1 AS opening_window,
            CASE WHEN s.month <> $1 AND (${FIRST_DAY_SQL} IS NULL OR ${FIRST_DAY_SQL} >= $1) THEN to_char(s.month, 'YYYY-MM-DD') END AS left_from,
            ${reveal ? `CASE WHEN s.counted_at IS NULL OR ${recountSql} THEN ${APP_STOCK_SQL}::int END` : "NULL::int"} AS app_stock
     FROM stock_counts s JOIN products p ON p.id = s.product_id
     WHERE (s.month = $1 AND s.planned_date <= $2 AND (s.counted_day = $2 OR (s.counted_at IS NULL AND p.active) OR ${recountSql}))
        OR ${openingWindowSql("$2", "$3::boolean")}`,
    [monthOf(day), day, day >= yerevanToday()]
  );
  // the opening month's recount in the next month's first days (saveCount): it stands for the product that day, its new-month row waits
  const fromOpening = new Set(rows.filter((r) => r.opening_window).map((r) => r.product_id));
  if (fromOpening.size) rows.splice(0, rows.length, ...rows.filter((r) => r.opening_window || !fromOpening.has(r.product_id)));
  // carried-over days first, then the Products order within a day (owner 2026-11-04)
  rows.sort((a, b) => a.planned_date.localeCompare(b.planned_date) || compareProducts({ ...a, unit: a.size }, { ...b, unit: b.size }) || a.product_id - b.product_id);
  const items = rows.map((r) => {
    const counted = r.counted_at != null && !r.recount;
    const item = { product_id: r.product_id, name: r.name, brand: r.brand, size: r.size, family: r.family, planned_date: r.planned_date, carried: r.carried || r.recount, counted, counted_qty: counted ? r.counted_qty : null, note: counted ? r.note : null };
    if (r.recount) item.recount = true; // counted on an earlier day, the difference was too big: count it again
    if (r.applied) item.applied = true; // the opening count: this number is the product's stock now
    if (r.left_from) item.left_from = r.left_from; // left from the opening month (carry-over): "Left from <month>"
    if (reveal) {
      item.expected_qty = counted ? r.expected_qty : r.app_stock; // not counted yet: the app's stock of this moment
      // no stock figure for the product (unknown in Excel): there is nothing to compare with, so no difference
      item.difference = counted && item.expected_qty != null ? r.counted_qty - item.expected_qty : null;
    }
    return item;
  });
  // Where each "in app" number comes from (Excel stock, packed out, delivered but not in Excel yet, returns): for management, today only
  // (it is the situation of NOW; an earlier day keeps only the number it was counted against).
  if (reveal && day === yerevanToday()) {
    const parts = await appStockParts(db, items.map((i) => i.product_id));
    for (const item of items) item.parts = parts.get(item.product_id) ?? null;
  }
  return { day, items, numbers: await dayNumbers(db, day), finished: closed, shows_expected: reveal };
}

/**
 * One product counted (or counted again the same day). Next to it the app's stock AS OF the counted moment (stockBaseline.js expectedAsOf:
 * while the Excel is stopped, the stock now less what moved after the count, by the stock's own rules; live: the stock of now).
 * countedAt (plan X4): the phone's own time of the count (a count typed without signal reaches the server later), clamped to that day
 * (00:00 Yerevan .. the end of the day) and never later than now; without it, now (clamped the same way). It is the moment an applied
 * opening count becomes the product's stock (stockBaseline.js).
 * Recount (owner 2026-12-26, the opening month only, only while the Excel is stopped): a count that differs from the app's stock by more
 * than the Settings limits (stock_recount_pcs pieces OR stock_recount_amd drams = the difference x landing cost) sets recount_required_at;
 * the product must be counted again on a LATER day (it shows in the counter's list again) before it can be applied. Counting it again the
 * same day corrects the first count and is checked against the limits again (no recount). The recount replaces the count; the first one is
 * kept (first_counted_*); a recounted product is not asked again.
 */
export async function saveCount(db, user, { productId, qty, note, countedAt = null }, today = yerevanToday()) {
  if (!Number.isInteger(qty) || qty < 0 || qty > 1_000_000) return { status: 400, error: "Enter a whole number, 0 or more" };
  if (await closedDay(db, today)) return { status: 409, error: "Today's count is already finished" };
  const device = countedAt == null || countedAt === "" ? null : new Date(countedAt);
  const deviceAt = device && !Number.isNaN(device.getTime()) ? device.toISOString() : null;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: [row] } = await client.query(
      `SELECT s.id, s.month = (SELECT opening_count_month FROM app_settings WHERE id = 1) AS opening, s.recount_required_at, s.first_counted_at,
              s.recount_required_at IS NOT NULL AND s.counted_day < $4 AS is_recount, p.landing_cost_amd::float8 AS landing,
              cfg.stock_recount_pcs AS pcs, cfg.stock_recount_amd AS amd, cfg.excel_stopped_at AS stopped_at,
              LEAST(now(), ($4::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan' - interval '1 microsecond',
                    GREATEST($4::date::timestamp AT TIME ZONE 'Asia/Yerevan', COALESCE($3::timestamptz, now()))) AS at
         FROM stock_counts s JOIN products p ON p.id = s.product_id, (SELECT * FROM app_settings WHERE id = 1) cfg
        WHERE s.product_id = $2 AND s.applied_at IS NULL
          AND ((s.month = $1 AND (s.counted_at IS NULL OR s.counted_day = $4 OR (s.recount_required_at IS NOT NULL AND s.counted_day < $4)))
               OR ${openingWindowSql("$4", "true")})
        ORDER BY (s.month = $1), s.id LIMIT 1
        FOR UPDATE OF s`,
      [monthOf(today), productId, deviceAt, today]
    );
    if (!row) {
      await client.query("ROLLBACK");
      const { rows: [applied] } = await db.query("SELECT 1 FROM stock_counts WHERE product_id = $1 AND applied_at IS NOT NULL AND (month = $2 OR counted_day = $3)", [productId, monthOf(today), today]);
      if (applied) return { status: 409, error: "This count is already applied to the stock" };
      return { status: 404, error: "This product is not in this month's count, or it was counted on an earlier day" };
    }
    // the app's stock AS OF the counted moment (review of X4): a count sent later must not be compared with movements made after it
    const expected = await expectedAsOf(client, productId, row.at);
    // a big difference needs a recount (the opening month, Excel stopped): a later day's count clears it; a same-day correction of a first
    // count is checked again; a product already recounted is never asked again
    const diff = Math.abs(qty - (expected ?? 0));
    const exceeds = Boolean(row.stopped_at) && row.opening && (diff > row.pcs || diff * (row.landing ?? 0) > row.amd);
    const flag = row.is_recount || row.first_counted_at ? null : exceeds ? (row.recount_required_at ?? row.at) : null;
    const { rows: [item] } = await client.query(
      `UPDATE stock_counts s SET counted_qty = $2, expected_qty = $3, counted_at = $4, counted_day = $5, counted_by = $6, note = NULLIF(btrim($7), ''),
              first_counted_qty = CASE WHEN $8 THEN COALESCE(s.first_counted_qty, s.counted_qty) ELSE s.first_counted_qty END,
              first_counted_at = CASE WHEN $8 THEN COALESCE(s.first_counted_at, s.counted_at) ELSE s.first_counted_at END,
              first_expected_qty = CASE WHEN $8 THEN COALESCE(s.first_expected_qty, s.expected_qty) ELSE s.first_expected_qty END,
              recount_required_at = $9
        WHERE s.id = $1
        RETURNING s.product_id, s.counted_qty, s.expected_qty, s.counted_at, s.recount_required_at IS NOT NULL AS recount_needed`,
      [row.id, qty, expected, row.at, today, user.id, String(note ?? ""), row.is_recount, flag]
    );
    // a carried product counted on the opening month's row (its first count made in the window, review 2026-12-28): that count stands for
    // it, so the next month's own row, still uncounted, goes -- a count typed without signal on a window day can arrive after the window,
    // when ensurePlan has already planned the product there. ensurePlan plans it again if it still needs a recount after the window.
    await client.query(
      `DELETE FROM stock_counts n USING stock_counts s
        WHERE s.id = $1 AND s.month < $2::date AND ${FIRST_DAY_SQL} >= $2::date
          AND n.month = $2::date AND n.product_id = s.product_id AND n.counted_at IS NULL`,
      [row.id, monthOf(today)]
    );
    await client.query("COMMIT");
    return { item };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Taking a count back (a wrong tap) while the day is open: the row counted that day (also an opening-month recount made in the next
 * month's first days). A recount taken back brings the first count back, "recount needed" again. An applied count cannot be taken back.
 */
export async function clearCount(db, productId, today = yerevanToday()) {
  if (await closedDay(db, today)) return { status: 409, error: "Today's count is already finished" };
  const { rows: [row] } = await db.query(
    "SELECT id, applied_at IS NOT NULL AS applied FROM stock_counts WHERE product_id = $1 AND counted_day = $2 ORDER BY counted_at DESC, id DESC LIMIT 1",
    [productId, today]
  );
  if (!row) return { status: 404, error: "Not counted today" };
  if (row.applied) return { status: 409, error: "This count is already applied to the stock" };
  await db.query(
    `UPDATE stock_counts SET
            counted_qty = first_counted_qty, expected_qty = first_expected_qty, counted_at = first_counted_at,
            counted_day = (first_counted_at AT TIME ZONE 'Asia/Yerevan')::date, counted_by = CASE WHEN first_counted_at IS NULL THEN NULL ELSE counted_by END,
            note = NULL, recount_required_at = first_counted_at,
            first_counted_qty = NULL, first_counted_at = NULL, first_expected_qty = NULL
      WHERE id = $1 AND applied_at IS NULL`,
    [row.id]
  );
  return { ok: true };
}

const signed = (n) => (n > 0 ? `+${n}` : String(n));

// Closes `day`: its numbers are kept, the differences become one task for the accountant and a notice to the CEO / admin.
// `userId` null = closed automatically in the evening. Safe to call twice (the second call does nothing).
// evidence (owner, 2026-11-03): { signaturePath, attachmentPath, attachmentMime } -- the counter's drawn signature (mandatory when a person
// finishes the day, enforced by the route) and the optional photo / PDF of the paper count. Vaghinak then (1) gives the counter a task to
// recheck the products that differ, (2) tells every accountant the result, and (3) the day's report is saved as a PDF.
export async function closeDay(db, day, userId = null, evidence = {}) {
  const before = await closedDay(db, day);
  if (before) return { already: true, day: before };
  const n = await dayNumbers(db, day);
  if (!n.due && !n.counted) return { empty: true };
  const { rows: diffs } = await db.query(
    `SELECT s.id, p.name, p.brand, p.unit AS size, s.counted_qty, COALESCE(s.expected_qty, 0) AS expected_qty, s.note, s.counted_by
     FROM stock_counts s JOIN products p ON p.id = s.product_id
     WHERE s.counted_day = $1 AND s.expected_qty IS NOT NULL AND s.counted_qty <> s.expected_qty AND s.reported_at IS NULL
     ORDER BY lower(COALESCE(p.brand, '')), lower(p.name)`,
    [day]
  );
  let taskId = null;
  const notices = []; // sent after the commit, never for a rolled-back close
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: inserted } = await client.query(
      `INSERT INTO stock_count_days (day, planned, counted, differences, left_over, finished_by, signature_path, signed_at, attachment_path, attachment_mime)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7::text IS NULL THEN NULL ELSE now() END, $8, $9)
       ON CONFLICT (day) DO NOTHING RETURNING day`,
      [day, n.due, n.counted, n.differences, n.left_over, userId, evidence.signaturePath ?? null, evidence.attachmentPath ?? null, evidence.attachmentMime ?? null]
    );
    if (!inserted.length) {
      await client.query("ROLLBACK");
      return { already: true };
    }
    if (diffs.length) {
      const { rows: [accountant] } = await client.query(
        "SELECT id FROM users WHERE role = 'accountant' AND status = 'active' ORDER BY (role_title IS NULL) DESC, id LIMIT 1"
      );
      if (accountant) {
        const creator = userId ?? diffs.find((d) => d.counted_by)?.counted_by ?? accountant.id;
        const due = await nextWorkingDay(client, day);
        const { rows: [task] } = await client.query(
          `INSERT INTO tasks (title, creator_id, assignee_id, due_date) VALUES ($1, $2, $3, $4) RETURNING id`,
          [`Գույքագրում ${dateText(day)}․ ${diffs.length} ապրանքի տարբերություն ծրագրի մնացորդի հետ`, creator, accountant.id, due]
        );
        taskId = task.id;
        let order = 0;
        for (const d of diffs) {
          const text = `${d.name}${d.size ? ` ${d.size}` : ""}․ ծրագրով ${d.expected_qty}, փաստացի ${d.counted_qty} (${signed(d.counted_qty - d.expected_qty)})${d.note ? ` — ${d.note}` : ""}`;
          await client.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, $3)", [taskId, text, order++]);
        }
        await client.query("UPDATE stock_count_days SET task_id = $2 WHERE day = $1", [day, taskId]);
        notices.push(() =>
          notifyUser(accountant.id, "task_assigned", { title: `Նոր առաջադրանք՝ Գույքագրում ${dateText(day)}`, body: `${diffs.length} ապրանքի տարբերություն`, url: `/#/tasks?open=${taskId}` })
        );
      }
      // Vaghinak's follow-up for the counter: recheck every product that differs (the quantity he typed may be a slip)
      const { rows: [counter] } = userId
        ? await client.query("SELECT id FROM users WHERE id = $1 AND status = 'active'", [userId])
        : await client.query("SELECT id FROM users WHERE role = 'warehouse_manager' AND status = 'active' ORDER BY id LIMIT 1");
      if (counter) {
        const { rows: [maker] } = await client.query(
          `SELECT id FROM users WHERE role IN ('sales_director', 'ceo', 'admin') AND status = 'active'
           ORDER BY CASE role WHEN 'sales_director' THEN 0 WHEN 'ceo' THEN 1 ELSE 2 END, id LIMIT 1`
        );
        const due = await nextWorkingDay(client, day);
        const { rows: [recheck] } = await client.query(
          `INSERT INTO tasks (title, creator_id, assignee_id, due_date) VALUES ($1, $2, $3, $4) RETURNING id`,
          [`Գույքագրում ${dateText(day)}․ կրկին ստուգեք ${diffs.length} ապրանքի քանակը`, maker?.id ?? counter.id, counter.id, due]
        );
        let line = 0;
        for (const d of diffs) {
          await client.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, $3)", [recheck.id, `${d.name}${d.size ? ` ${d.size}` : ""}․ ծրագրով ${d.expected_qty}, դուք հաշվել եք ${d.counted_qty} (${signed(d.counted_qty - d.expected_qty)}). Նորից հաշվեք պահեստում`, line++]);
        }
        notices.push(() =>
          notifyUser(counter.id, "task_assigned", { title: `Նոր առաջադրանք՝ Գույքագրում ${dateText(day)}`, body: `Կրկին ստուգեք ${diffs.length} ապրանքի քանակը`, url: `/#/tasks` })
        );
      }
      await client.query("UPDATE stock_counts SET reported_at = now() WHERE id = ANY($1)", [diffs.map((d) => d.id)]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  // the day's report as a PDF (a failure here never undoes the close: the numbers are saved, the report can be made again)
  await savePdf(db, day).catch((err) => console.error("Stock count PDF failed:", err.message));
  const { rows: bosses } = await db.query("SELECT id FROM users WHERE role IN ('ceo', 'admin') AND status = 'active'");
  const lines = diffs.slice(0, 5).map((d) => `${d.name}${d.size ? ` ${d.size}` : ""} ${signed(d.counted_qty - d.expected_qty)}`);
  // the month's last working day: what is left is NOT carried to a next day (a new month plans every product again) -- say so, the month's
  // count stays incomplete for those products (review 2026-11-23: the message said "moved to the next day" here too)
  const monthDays = n.left_over ? await workingDaysOfMonth(db, monthOf(day)).catch(() => []) : [];
  const lastOfMonth = monthDays.length > 0 && monthDays[monthDays.length - 1] === day;
  // the opening month while the Excel is stopped: what is left is counted in the next month's first 7 working days (carry-over, owner 2026-12-28)
  const carries = lastOfMonth
    ? (await db.query("SELECT opening_count_month = $1::date AND excel_stopped_at IS NOT NULL AS yes FROM app_settings WHERE id = 1", [monthOf(day)])).rows[0]?.yes
    : false;
  const leftText = !n.left_over
    ? ""
    : carries
      ? ` · ${n.left_over}-ը կհաշվվի հաջորդ ամսվա առաջին ${OPENING_WINDOW_DAYS} աշխատանքային օրում (բացման ամիս)`
      : lastOfMonth ? ` · ${n.left_over}-ը այս ամիս ՉԻ հաշվվել (ամսվա վերջին աշխատանքային օրն էր)` : ` · ${n.left_over}-ը տեղափոխվեց հաջորդ օր (օրը չի ավարտվել)`;
  const body = [
    `Հաշվվել է ${n.counted}/${n.due}${leftText}`,
    diffs.length ? `Տարբերություններ՝ ${diffs.length}. ${lines.join(", ")}${diffs.length > 5 ? "…" : ""}` : "Տարբերություններ չկան",
  ].join("\n");
  // every accountant is told the result, with or without differences (CEO / admin below: only when something is wrong)
  const { rows: accountants } = await db.query("SELECT id FROM users WHERE role = 'accountant' AND status = 'active'");
  for (const a of accountants) {
    notices.push(() => notifyUser(a.id, "stock_count_diff", { title: `Գույքագրում ${dateText(day)}`, body, url: `/#/stock-count?day=${day}` }));
  }
  if (diffs.length || n.left_over) {
    for (const b of bosses) {
      notices.push(() => notifyUser(b.id, "stock_count_diff", { title: `Գույքագրում ${dateText(day)}`, body, url: `/#/stock-count?day=${day}` }));
    }
  }
  for (const send of notices) send().catch((err) => console.error("Stock count notification failed:", err.message));
  return { day: await closedDay(db, day), differences: diffs.length, task_id: taskId };
}

// The evening job: today (after AUTO_CLOSE_MIN) and any earlier day of the last week that was left open (planned, or with a count) is closed.
export async function closeOpenDays(now = new Date(), db = pool) {
  const today = yerevanToday(now);
  const minutes = yerevanMinutesOfDay(now);
  // a planned day, or any day with a count (a Sunday or holiday of the opening window has no plan of its own, review 2026-12-28)
  const { rows } = await db.query(
    `SELECT to_char(x.day, 'YYYY-MM-DD') AS day
       FROM (SELECT s.planned_date AS day FROM stock_counts s WHERE s.planned_date >= $1::date - 7 AND s.planned_date <= $1
             UNION SELECT s.counted_day FROM stock_counts s WHERE s.counted_day >= $1::date - 7 AND s.counted_day <= $1) x
      WHERE NOT EXISTS (SELECT 1 FROM stock_count_days d WHERE d.day = x.day)
      ORDER BY 1`,
    [today]
  );
  let closed = 0;
  for (const { day } of rows) {
    if (day === today && minutes < AUTO_CLOSE_MIN) continue;
    const r = await closeDay(db, day, null);
    if (r.day && !r.already) closed++;
  }
  return { closed };
}

/** The month for management: every working day so far with its numbers, and every difference found. */
export async function monthReport(db, month = yerevanMonthStart(), today = yerevanToday()) {
  const [days, { rows: closed }, { rows: diffs }, totals] = await Promise.all([
    workingDaysOfMonth(db, month),
    db.query("SELECT to_char(day, 'YYYY-MM-DD') AS day, planned, counted, differences, left_over, finished_by IS NULL AS auto, task_id FROM stock_count_days WHERE day >= $1 AND day < ($1::date + interval '1 month')", [month]),
    db.query(
      `SELECT to_char(s.counted_day, 'YYYY-MM-DD') AS day, s.product_id, p.name, p.brand, p.unit AS size, s.counted_qty, COALESCE(s.expected_qty, 0) AS expected_qty,
              s.counted_qty - COALESCE(s.expected_qty, 0) AS difference, s.note, u.name AS counted_by
       FROM stock_counts s JOIN products p ON p.id = s.product_id LEFT JOIN users u ON u.id = s.counted_by
       WHERE s.month = $1 AND s.counted_at IS NOT NULL AND s.expected_qty IS NOT NULL AND s.counted_qty <> s.expected_qty
       ORDER BY s.counted_day DESC, lower(p.name)`,
      [month]
    ),
    db.query(
      `SELECT count(*)::int AS total, count(s.counted_at)::int AS counted FROM stock_counts s JOIN products p ON p.id = s.product_id
       WHERE s.month = $1 AND (p.active OR s.counted_at IS NOT NULL)`,
      [month]
    ).then((r) => r.rows[0]),
  ]);
  const byDay = new Map(closed.map((d) => [d.day, d]));
  const { rows: planned } = await db.query("SELECT to_char(planned_date, 'YYYY-MM-DD') AS day, count(*)::int AS n FROM stock_counts WHERE month = $1 GROUP BY planned_date", [month]);
  const plannedBy = new Map(planned.map((r) => [r.day, r.n]));
  const list = [];
  for (const day of days) {
    if (day > today) {
      list.push({ day, state: "future", planned: plannedBy.get(day) ?? 0 });
      continue;
    }
    const c = byDay.get(day);
    if (c) list.push({ day, state: c.left_over ? "not_finished" : "finished", ...c });
    else if (!plannedBy.get(day) && day !== today) list.push({ day, state: "none", planned: 0 }); // before the count started
    else list.push({ day, state: "open", planned: plannedBy.get(day) ?? 0, ...(day === today ? await dayNumbers(db, day) : {}) });
  }
  return { month, totals, days: list, differences: diffs };
}

/** The phone's time of a count as sent (plan X4): a time without a zone ("2026-12-20T10:00:00") is the phone's local time in Armenia
 *  (Yerevan, +04:00), never the server's UTC (review of X4). Anything else is passed on as it came (saveCount clamps it). */
export function deviceTime(value) {
  if (typeof value !== "string") return null;
  const v = value.slice(0, 40).trim();
  return /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) ? `${v.replace(" ", "T")}+04:00` : v || null;
}
