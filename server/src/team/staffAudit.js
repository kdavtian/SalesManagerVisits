// Staff pay history (improvement plan 1.8, owner 2026-11-29: "log only"). Who may edit pay does not change (admin, CEO, accountant:
// canManageStaff); every change to a person's pay settings and every premium / bonus / deduction added or removed is written to staff_audit
// (migrations/235_staff_audit.sql) with who, when, before, after and the reason when one is given. Admin and the CEO read it in the person's
// "History" sheet (seesStaffHistory). Writes run inside the caller's transaction, so a change and its log line are saved together or not at all.
import { pool } from "../db/pool.js";

// The person's fields that change what they are paid: a change to any of them is logged. The login decides which visits and bonus claims
// count, the position which Cashflow salary rows are theirs, and so can the name (a salary row is matched by it when no key does). Boss,
// notes and the birthday are not pay.
export const PAY_FIELDS = [
  "name",
  "user_id",
  "position",
  "fixed_salary_amd",
  "commission_basis",
  "commission_pct",
  "commission_channels",
  "commission_all_channels",
  "commission_excluded",
  "visit_based",
  "min_visit_pct",
  "paid_dayoffs_per_month",
  "pay_keys",
  "start_date",
  "end_date",
  "active",
];

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const norm = (k, v) => (v == null ? null : k === "fixed_salary_amd" || k === "commission_pct" ? Number(v) : v instanceof Date ? v.toISOString().slice(0, 10) : v);

// { before, after } holding only the pay fields that `next` really changes on `row` (null when nothing pay-related changes).
export function payDiff(row, next) {
  const before = {};
  const after = {};
  for (const k of PAY_FIELDS) {
    if (next[k] === undefined) continue;
    const a = norm(k, row?.[k]);
    const b = norm(k, next[k]);
    if (!same(a, b)) {
      before[k] = a;
      after[k] = b;
    }
  }
  return Object.keys(after).length ? { before, after } : null;
}

// The pay fields of a row (a new person's starting pay, a deleted person's last pay).
export function payFieldsOf(row) {
  const out = {};
  for (const k of PAY_FIELDS) if (row?.[k] !== undefined) out[k] = norm(k, row[k]);
  return out;
}

export const cleanReason = (x) => (typeof x === "string" ? x.trim().slice(0, 300) || null : null);

export async function logStaffChange(db, { staffId = null, staffName = null, action, itemId = null, before = null, after = null, reason = null, actor }) {
  await db.query(
    `INSERT INTO staff_audit (staff_id, staff_name, action, item_id, before, after, reason, actor_id, actor_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT name FROM users WHERE id = $8))`,
    [staffId, staffName, action, itemId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, cleanReason(reason), actor?.id ?? null]
  );
}

// Sets a claim's "not a duplicate" mark and logs it on the person whose login holds the claim. Only an approved / paid claim (the ones payroll
// counts) of a person on the staff list: otherwise "not_found" (unknown claim or nobody on staff, whose log would read as company-wide) or
// "not_counted" (pending / rejected / on hold).
export async function setClaimNotDuplicate(db, claimId, value, { reason = null, actor }) {
  const { rows } = await db.query("SELECT id, user_id, amount_amd, status, payroll_not_duplicate FROM bonus_reward_claims WHERE id = $1 FOR UPDATE", [claimId]);
  const c = rows[0];
  if (!c) return "not_found";
  const { rows: people } = await db.query("SELECT id, name FROM staff_members WHERE user_id = $1", [c.user_id]);
  if (!people[0]) return "not_found";
  if (!["approved", "paid"].includes(c.status)) return "not_counted";
  if (c.payroll_not_duplicate === value) return "ok";
  await db.query(
    "UPDATE bonus_reward_claims SET payroll_not_duplicate = $2, payroll_not_duplicate_by = $3, payroll_not_duplicate_at = now() WHERE id = $1",
    [claimId, value, actor?.id ?? null]
  );
  await logStaffChange(db, {
    staffId: people[0].id,
    staffName: people[0].name,
    action: value ? "claim_not_duplicate" : "claim_duplicate_again",
    before: { claim_id: c.id, amount_amd: Number(c.amount_amd), not_duplicate: c.payroll_not_duplicate },
    after: { claim_id: c.id, amount_amd: Number(c.amount_amd), not_duplicate: value },
    reason,
    actor,
  });
  return "ok";
}

export async function staffNameOf(db, staffId) {
  const { rows } = await db.query("SELECT name FROM staff_members WHERE id = $1", [staffId]);
  return rows[0]?.name ?? null;
}

// Every pay item of a person, removed ones included: written into the log when the person is deleted (the items go with the person's row).
export async function allItemsOf(db, staffId) {
  const { rows } = await db.query(
    `SELECT id, kind, amount_amd::float8 AS amount_amd, to_char(month, 'YYYY-MM') AS month, note, deleted_at IS NOT NULL AS removed
     FROM staff_pay_items WHERE staff_id = $1 ORDER BY month, id`,
    [staffId]
  );
  return rows;
}

// Newest first. Company-wide rule changes (staff_id NULL) are shown on every person's history: they change everybody's pay.
export async function staffHistory(staffId, { limit = 500, db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT a.id, a.staff_id, a.staff_name, a.action, a.item_id, a.before, a.after, a.reason, a.created_at,
            COALESCE(u.name, a.actor_name) AS actor_name
     FROM staff_audit a LEFT JOIN users u ON u.id = a.actor_id
     WHERE a.staff_id = $1 OR a.staff_id IS NULL
     ORDER BY a.created_at DESC, a.id DESC LIMIT $2`,
    [staffId, limit]
  );
  return rows;
}

// Runs fn(client) in one transaction.
export async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
