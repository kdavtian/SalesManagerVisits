// "Excel stopped" (plan step X1, owner 2026-12-24: the Excel uploads stopped for good, the last workbook reached the app on 2026-12-11).
// From the stop on the app is the only source of stock, sales and debt. One setting, app_settings.excel_stopped_at (+ the Excel's newest
// order day then, excel_last_order_day; migration 266). NULL = Excel still live: every rule works exactly as before.
// While it is set:
//   - the "not in Excel yet" windows (stock: orders/appStock.js, debt: money/liveDebt.js): what the app recorded after the stop counts
//     with no time limit (Excel will never hold it); what it recorded before keeps the old rule, frozen at the moment the setting was SET
//     (excel_stopped_set_at; review M1: the deploy set it 13 days after the stop, and measuring from the stop itself brought back to life
//     payments and purchases that had already expired);
//   - a manual stock edit after the stop is that product's new baseline (orders/appStock.js);
//   - every Excel push is refused (423, refuseWhileExcelStopped);
//   - a customer with no Excel row has an Excel debt of 0 (not "unknown"), so their app orders and payments make their debt;
//   - nothing dated after the stop is "missing from Excel", and the Excel-age alarms are silent (the cards say "Excel stopped on ...").
// The SQL fragments read the setting inside the query (always fresh); excelStopped() is the same for JS, kept for a minute and dropped
// at once when the setting changes here.
import { pool } from "../db/pool.js";

const SETTING = (col) => `(SELECT xs.${col} FROM app_settings xs WHERE xs.id = 1)`;
/** The moment Excel stopped (timestamptz), NULL while Excel is live. */
export const EXCEL_STOPPED_AT_SQL = SETTING("excel_stopped_at");
/** The newest order day Excel held when it stopped (date), NULL while Excel is live. */
export const EXCEL_LAST_ORDER_DAY_SQL = SETTING("excel_last_order_day");
/** When the stop was set (timestamptz): the clock at which the items before the stop stopped expiring. */
export const EXCEL_STOPPED_SET_AT_SQL = SETTING("excel_stopped_set_at");
/** The clock of the "not in Excel yet" windows for items BEFORE the stop: the moment the stop was set (never later than now), else now(). */
export const EXCEL_CLOCK_SQL = `COALESCE(LEAST(now(), CASE WHEN ${EXCEL_STOPPED_AT_SQL} IS NOT NULL THEN COALESCE(${EXCEL_STOPPED_SET_AT_SQL}, ${EXCEL_STOPPED_AT_SQL}) END), now())`;
/** The same as a Yerevan day. */
export const EXCEL_CLOCK_DAY_SQL = `((${EXCEL_CLOCK_SQL} AT TIME ZONE 'Asia/Yerevan')::date)`;
/** true when the moment `col` (timestamptz) is after the stop: Excel can never hold it. false while Excel is live. */
export const afterExcelStopSql = (col) => `COALESCE(${col} > ${EXCEL_STOPPED_AT_SQL}, false)`;
/** The same for a Yerevan day `col` (date): a day after the stop's day. */
export const afterExcelStopDaySql = (col) => `COALESCE(${col} > (${EXCEL_STOPPED_AT_SQL} AT TIME ZONE 'Asia/Yerevan')::date, false)`;
/** A return (alias `a`) the Excel has not booked: recorded_at empty -- or, once Excel is stopped, marked "recorded" BY HAND after the stop
 *  (third review H1: an old phone's "Recorded in Excel" tap must not erase its credit; Excel will never book it). Live: recorded_at empty. */
//  Fourth review M-1: also a mark of ANY kind after the stop on a return DECIDED after the stop -- the Excel's last workbook cannot hold it,
//  whatever wrote the mark (a hand link to an Excel order).
export const returnNotBookedSql = (a) => `(${a}.recorded_at IS NULL OR (COALESCE(${a}.recorded_at > ${EXCEL_STOPPED_AT_SQL}, false)
     AND (${a}.recorded_via = 'manual' OR COALESCE(COALESCE(${a}.decided_at, ${a}.requested_at) > ${EXCEL_STOPPED_AT_SQL}, false))))`;
/** A payment (alias p) made after the stop. */
export const PAYMENT_AFTER_EXCEL_STOP_SQL = afterExcelStopSql("p.payment_date");

// The moment of the stop from the sync log: the FIRST run of the newest workbook (a bot "Sync now" re-push of the same old file adds runs,
// it is not a newer Excel); the newest run without a file date (second review L2): that run itself. The same rule in migration 266.
export const STOP_MOMENT_SQL = `(CASE WHEN (SELECT r0.workbook_modified_at FROM erp_sync_runs r0 ORDER BY r0.at DESC, r0.id DESC LIMIT 1) IS NULL
                         THEN (SELECT max(at) FROM erp_sync_runs)
                         ELSE (SELECT min(r.at) FROM erp_sync_runs r WHERE r.workbook_modified_at = (SELECT max(workbook_modified_at) FROM erp_sync_runs)) END)`;
/** true when the Yerevan day `col` (date) is after the Excel's last order day of the stop: Excel can never hold it. false while live. */
export const afterExcelLastOrderDaySql = (col) => `COALESCE(${col} > ${EXCEL_LAST_ORDER_DAY_SQL}, false)`;

const TTL_MS = 60 * 1000;
let cached = null; // { value, at }

const dayText = (d) => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

async function read(db) {
  const { rows } = await db.query(
    `SELECT s.excel_stopped_at AS at, to_char(s.excel_last_order_day, 'YYYY-MM-DD') AS last_order_day,
            to_char((s.excel_stopped_at AT TIME ZONE 'Asia/Yerevan')::date, 'YYYY-MM-DD') AS day, u.name AS by_name,
            to_char((LEAST(now(), COALESCE(s.excel_stopped_set_at, s.excel_stopped_at)) AT TIME ZONE 'Asia/Yerevan')::date, 'YYYY-MM-DD') AS clock_day
       FROM app_settings s LEFT JOIN users u ON u.id = s.excel_stopped_by WHERE s.id = 1`
  );
  const r = rows[0];
  if (!r?.at) return null;
  return { at: r.at, day: r.day, lastOrderDay: dayText(r.last_order_day), byName: r.by_name ?? null, clockDay: r.clock_day };
}

/** { at, day, lastOrderDay, byName, clockDay (the Yerevan day of EXCEL_CLOCK_SQL) } while Excel is stopped, else null. Kept for a minute; setExcelStopped() refreshes it. */
export async function excelStopped(db = pool) {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  const value = await read(db);
  cached = { value, at: Date.now() };
  return value;
}

/** Drop the kept value (a test that writes the setting directly). */
export function forgetExcelStopped() {
  cached = null;
}

/**
 * Stop (stopped = true) or restart (false) Excel. Stopping takes the first sync of the newest workbook (STOP_MOMENT_SQL; now when none)
 * and the newest order day Excel held (the day before the stop when it held none). Stopping again keeps the first stop.
 */
export async function setExcelStopped(db, { stopped, userId = null }) {
  // a pool: one transaction of its own (the stop and the Cashflow rows it implies commit together); a client: the caller's transaction
  if (stopped && typeof db.release !== "function" && typeof db.connect === "function") {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await setExcelStopped(client, { stopped, userId });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
      cached = null;
    }
    // once more after the commit (third review 4): an approval that committed while the stop's transaction ran was not seen by it
    await db.query("SELECT payment_cash_backfill()");
    return excelStopped(db);
  }
  try {
    if (stopped) {
      await db.query(
        `UPDATE app_settings s
            SET excel_stopped_at = x.at,
                excel_last_order_day = COALESCE((SELECT max(order_date) FROM erp_order_lines WHERE order_date <= (x.at AT TIME ZONE 'Asia/Yerevan')::date),
                                                (x.at AT TIME ZONE 'Asia/Yerevan')::date - 1),
                excel_stopped_by = $1, excel_stopped_set_at = now()
           FROM (SELECT COALESCE(${STOP_MOMENT_SQL}, now()) AS at) x
          WHERE s.id = 1 AND s.excel_stopped_at IS NULL`,
        [userId]
      );
      // plan X2: the approved payments the Excel never got get their Cashflow row now (migration 267 payment_cash_backfill; a stop set later
      // than its moment, or set again, fills the gap; nothing twice)
      await db.query("SELECT payment_cash_backfill()");
    } else {
      await db.query("UPDATE app_settings SET excel_stopped_at = NULL, excel_last_order_day = NULL, excel_stopped_set_at = NULL, excel_stopped_by = $1 WHERE id = 1", [userId]);
    }
  } finally {
    cached = null; // also when it failed (third review 7)
  }
  return excelStopped(db);
}

/** Settings: { excel_stopped, last_sync_at } (the last sync = the moment a stop would take). */
export async function excelStoppedStatus(db = pool) {
  forgetExcelStopped();
  const [stopped, { rows }] = await Promise.all([excelStopped(db), db.query("SELECT max(at) AS last_sync_at FROM erp_sync_runs")]);
  return { excel_stopped: presentExcelStopped(stopped), last_sync_at: rows[0]?.last_sync_at ?? null };
}

/** Express middleware for every Excel push (and "Sync now"): refused with 423 while Excel is stopped, nothing changes (like erpSyncPause.js). */
export async function refuseWhileExcelStopped(_req, res, next) {
  try {
    if (await excelStopped()) return res.status(423).json({ error: EXCEL_STOPPED_REFUSAL, code: "excel_stopped" });
  } catch (err) {
    return next(err);
  }
  next();
}
export const EXCEL_STOPPED_REFUSAL = "Excel is marked stopped; an admin/CEO can undo it in Settings";

/** For the screens: { at, day, last_order_day, by_name } or null. */
export function presentExcelStopped(s) {
  return s ? { at: s.at, day: s.day, last_order_day: s.lastOrderDay, by_name: s.byName } : null;
}
