// One person, two linked sides (docs/staff-roadmap.md, point 8; owner, 2026-12-06: the admin "team member" and the Staff "person" were two
// lists nothing kept in step). Admin = the login and what it may open; Staff = the pay. This module is the link between them:
//   - a new sales rep login gets its Staff record at once (no pay yet: salary 0, no percentage -- the pay is set in Staff); a person of the
//     same name already in Staff without a login is linked instead of being made twice;
//   - a login that has LEFT sets the person's last working day in Staff; switched back on in the same month, the person works again.
//     A pause is leave, not leaving: Staff is not touched (the days are marked in the timesheet);
//   - the name is typed once, in Admin: when the login is renamed, the linked Staff person follows.
// Every function runs inside the caller's transaction (db) and writes the person's History like any other Staff change.
import { logStaffChange, payFieldsOf } from "./staffAudit.js";
import { recordPayTerms } from "../money/salaryHistory.js";
import { recordPayRule } from "../money/payRules.js";
import { yerevanToday } from "../utils/yerevanDate.js";

const COLS = "id, user_id, name, position, active, start_date::text AS start_date, end_date::text AS end_date, fixed_salary_amd::float8 AS fixed_salary_amd, commission_basis, commission_pct::float8 AS commission_pct";
// the roles whose login brings a Staff record with it
export const STAFF_WITH_LOGIN = ["sales_manager"];

/**
 * A new (or newly made) sales rep login: its Staff record, unless the login is linked already or is switched off.
 * -> the staff id made or linked | null
 */
export async function staffForLogin(db, user, actor) {
  if (!STAFF_WITH_LOGIN.includes(user.role) || (user.status && user.status !== "active")) return null;
  const { rows: linked } = await db.query("SELECT 1 FROM staff_members WHERE user_id = $1", [user.id]);
  if (linked.length) return null;
  // the same person typed into Staff earlier, without a login: exactly one working person of that name -> linked, never made twice
  // (two rows with one position would tie on every salary row, and it would be on nobody's)
  const { rows: same } = await db.query(
    "SELECT id, name FROM staff_members WHERE user_id IS NULL AND active AND lower(btrim(name)) = lower(btrim($1)) FOR UPDATE",
    [user.name]
  );
  if (same.length === 1) {
    await db.query("UPDATE staff_members SET user_id = $2, updated_at = now() WHERE id = $1", [same[0].id, user.id]);
    await logStaffChange(db, { staffId: same[0].id, staffName: same[0].name, action: "pay_settings_changed", before: { user_id: null }, after: { user_id: user.id }, actor });
    return same[0].id;
  }
  if (same.length > 1) return null; // which one is not ours to guess: linked by hand in Staff
  const { rows } = await db.query(
    `INSERT INTO staff_members (user_id, name, position, kind, start_date) VALUES ($1, $2, $3, 'rep', $4) RETURNING ${COLS}`,
    [user.id, user.name, String(user.position ?? "").trim() || user.role_title || "Sales rep", yerevanToday()]
  );
  await logStaffChange(db, { staffId: rows[0].id, staffName: rows[0].name, action: "person_created", after: payFieldsOf(rows[0]), actor });
  // the rule (salary 0, no %) from the start month's 1st: the pay typed later in Staff can start on any day of it or after
  await recordPayRule(db, rows[0].id, {}, { fromDate: `${rows[0].start_date.slice(0, 7)}-01`, actorId: actor?.id ?? null, previous: rows[0] });
  await recordPayTerms(db, rows[0].id, rows[0], { month: rows[0].start_date.slice(0, 7), actorId: actor?.id ?? null });
  return rows[0].id;
}

/**
 * The login's status changed (`was` -> `status`). Left ('offboarded'): the linked person's last working day is today. Back on after
 * leaving: the person works again -- only when the last day is in this month, so no earlier month is rewritten (a return after a longer
 * time is a decision about dates, made in Staff). A pause changes nothing here.
 * -> null (no linked person, or nothing to change) | { staff_id, active, end_date } | { staff_id, check: true } (set the dates in Staff)
 */
export async function loginStatusToStaff(db, userId, was, status, actor) {
  if (was === status || (status !== "offboarded" && was !== "offboarded")) return null;
  const { rows } = await db.query(`SELECT ${COLS} FROM staff_members WHERE user_id = $1 FOR UPDATE`, [userId]);
  const p = rows[0];
  if (!p) return null;
  const today = yerevanToday();
  let next = null;
  if (status === "offboarded") {
    if (!p.active) return null;
    // the last day: today (the start day for somebody who leaves before they started); an end date already typed is kept
    next = { active: false, end_date: p.end_date ?? [today, p.start_date ?? ""].sort().at(-1) };
  } else if (status === "active") {
    if (p.active) return null;
    if (p.end_date && p.end_date < `${today.slice(0, 7)}-01`) return { staff_id: p.id, check: true };
    next = { active: true, end_date: p.end_date && p.end_date <= today ? null : p.end_date };
  }
  if (!next) return null;
  await db.query("UPDATE staff_members SET active = $2, end_date = $3, updated_at = now() WHERE id = $1", [p.id, next.active, next.end_date]);
  const before = {};
  const after = {};
  for (const k of ["active", "end_date"]) if (p[k] !== next[k]) { before[k] = p[k]; after[k] = next[k]; }
  await logStaffChange(db, { staffId: p.id, staffName: p.name, action: "pay_settings_changed", before, after, reason: `Admin, Team: ${status}`, actor });
  return { staff_id: p.id, ...next };
}

/** The login was renamed (`was` -> `name`): the linked person carries the new name, and their History says so. */
export async function loginNameToStaff(db, userId, was, name, actor) {
  if (was === name) return;
  const { rows } = await db.query("SELECT id, name FROM staff_members WHERE user_id = $1 AND name <> $2 FOR UPDATE", [userId, name]);
  if (!rows[0]) return;
  await db.query("UPDATE staff_members SET name = $2, updated_at = now() WHERE id = $1", [rows[0].id, name]);
  await logStaffChange(db, { staffId: rows[0].id, staffName: name, action: "pay_settings_changed", before: { name: rows[0].name }, after: { name }, actor });
}

/** The name of a login (the name a person linked to it carries), or null. */
export async function loginName(db, userId) {
  if (!userId) return null;
  const { rows } = await db.query("SELECT name FROM users WHERE id = $1", [userId]);
  return rows[0]?.name ?? null;
}

/**
 * The login is being deleted: a Staff record that was only ever its empty shell (no pay set, no day marked, nothing added or paid) goes
 * with it; a person with any pay history stays, unlinked. Call before the user row is deleted.
 */
export async function dropEmptyStaffOf(db, userId) {
  await db.query(
    `DELETE FROM staff_members s WHERE s.user_id = $1 AND s.fixed_salary_amd = 0 AND s.commission_basis = 'none'
       AND NOT EXISTS (SELECT 1 FROM staff_pay_rules r WHERE r.staff_id = s.id AND (r.fixed_salary_amd <> 0 OR r.commission_basis <> 'none'))
        AND NOT EXISTS (SELECT 1 FROM staff_days d WHERE d.staff_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM staff_pay_items i WHERE i.staff_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM staff_assignments a WHERE a.staff_id = s.id)`,
    [userId]
  );
}
