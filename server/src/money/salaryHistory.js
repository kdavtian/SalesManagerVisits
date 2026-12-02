// Pay terms by month (owner, 2026-12-02: "salary changes apply from the month they're changed; past months keep the salary they had").
// staff_salary_history (migration 237) holds one row per month a person's fixed salary or commission % changed; payroll reads the terms in
// force for the month it computes. staff_members keeps the current values. The change itself is logged in staff_audit by the caller.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";

const firstOf = (month) => `${month}-01`;
const PAY_FIELDS = ["fixed_salary_amd", "commission_pct"];

/** The terms of `month` ("YYYY-MM") from a person's rows [{ effective_month: "YYYY-MM-DD", fixed_salary_amd, commission_pct }]: the latest row
 *  that started on or before the month; before the first row, the first row (a month before anything was recorded); no rows -> null. */
export function termsInForce(rows, month) {
  if (!rows?.length) return null;
  const sorted = [...rows].sort((a, b) => String(a.effective_month).localeCompare(String(b.effective_month)));
  const key = firstOf(month);
  let pick = sorted[0];
  for (const r of sorted) if (String(r.effective_month).slice(0, 10) <= key) pick = r;
  return { fixed_salary_amd: Number(pick.fixed_salary_amd), commission_pct: Number(pick.commission_pct), effective_month: String(pick.effective_month).slice(0, 7) };
}

const HISTORY_COLS = "staff_id, effective_month::text AS effective_month, fixed_salary_amd::float8 AS fixed_salary_amd, commission_pct::float8 AS commission_pct";

export async function payTermsOf(staffId, month, db = pool) {
  const { rows } = await db.query(`SELECT ${HISTORY_COLS} FROM staff_salary_history WHERE staff_id = $1`, [staffId]);
  return termsInForce(rows, month);
}

/** The history rows of many people in one query: Map(staff id -> rows); a person without rows is absent (the payroll list reads it once). */
export async function payHistoryOf(staffIds, db = pool) {
  const out = new Map();
  if (!staffIds.length) return out;
  const { rows } = await db.query(`SELECT ${HISTORY_COLS} FROM staff_salary_history WHERE staff_id = ANY($1::int[])`, [staffIds]);
  for (const r of rows) {
    if (!out.has(r.staff_id)) out.set(r.staff_id, []);
    out.get(r.staff_id).push(r);
  }
  return out;
}

/** The person row with the fixed salary and commission % of `month` (the row itself when no history exists, e.g. a person added by SQL).
 *  rows: the person's history rows when already loaded (payHistoryOf), else they are read here. */
export async function withTermsOf(staff, month, db = pool, rows = null) {
  const terms = rows ? termsInForce(rows, month) : await payTermsOf(staff.id, month, db);
  return terms ? { ...staff, fixed_salary_amd: terms.fixed_salary_amd, commission_pct: terms.commission_pct } : staff;
}

// The month a change may take effect from (owner review, 2026-12-02): this month (Yerevan) or the one before -- for a typo, or a raise decided
// early in the month for the month before. Returns "YYYY-MM", or null for anything else.
export function allowedEffectiveMonth(value, today = yerevanToday()) {
  const now = today.slice(0, 7);
  const [y, m] = now.split("-").map(Number);
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  return value === now || value === prev ? value : null;
}

/** Records the person's current terms as in force from `month` (default: this month, Yerevan) and for every later month already recorded.
 *  previous: the person's terms BEFORE this change ({ fixed_salary_amd, commission_pct, start_date }). When the person has no history yet (added
 *  by SQL, or before migration 237 reached them), those old terms are first written from their start month (or 2000-01), so a first edit never
 *  rewrites past months. Runs inside the caller's transaction. Returns the month the terms start. */
export async function recordPayTerms(db, staffId, terms, { month = yerevanToday().slice(0, 7), actorId = null, previous = null, fields = PAY_FIELDS } = {}) {
  const from = firstOf(month);
  if (previous) {
    const { rows } = await db.query("SELECT 1 FROM staff_salary_history WHERE staff_id = $1 LIMIT 1", [staffId]);
    if (!rows.length) {
      const start = previous.start_date ? `${String(previous.start_date).slice(0, 7)}-01` : "2000-01-01";
      await db.query(
        `INSERT INTO staff_salary_history (staff_id, effective_month, fixed_salary_amd, commission_pct) VALUES ($1, $2, $3, $4)
         ON CONFLICT (staff_id, effective_month) DO NOTHING`,
        [staffId, start, Number(previous.fixed_salary_amd) || 0, Number(previous.commission_pct) || 0]
      );
    }
  }
  // Only the fields that changed are written (Codex review, 2026-12-02): backdating a commission-only change to last month must not also carry
  // this month's salary raise into last month. The month's own row starts from the terms in force for that month, then gets the changed fields;
  // later months keep their own value of every other field.
  const changed = PAY_FIELDS.filter((f) => fields.includes(f));
  if (!changed.length) return month;
  const { rows: existing } = await db.query(`SELECT ${HISTORY_COLS} FROM staff_salary_history WHERE staff_id = $1 FOR UPDATE`, [staffId]);
  const base = termsInForce(existing, month) ?? { fixed_salary_amd: Number(terms.fixed_salary_amd) || 0, commission_pct: Number(terms.commission_pct) || 0 };
  const row = { ...base };
  for (const f of changed) row[f] = Number(terms[f]) || 0;
  await db.query(
    `INSERT INTO staff_salary_history (staff_id, effective_month, fixed_salary_amd, commission_pct, changed_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (staff_id, effective_month) DO UPDATE SET ${changed.map((f) => `${f} = EXCLUDED.${f}`).join(", ")}, changed_by = EXCLUDED.changed_by, changed_at = now()`,
    [staffId, from, row.fixed_salary_amd, row.commission_pct, actorId]
  );
  // a row for a later month (a raise already recorded this month, or a start date still ahead) takes the changed fields only
  await db.query(
    `UPDATE staff_salary_history SET ${changed.map((f, i) => `${f} = $${i + 3}`).join(", ")}, changed_by = $${changed.length + 3}, changed_at = now()
      WHERE staff_id = $1 AND effective_month > $2`,
    [staffId, from, ...changed.map((f) => Number(terms[f]) || 0), actorId]
  );
  return month;
}
