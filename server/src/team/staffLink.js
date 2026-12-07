// One person, two linked sides (docs/staff-roadmap.md, point 8; owner, 2026-12-06: the admin "team member" and the Staff "person" were two
// lists nothing kept in step). Admin = the login and what it may open; Staff = the pay. This module is the link between them:
//   - a new sales rep login gets its Staff record at once (no pay yet: salary 0, no percentage -- the pay is set in Staff);
//   - a login that is paused or has left sets the person's last working day in Staff; switched back on, the person works again;
//   - the name is typed once, in Admin: the linked Staff record follows it.
// Every function runs inside the caller's transaction (db) and writes the person's History like any other Staff change.
import { logStaffChange, payFieldsOf } from "./staffAudit.js";
import { recordPayTerms } from "../money/salaryHistory.js";
import { yerevanToday } from "../utils/yerevanDate.js";

const COLS = "id, user_id, name, position, active, start_date::text AS start_date, end_date::text AS end_date, fixed_salary_amd::float8 AS fixed_salary_amd, commission_basis, commission_pct::float8 AS commission_pct";
// the roles whose login brings a Staff record with it
export const STAFF_WITH_LOGIN = ["sales_manager"];

/** A new (or newly made) sales rep login: its Staff record, unless the login is linked already. -> the new staff id | null */
export async function staffForLogin(db, user, actor) {
  if (!STAFF_WITH_LOGIN.includes(user.role)) return null;
  const { rows } = await db.query(
    `INSERT INTO staff_members (user_id, name, position, kind, start_date)
     SELECT $1, $2, $3, 'rep', $4 WHERE NOT EXISTS (SELECT 1 FROM staff_members WHERE user_id = $1)
     RETURNING ${COLS}`,
    [user.id, user.name, String(user.position ?? "").trim() || user.role_title || "Sales rep", yerevanToday()]
  );
  if (!rows[0]) return null;
  await logStaffChange(db, { staffId: rows[0].id, staffName: rows[0].name, action: "person_created", after: payFieldsOf(rows[0]), actor });
  await recordPayTerms(db, rows[0].id, rows[0], { month: rows[0].start_date.slice(0, 7), actorId: actor?.id ?? null });
  return rows[0].id;
}

/**
 * The login was paused / has left (status <> 'active'), or was switched back on: the linked person stops / works again.
 * -> null (no linked person, or nothing to change) | { staff_id, active, end_date }
 */
export async function loginStatusToStaff(db, userId, status, actor) {
  const { rows } = await db.query(`SELECT ${COLS} FROM staff_members WHERE user_id = $1 FOR UPDATE`, [userId]);
  const p = rows[0];
  if (!p) return null;
  const today = yerevanToday();
  let next = null;
  if (status !== "active" && p.active) {
    // the last day: today (the start day for somebody switched off before they started); an end date already typed is kept
    next = { active: false, end_date: p.end_date ?? [today, p.start_date ?? ""].sort().at(-1) };
  } else if (status === "active" && !p.active) {
    // working again: an end date that has passed would keep them unpaid
    next = { active: true, end_date: p.end_date && p.end_date <= today ? null : p.end_date };
  }
  if (!next) return null;
  await db.query("UPDATE staff_members SET active = $2, end_date = $3, updated_at = now() WHERE id = $1", [p.id, next.active, next.end_date]);
  const before = {};
  const after = {};
  for (const k of ["active", "end_date"]) if (p[k] !== next[k]) { before[k] = p[k]; after[k] = next[k]; }
  await logStaffChange(db, { staffId: p.id, staffName: p.name, action: "pay_settings_changed", before, after, reason: `login: ${status}`, actor });
  return { staff_id: p.id, ...next };
}

/** The login was renamed: the linked person carries the same name. */
export async function loginNameToStaff(db, userId, name) {
  await db.query("UPDATE staff_members SET name = $2, updated_at = now() WHERE user_id = $1 AND name <> $2", [userId, name]);
}

/** The name of a login (the name a person linked to it carries), or null. */
export async function loginName(db, userId) {
  if (!userId) return null;
  const { rows } = await db.query("SELECT name FROM users WHERE id = $1", [userId]);
  return rows[0]?.name ?? null;
}
