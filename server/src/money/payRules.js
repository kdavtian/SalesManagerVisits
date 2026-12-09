// Pay rules by day (staff roadmap step C, points 9 + 11; owner's answers 2026-12-09). One dated rule per person (staff_pay_rules,
// migration 242): salary, % basis and %, the visit rule and its minimum %, paid days off. The rule of a day = the latest rule that started
// on or before it; before the first rule, the first rule. A change starts on a day (any day; the screen warns before a day that reaches
// into last month or earlier) and never rewrites the days before it. staff_members keeps the rule in force TODAY: lists, the visit plan
// screen and older code read it there (syncTodayRule, and the daily job for rules that start later).
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";

export const RULE_FIELDS = Object.freeze(["fixed_salary_amd", "commission_basis", "commission_pct", "visit_based", "min_visit_pct", "paid_dayoffs_per_month"]);

const COLS = `id, staff_id, from_date::text AS from_date, to_date::text AS to_date, fixed_salary_amd::float8 AS fixed_salary_amd, commission_basis,
  commission_pct::float8 AS commission_pct, visit_based, min_visit_pct, paid_dayoffs_per_month, changed_by, changed_at`;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A person's rule fields only (numbers as numbers). */
export function ruleFieldsOf(r) {
  return {
    fixed_salary_amd: Number(r.fixed_salary_amd) || 0,
    commission_basis: r.commission_basis ?? "none",
    commission_pct: Number(r.commission_pct) || 0,
    visit_based: r.visit_based === true,
    min_visit_pct: r.min_visit_pct == null ? null : Number(r.min_visit_pct),
    paid_dayoffs_per_month: Number(r.paid_dayoffs_per_month) || 0,
  };
}

const sortRules = (rules) => [...rules].filter((r) => !r.to_date).sort((a, b) => String(a.from_date).localeCompare(String(b.from_date)));

/** The rule in force on `day` from a person's rules (any order); null when there are none. */
export function ruleOn(rules, day) {
  const sorted = sortRules(rules ?? []);
  if (!sorted.length) return null;
  let pick = sorted[0];
  for (const r of sorted) if (String(r.from_date).slice(0, 10) <= day) pick = r;
  return pick;
}

/** The rules of a month as day ranges: [{ from, to, rule }] covering every day of [start, end] in order; a range per rule that changes. */
export function ruleSpans(rules, start, end) {
  const sorted = sortRules(rules ?? []);
  if (!sorted.length) return [];
  const out = [];
  let from = start;
  let rule = ruleOn(sorted, start);
  for (const r of sorted) {
    const d = String(r.from_date).slice(0, 10);
    if (d <= start || d > end || r === rule) continue;
    out.push({ from, to: dayBefore(d), rule });
    from = d;
    rule = r;
  }
  out.push({ from, to: end, rule });
  return out;
}

export function dayBefore(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** Every rule of these people in one query: Map(staff id -> rules, oldest first). */
export async function rulesOf(staffIds, db = pool) {
  const out = new Map();
  if (!staffIds.length) return out;
  const { rows } = await db.query(`SELECT ${COLS} FROM staff_pay_rules WHERE staff_id = ANY($1::int[]) ORDER BY staff_id, from_date, id`, [staffIds]);
  for (const r of rows) {
    if (!out.has(r.staff_id)) out.set(r.staff_id, []);
    out.get(r.staff_id).push(r);
  }
  return out;
}

/** "YYYY-MM-DD" (or the old app's "YYYY-MM" = its 1st) -> the day, or null. Any real day from 2000 on is accepted (owner, 2026-12-09:
 *  any day, the screen warns first). */
export function cleanFromDate(value) {
  const v = String(value ?? "").trim();
  const day = /^\d{4}-\d{2}$/.test(v) ? `${v}-01` : v;
  if (!DAY.test(day) || day < "2000-01-01") return null;
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day ? null : day;
}

/** Records a rule change: from `fromDate` on, the person's rule = the rule in force that day with `changed` fields set; rules that start
 *  later keep their own values except the changed fields (a later raise already typed keeps its salary when only the % changes now, and
 *  takes the new %). A person without rules (added by SQL) first gets `previous` from their start month (or 2000-01-01), so the first
 *  change never rewrites earlier days. Runs inside the caller's transaction; returns the from date. */
export async function recordPayRule(db, staffId, changed, { fromDate, actorId = null, previous = null } = {}) {
  const fields = RULE_FIELDS.filter((f) => f in changed);
  const { rows: existing } = await db.query(`SELECT ${COLS} FROM staff_pay_rules WHERE staff_id = $1 ORDER BY from_date FOR UPDATE`, [staffId]);
  let rules = existing;
  if (!rules.length) {
    const base = ruleFieldsOf(previous ?? changed);
    const start = previous?.start_date ? `${String(previous.start_date).slice(0, 7)}-01` : "2000-01-01";
    const { rows } = await db.query(
      `INSERT INTO staff_pay_rules (staff_id, from_date, ${RULE_FIELDS.join(", ")}) VALUES ($1, $2, ${RULE_FIELDS.map((_, i) => `$${i + 3}`).join(", ")}) RETURNING ${COLS}`,
      [staffId, start, ...RULE_FIELDS.map((f) => base[f])]
    );
    rules = rows;
  }
  if (!fields.length) return fromDate;
  const next = { ...ruleFieldsOf(ruleOn(rules, fromDate)) };
  for (const f of fields) next[f] = ruleFieldsOf({ ...next, [f]: changed[f] })[f];
  await db.query(
    `INSERT INTO staff_pay_rules (staff_id, from_date, ${RULE_FIELDS.join(", ")}, changed_by) VALUES ($1, $2, ${RULE_FIELDS.map((_, i) => `$${i + 3}`).join(", ")}, $${RULE_FIELDS.length + 3})
     ON CONFLICT (staff_id, from_date) WHERE to_date IS NULL DO UPDATE SET ${fields.map((f) => `${f} = EXCLUDED.${f}`).join(", ")}, changed_by = EXCLUDED.changed_by, changed_at = now()`,
    [staffId, fromDate, ...RULE_FIELDS.map((f) => next[f]), actorId]
  );
  await db.query(
    `UPDATE staff_pay_rules SET ${fields.map((f, i) => `${f} = $${i + 3}`).join(", ")}, changed_by = $${fields.length + 3}, changed_at = now()
      WHERE staff_id = $1 AND from_date > $2 AND to_date IS NULL`,
    [staffId, fromDate, ...fields.map((f) => next[f]), actorId]
  );
  return fromDate;
}

/** staff_members gets the rule in force today (Yerevan) for these people (all when ids is null); recentDays: only people whose rule started
 *  in the last N days (the hourly job). Returns how many rows changed. */
export async function syncTodayRule(db = pool, ids = null, today = yerevanToday(), { recentDays = null } = {}) {
  const { rowCount } = await db.query(
    `UPDATE staff_members s SET ${RULE_FIELDS.map((f) => `${f} = r.${f}`).join(", ")}, updated_at = now()
       FROM (SELECT DISTINCT ON (staff_id) staff_id, ${RULE_FIELDS.join(", ")} FROM staff_pay_rules
              WHERE to_date IS NULL AND ($2::int[] IS NULL OR staff_id = ANY($2::int[]))
                AND ($3::int IS NULL OR staff_id IN (SELECT staff_id FROM staff_pay_rules WHERE to_date IS NULL AND from_date BETWEEN $1::date - $3::int AND $1::date))
              ORDER BY staff_id, (from_date <= $1::date) DESC, CASE WHEN from_date <= $1::date THEN from_date END DESC NULLS LAST, from_date) r
      WHERE s.id = r.staff_id AND (${RULE_FIELDS.map((f) => `s.${f} IS DISTINCT FROM r.${f}`).join(" OR ")})`,
    [today, ids, recentDays]
  );
  return rowCount;
}

/** SQL: the % basis of person `who` (a staff_members alias) on `day` (an SQL date expression), by their rules; the person row when they
 *  have none. Used where pay asks whether somebody could earn a client's money on the day of that money. */
export const basisOnSql = (who, day) =>
  `COALESCE((SELECT r.commission_basis FROM staff_pay_rules r WHERE r.staff_id = ${who}.id AND r.to_date IS NULL
              ORDER BY (r.from_date <= ${day}) DESC, CASE WHEN r.from_date <= ${day} THEN r.from_date END DESC NULLS LAST, r.from_date LIMIT 1), ${who}.commission_basis)`;

/** The person's rules for their page: newest first. */
export async function rulesForPage(staffId, db = pool) {
  const { rows } = await db.query(
    `SELECT r.from_date::text AS from_date, r.fixed_salary_amd::float8 AS fixed_salary_amd, r.commission_basis, r.commission_pct::float8 AS commission_pct,
            r.visit_based, r.min_visit_pct, r.paid_dayoffs_per_month, r.changed_at, u.name AS changed_by_name
       FROM staff_pay_rules r LEFT JOIN users u ON u.id = r.changed_by WHERE r.staff_id = $1 AND r.to_date IS NULL ORDER BY r.from_date DESC`,
    [staffId]
  );
  return rows;
}
