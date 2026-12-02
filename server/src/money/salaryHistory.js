// Pay terms by month (owner, 2026-12-02: "salary changes apply from the month they're changed; past months keep the salary they had").
// staff_salary_history (migration 237) holds one row per month a person's fixed salary or commission % changed; payroll reads the terms in
// force for the month it computes. staff_members keeps the current values. The change itself is logged in staff_audit by the caller.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";

const firstOf = (month) => `${month}-01`;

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

export async function payTermsOf(staffId, month, db = pool) {
  const { rows } = await db.query(
    "SELECT effective_month::text AS effective_month, fixed_salary_amd::float8 AS fixed_salary_amd, commission_pct::float8 AS commission_pct FROM staff_salary_history WHERE staff_id = $1",
    [staffId]
  );
  return termsInForce(rows, month);
}

/** The person row with the fixed salary and commission % of `month` (the row itself when no history exists, e.g. a person added by SQL). */
export async function withTermsOf(staff, month, db = pool) {
  const terms = await payTermsOf(staff.id, month, db);
  return terms ? { ...staff, fixed_salary_amd: terms.fixed_salary_amd, commission_pct: terms.commission_pct } : staff;
}

/** Records the person's current terms as in force from `month` (default: this month, Yerevan) and for every later month already recorded.
 *  Runs inside the caller's transaction. Returns the month the terms start. */
export async function recordPayTerms(db, staffId, { fixed_salary_amd, commission_pct }, { month = yerevanToday().slice(0, 7), actorId = null } = {}) {
  const from = firstOf(month);
  await db.query(
    `INSERT INTO staff_salary_history (staff_id, effective_month, fixed_salary_amd, commission_pct, changed_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (staff_id, effective_month) DO UPDATE SET fixed_salary_amd = EXCLUDED.fixed_salary_amd, commission_pct = EXCLUDED.commission_pct,
       changed_by = EXCLUDED.changed_by, changed_at = now()`,
    [staffId, from, Number(fixed_salary_amd) || 0, Number(commission_pct) || 0, actorId]
  );
  // a row for a later month (a person whose start date is still ahead) would otherwise bring the old terms back from that month
  await db.query(
    "UPDATE staff_salary_history SET fixed_salary_amd = $3, commission_pct = $4, changed_by = $5, changed_at = now() WHERE staff_id = $1 AND effective_month > $2",
    [staffId, from, Number(fixed_salary_amd) || 0, Number(commission_pct) || 0, actorId]
  );
  return month;
}
