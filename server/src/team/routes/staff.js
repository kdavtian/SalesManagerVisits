// Staff module (owner, 2026-10-23): people, who reports to whom, payroll of a month, day marks, premiums / bonuses / deductions, company rules.
// Pay maths lives in ../payroll.js. Access: admin / CEO / accountant see everyone; a boss sees themselves and everyone below them; everybody sees
// themselves. Managing people + pay items: admin / CEO / accountant. Marking days (shared/staffDays.js): admin / CEO / accountant for anybody, and the
// boss above the person (owner, 2026-12-02); one's own days only admin / the CEO / the accountant. Every mark set / changed / cleared is logged in staff_audit.
import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesAllStaff, canManageStaff, canSetStaffRules, seesCompanyStructure, seesStaffHistory, marksClaimNotDuplicate, canMarkStaffDays, exportsStaffTimesheet } from "../../shared/roles.js";
import { recordPayTerms } from "../../money/salaryHistory.js";
import { RULE_FIELDS, rulesOf, ruleOn, ruleFieldsOf, recordPayRule, syncTodayRule, cleanFromDate, rulesForPage } from "../../money/payRules.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { isRealBirthday } from "../birthdays.js";
import { monthBounds, getStaffSettings, saveStaffSettings, payForStaff, holidaysOf, salaryLines, unmatchedSalaryLines, onPayrollOf, commissionPartsOf } from "../../money/payroll.js";
import { payDiff, payFieldsOf, logStaffChange, staffHistory, inTransaction, cleanReason, staffNameOf as nameOf, allItemsOf, setClaimNotDuplicate } from "../staffAudit.js";
import { assignmentsOf, giveAssignment, changeAssignment, channelBlockers, rowBlockers } from "../staffAssignments.js";
import { loginName } from "../staffLink.js";
import { channelCheck, staffLeads, startStaffLead, syncChannelOwners, afterSync } from "../channelOwners.js";
import { checkDayKind, writeDayMark, isRealDay, DAY_RULE_ERRORS, applyBulkMarks, buildTimesheet, timesheetWorkbook, MAX_BULK_MARKS } from "../staffTimesheet.js";

export const staffRouter = Router();
staffRouter.use(requireAuth);

const KINDS = ["executive", "director", "rep", "office", "warehouse", "driver"];
const BASES = ["none", "collected", "sales"];
const ITEM_KINDS = ["premium", "bonus", "deduction"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const PERSON_COLS = `id, user_id, name, position, pay_keys, kind, reports_to, channel, fixed_salary_amd::float8 AS fixed_salary_amd, visit_based, min_visit_pct,
  paid_dayoffs_per_month, commission_basis, commission_pct::float8 AS commission_pct, commission_channels, commission_all_channels, commission_excluded,
  start_date::text AS start_date, end_date::text AS end_date, active, note, birth_day, birth_month`;

const monthOf = (q) => (monthBounds(q) ? q : yerevanToday().slice(0, 7));

async function allStaff() {
  const { rows } = await pool.query(`SELECT ${PERSON_COLS} FROM staff_members ORDER BY id`);
  return rows;
}

// The people below `id` (any depth).
function descendants(rows, id) {
  const out = new Set();
  const walk = (parent) => {
    for (const r of rows) if (r.reports_to === parent && !out.has(r.id)) { out.add(r.id); walk(r.id); }
  };
  walk(id);
  return out;
}

// What this user may see: { all, ids:Set, self } -- `bossOf(id)` tells whether the user is above that person.
async function scopeOf(user) {
  const rows = await allStaff();
  if (seesAllStaff(user.role)) return { rows, all: true, ids: new Set(rows.map((r) => r.id)), self: rows.find((r) => r.user_id === user.id) ?? null, bossOf: () => true };
  const self = rows.find((r) => r.user_id === user.id) ?? null;
  const below = self ? descendants(rows, self.id) : new Set();
  const ids = new Set(below);
  if (self) ids.add(self.id);
  return { rows, all: false, ids, self, bossOf: (id) => below.has(id) };
}

// Admin / CEO / accountant mark anybody; a boss marks the people below them; one's own days only admin / the CEO / the accountant. markBlock says why not, for
// the day sheet: "own" = the person's own days, "not_boss" = somebody else's team.
const canMarkFor = (user, scope, id) => canMarkStaffDays(user.role, { isBossOf: !scope.all && scope.bossOf(id), isSelf: scope.self?.id === id });
const markBlock = (user, scope, id) => (canMarkFor(user, scope, id) ? null : scope.self?.id === id ? "own" : "not_boss");
// The people of a month's Payroll list (and of the team grid): those working now, plus whoever left but worked part of this month (owner,
// 2026-12-02: a person who left disappeared from the month he was still paid for).
// Owner, 2026-12-06: and nobody is on the list of a month before they started or after they left.
const payrollPeople = (scope, month) => scope.rows.filter((r) => scope.ids.has(r.id) && onPayrollOf(r, month));

// A percentage needs to know what it is counted from: the person's directions (staff_assignments), or "all of them" said explicitly. An
// empty list used to mean the whole company (owner, 2026-12-06). A NEW person has no directions yet: they are added right after.
async function needsChannels(db, p) {
  if (!p.commission_basis || p.commission_basis === "none" || p.commission_all_channels) return false;
  const { rows } = await db.query("SELECT 1 FROM staff_assignments WHERE staff_id = $1 LIMIT 1", [p.id]);
  return !rows.length;
}
// The day stored when a person is switched off without an end date: today, never before the start date.
const leftOn = (p) => [yerevanToday(), p.start_date ?? ""].sort().at(-1);
const NEEDS_CHANNELS = "Choose the directions the percentage is counted from, or tick \"All directions\"";

function cleanPerson(b, { partial = false } = {}) {
  const err = (m) => ({ error: m });
  const v = {};
  const has = (k) => b[k] !== undefined;
  const str = (k, max = 120) => (typeof b[k] === "string" ? b[k].trim().slice(0, max) : "");
  if (!partial || has("name")) { v.name = str("name"); if (!v.name) return err("Name is required"); }
  if (!partial || has("position")) { v.position = str("position"); if (!v.position) return err("Position is required"); }
  if (has("kind")) { if (!KINDS.includes(b.kind)) return err("Unknown kind"); v.kind = b.kind; }
  if (has("user_id")) { v.user_id = b.user_id === null || b.user_id === "" ? null : Number(b.user_id); if (v.user_id !== null && !Number.isInteger(v.user_id)) return err("Bad user"); }
  if (has("reports_to")) { v.reports_to = b.reports_to === null || b.reports_to === "" ? null : Number(b.reports_to); if (v.reports_to !== null && !Number.isInteger(v.reports_to)) return err("Bad boss"); }
  if (has("channel")) v.channel = str("channel", 40) || null;
  if (has("pay_keys")) v.pay_keys = (Array.isArray(b.pay_keys) ? b.pay_keys : String(b.pay_keys ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
  if (has("fixed_salary_amd")) { v.fixed_salary_amd = Number(b.fixed_salary_amd); if (!(v.fixed_salary_amd >= 0) || v.fixed_salary_amd > 1e9) return err("Bad salary"); }
  if (has("visit_based")) v.visit_based = b.visit_based === true;
  if (has("min_visit_pct")) {
    v.min_visit_pct = b.min_visit_pct === null || b.min_visit_pct === "" ? null : Math.round(Number(b.min_visit_pct));
    if (v.min_visit_pct !== null && !(v.min_visit_pct >= 1 && v.min_visit_pct <= 100)) return err("Visit % must be 1-100");
  }
  if (has("paid_dayoffs_per_month")) { v.paid_dayoffs_per_month = Math.round(Number(b.paid_dayoffs_per_month)); if (!(v.paid_dayoffs_per_month >= 0 && v.paid_dayoffs_per_month <= 31)) return err("Bad day-off allowance"); }
  if (has("commission_basis")) { if (!BASES.includes(b.commission_basis)) return err("Unknown commission basis"); v.commission_basis = b.commission_basis; }
  if (has("commission_pct")) { v.commission_pct = Math.round(Number(b.commission_pct) * 100) / 100; if (!(v.commission_pct >= 0 && v.commission_pct <= 100)) return err("Commission % must be 0-100"); }
  // commission_channels is not read any more: a person's directions are staff_assignments rows (an older app still sends the old list)
  if (has("commission_excluded")) {
    const list = (Array.isArray(b.commission_excluded) ? b.commission_excluded : String(b.commission_excluded ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean).slice(0, 30);
    v.commission_excluded = list;
  }
  if (has("commission_all_channels")) v.commission_all_channels = b.commission_all_channels === true;
  for (const k of ["start_date", "end_date"]) if (has(k)) { if (b[k] && !DATE.test(b[k])) return err("Bad date"); v[k] = b[k] || null; }
  if (has("birth_day") || has("birth_month")) {
    // a day and a month, both or none (the year is never stored: nobody's age is shown)
    const day = b.birth_day === null || b.birth_day === "" || b.birth_day === undefined ? null : Math.round(Number(b.birth_day));
    const month = b.birth_month === null || b.birth_month === "" || b.birth_month === undefined ? null : Math.round(Number(b.birth_month));
    if ((day === null) !== (month === null)) return err("Birthday needs a day and a month");
    if (day !== null && !isRealBirthday(day, month)) return err("Bad birthday");
    v.birth_day = day;
    v.birth_month = month;
  }
  if (has("active")) v.active = b.active !== false;
  if (has("note")) v.note = str("note", 500) || null;
  return { value: v };
}

async function wouldCycle(id, reportsTo) {
  if (reportsTo == null) return false;
  if (reportsTo === id) return true;
  const rows = await allStaff();
  return descendants(rows, id).has(reportsTo);
}

const dup = (err) => err.code === "23505";

// ---- who am I, rules ---------------------------------------------------------------------------------------------------------
staffRouter.get("/access", async (req, res) => {
  const scope = await scopeOf(req.user);
  res.json({ can_manage: canManageStaff(req.user.role), can_set_rules: canSetStaffRules(req.user.role), sees_all: scope.all, self_id: scope.self?.id ?? null, has_access: scope.all || scope.ids.size > 0 });
});

staffRouter.get("/settings", async (req, res) => {
  const scope = await scopeOf(req.user);
  if (!scope.all && !scope.ids.size) return res.status(403).json({ error: "Not allowed" });
  res.json({ ...(await getStaffSettings()), can_edit: canSetStaffRules(req.user.role) });
});
staffRouter.put("/settings", async (req, res) => {
  if (!canSetStaffRules(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const pct = Math.round(Number(req.body?.min_visit_pct));
  if (!(pct >= 1 && pct <= 100)) return res.status(400).json({ error: "Visit % must be 1-100" });
  const saved = await inTransaction(async (db) => {
    const before = await getStaffSettings(db);
    const next = await saveStaffSettings({ min_visit_pct: pct }, db);
    if (before.min_visit_pct !== next.min_visit_pct) {
      await logStaffChange(db, { action: "rules_changed", before: { min_visit_pct: before.min_visit_pct }, after: { min_visit_pct: next.min_visit_pct }, reason: req.body?.reason, actor: req.user });
    }
    return next;
  });
  res.json({ ...saved, can_edit: true });
});

// The company structure for people who only see themselves in Staff (warehouse manager, driver): names, positions and who reports to
// whom -- no pay, no commission, no pay keys, no dates -- plus which row is the caller's own and who their boss is.
staffRouter.get("/structure", async (req, res) => {
  if (!seesCompanyStructure(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const rows = await allStaff();
  const people = rows
    .filter((r) => r.active !== false)
    .map((r) => ({ id: r.id, name: r.name, position: r.position, kind: r.kind, reports_to: r.reports_to, mine: r.user_id === req.user.id }));
  const me = people.find((p) => p.mine) ?? null;
  const boss = me?.reports_to ? people.find((p) => p.id === me.reports_to) ?? null : null;
  res.json({ people, boss: boss ? { name: boss.name, position: boss.position } : null });
});

// ---- people + structure -------------------------------------------------------------------------------------------------------
staffRouter.get("/people", async (req, res) => {
  const scope = await scopeOf(req.user);
  if (!scope.all && !scope.ids.size) return res.status(403).json({ error: "Not allowed" });
  const { rows: users } = await pool.query("SELECT id, name, email, role FROM users");
  const byUser = new Map(users.map((u) => [u.id, u]));
  const people = scope.rows
    .filter((r) => scope.ids.has(r.id))
    .map((r) => ({ ...r, user: r.user_id ? { id: r.user_id, name: byUser.get(r.user_id)?.name ?? null, role: byUser.get(r.user_id)?.role ?? null } : null, can_mark: canMarkFor(req.user, scope, r.id), mark_block: markBlock(req.user, scope, r.id), is_self: scope.self?.id === r.id }));
  res.json({ people, can_manage: canManageStaff(req.user.role), self_id: scope.self?.id ?? null });
});

// App users who are not in the staff list yet (to pick the login of a new person).
staffRouter.get("/candidates", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.role FROM users u WHERE u.role = ANY($1) AND NOT EXISTS (SELECT 1 FROM staff_members s WHERE s.user_id = u.id) ORDER BY u.name`,
    [["admin", "ceo", "operations_director", "sales_director", "sales_manager", "warehouse_manager", "delivery_manager", "accountant"]]
  );
  res.json(rows);
});

staffRouter.post("/people", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const c = cleanPerson(req.body ?? {});
  if (c.error) return res.status(400).json({ error: c.error });
  const v = c.value;
  // a person added as "not working" has left: the day is stored, so the months they worked keep them
  if (v.active === false && !v.end_date) v.end_date = leftOn(v);
  try {
    const id = await inTransaction(async (db) => {
      // a person with a login carries the login's name: it is typed once, in Admin
      v.name = (await loginName(db, v.user_id)) ?? v.name;
      const keys = Object.keys(v);
      const { rows } = await db.query(
        `INSERT INTO staff_members (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING ${PERSON_COLS}`,
        keys.map((k) => v[k])
      );
      await logStaffChange(db, { staffId: rows[0].id, staffName: rows[0].name, action: "person_created", after: payFieldsOf(rows[0]), reason: req.body?.reason, actor: req.user });
      // the starting rule, in force from the start month (or this month); a day before it reads the same rule
      const from = `${(rows[0].start_date ?? yerevanToday()).slice(0, 7)}-01`;
      await recordPayRule(db, rows[0].id, {}, { fromDate: from, actorId: req.user.id, previous: rows[0] });
      await recordPayTerms(db, rows[0].id, rows[0], { month: from.slice(0, 7), actorId: req.user.id });
      return rows[0].id;
    });
    res.status(201).json({ id });
  } catch (err) {
    if (dup(err)) return res.status(409).json({ error: "This login is already linked to another person" });
    if (err.code === "23503") return res.status(400).json({ error: "Unknown boss or login" });
    throw err;
  }
});

staffRouter.put("/people/:id", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const c = cleanPerson(req.body ?? {}, { partial: true });
  if (c.error) return res.status(400).json({ error: c.error });
  const v = c.value;
  if (v.reports_to !== undefined && (await wouldCycle(id, v.reports_to))) return res.status(400).json({ error: "A person cannot report to themselves or to someone below them" });
  if (!Object.keys(v).length) return res.status(400).json({ error: "Nothing to change" });
  // from which DAY a pay rule change applies (point 11; owner 2026-12-09: any day, the screen warns before reaching into last month or
  // earlier). from_date = "YYYY-MM-DD"; the previous app version sends effective_from = "YYYY-MM" (its 1st). Default: this month's 1st.
  const rawFrom = req.body?.from_date ?? req.body?.effective_from;
  let fromDate = `${yerevanToday().slice(0, 7)}-01`;
  if (rawFrom !== undefined && rawFrom !== null && rawFrom !== "") {
    fromDate = cleanFromDate(rawFrom);
    if (!fromDate) return res.status(400).json({ error: "Unknown date the pay change applies from" });
  }
  let synced = null;
  try {
    const found = await inTransaction(async (db) => {
      const { rows } = await db.query(`SELECT ${PERSON_COLS} FROM staff_members WHERE id = $1 FOR UPDATE`, [id]);
      if (!rows[0]) return false;
      // a person with a login carries the login's name (typed once, in Admin): a name typed here is not taken, and a login linked in
      // this save brings its name
      if (v.user_id !== undefined ? v.user_id !== null : rows[0].user_id !== null) {
        if (v.user_id !== undefined && v.user_id !== rows[0].user_id) v.name = (await loginName(db, v.user_id)) ?? v.name ?? rows[0].name;
        else delete v.name;
      }
      const merged = { ...rows[0], ...v };
      // refused only when THIS save makes a % with nothing to count from (switching the % on, or "all" off). A person already in that
      // state (their direction was moved to somebody else) must stay editable: the red note on their page says what is missing.
      if ((await needsChannels(db, merged)) && !(await needsChannels(db, rows[0]))) return "needs_channels";
      // switched off without an end date: the day is stored (today), so the person stays on the months they worked and leaves the later ones
      if (merged.active === false && !merged.end_date) v.end_date = leftOn(merged);
      // working again: an end date that has passed and was not changed in this save would keep them unpaid and off the next months' lists
      if (rows[0].active === false && merged.active === true && merged.end_date && merged.end_date === rows[0].end_date && merged.end_date <= yerevanToday()) v.end_date = null;
      // the pay rule (salary, %, visit rule, days off) is never written straight into the person row: it is a dated rule (payRules.js),
      // compared with the rule in force on its from date; the person row then takes the rule of today
      const ruleIn = Object.fromEntries(RULE_FIELDS.filter((k) => k in v).map((k) => [k, v[k]]));
      const rest = Object.fromEntries(Object.entries(v).filter(([k]) => !RULE_FIELDS.includes(k)));
      const keys = Object.keys(rest);
      if (keys.length) await db.query(`UPDATE staff_members SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1}`, [...keys.map((k) => rest[k]), id]);
      const diff = payDiff(rows[0], rest);
      let ruleDiff = null;
      if (Object.keys(ruleIn).length) {
        const own = (await rulesOf([id], db)).get(id) ?? [];
        const at = ruleFieldsOf(ruleOn(own, fromDate) ?? rows[0]);
        // what the person CHANGED in the form: it was filled with today's rule (the person row), and every field is sent, so a field equal to
        // today's value is not a change -- even when the rule on the from date differs (a name-only save must not copy today's salary into
        // the start of the month; a days-off change from January must not overwrite a raise already typed for January)
        const today = ruleFieldsOf(rows[0]);
        const changed = {};
        for (const k of Object.keys(ruleIn)) if (ruleFieldsOf({ ...today, [k]: ruleIn[k] })[k] !== today[k]) changed[k] = ruleIn[k];
        const names = Object.keys(changed);
        if (names.length) {
          await recordPayRule(db, id, changed, { fromDate, actorId: req.user.id, previous: rows[0] });
          // the month table of the previous version (salary and %), so a rollback still pays the change from its month
          if ("fixed_salary_amd" in changed || "commission_pct" in changed) {
            await recordPayTerms(db, id, { ...rows[0], ...changed }, { month: fromDate.slice(0, 7), actorId: req.user.id, previous: rows[0], fields: names });
          }
          await syncTodayRule(db, [id]);
          const now = ruleFieldsOf({ ...at, ...changed });
          ruleDiff = { before: Object.fromEntries(names.map((k) => [k, at[k]])), after: { ...Object.fromEntries(names.map((k) => [k, now[k]])), effective_from: fromDate } };
        }
      }
      if (!keys.length && !ruleDiff) return true;
      if (diff && ruleDiff) {
        Object.assign(diff.before, ruleDiff.before);
        Object.assign(diff.after, ruleDiff.after);
      }
      const logged = diff ?? ruleDiff;
      if (logged) await logStaffChange(db, { staffId: id, staffName: v.name ?? rows[0].name, action: "pay_settings_changed", ...logged, reason: req.body?.reason, actor: req.user });
      // working or not, the dates and the login decide who has a channel today (channelOwners.js)
      if (diff && ["active", "start_date", "end_date", "user_id"].some((k) => k in diff.after)) synced = await syncChannelOwners(db);
      return true;
    });
    await afterSync(synced);
    if (found === "needs_channels") return res.status(400).json({ error: NEEDS_CHANNELS, code: "needs_channels" });
    if (!found) return res.status(404).json({ error: "Not found" });
    res.json({ ok: true });
  } catch (err) {
    if (dup(err)) return res.status(409).json({ error: "This login is already linked to another person" });
    if (err.code === "23503") return res.status(400).json({ error: "Unknown boss or login" });
    throw err;
  }
});

staffRouter.delete("/people/:id", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const found = await inTransaction(async (db) => {
    const items = await allItemsOf(db, id); // removed with the person's row (ON DELETE CASCADE): kept here, in the log
    const { rows } = await db.query(`DELETE FROM staff_members WHERE id = $1 RETURNING ${PERSON_COLS}`, [id]);
    if (!rows[0]) return false;
    await logStaffChange(db, { staffId: id, staffName: rows[0].name, action: "person_deleted", before: { ...payFieldsOf(rows[0]), items }, reason: req.body?.reason, actor: req.user });
    return { synced: await syncChannelOwners(db) }; // their channel rows went with them
  });
  await afterSync(found?.synced);
  found ? res.json({ ok: true }) : res.status(404).json({ error: "Not found" });
});

// ---- whose direction it is (staffAssignments.js) -------------------------------------------------------------------------------------
// The person's directions with their dates. Whoever may see the person's pay sees them: they say what the % is counted from.
staffRouter.get("/people/:id/assignments", async (req, res) => {
  const id = Number(req.params.id);
  const scope = await scopeOf(req.user);
  if (!scope.ids.has(id)) return res.status(403).json({ error: "Not allowed" });
  res.json({ rows: await assignmentsOf([id]) });
});

const ASSIGN_ERRORS = {
  unknown_channel: [400, "Unknown direction"],
  unknown_customer: [400, "Unknown client"],
  already: [409, "The person already has this on these days"],
  bad_date: [400, "Bad date"],
  not_found: [404, "Not found"],
  // owner, 2026-12-22 (plan D1a): one rep per channel per period, "count for both" is no more for a channel
  one_rep_per_channel: [409, "One rep per channel: somebody else has this channel on these days. End their period first, then try again."],
};
const assignError = (res, code, taken) => res.status(ASSIGN_ERRORS[code][0]).json({ error: ASSIGN_ERRORS[code][1], code, ...(taken ? { taken } : {}) });
// the database's own refusal (migration 263, trigger staff_assignments_one_rep) of a write that would put two reps on one channel
const ONE_REP_SQLSTATE = "KD001";
const oneRepRefused = (err) => {
  if (err?.code === ONE_REP_SQLSTATE) return { error: "one_rep_per_channel" };
  throw err;
};

// Give a direction ({ channel_code }) or one client ({ erp_customer_id }) from a day on. Somebody else has it then -> 409 { code: "taken", taken: [...] } until the request says what to do:
// mode "move" (theirs ends the day before) or "share" (both count).
staffRouter.post("/people/:id/assignments", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const out = await inTransaction(async (db) => {
    const { rows } = await db.query("SELECT id, name FROM staff_members WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return { error: "not_found" };
    const given = await giveAssignment(db, { staff: rows[0], channel: req.body?.channel_code, customer: req.body?.erp_customer_id, from: req.body?.from_date, mode: req.body?.mode, replace: Number.isInteger(req.body?.replace_staff_id) ? req.body.replace_staff_id : undefined, actor: req.user });
    // the channel's owner and the rep's admin "Sales channel" follow the list (channelOwners.js), in the same transaction
    if (given.id) given.synced = await syncChannelOwners(db);
    return given;
  }).catch(oneRepRefused);
  await afterSync(out.synced);
  // refused by the database itself: the rows in the way are read again, so the screen can offer to end them
  if (out.error === "one_rep_per_channel" && !out.taken) out.taken = await channelBlockers(pool, { channel: req.body?.channel_code, from: req.body?.from_date, exceptStaff: id });
  if (out.error) return assignError(res, out.error, out.taken);
  if (out.taken) return res.status(409).json({ error: "Somebody else has this direction on these days", code: "taken", taken: out.taken, through: out.through === true });
  res.status(201).json({ id: out.id });
});

// The last day of a row ({ to_date } -- null = still theirs), or the row removed (DELETE: it was a mistake).
staffRouter.put("/assignments/:id", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const to = req.body?.to_date === null || req.body?.to_date === "" ? null : req.body?.to_date;
  if (to === undefined) return assignError(res, "bad_date");
  const out = await inTransaction(async (db) => {
    const changed = await changeAssignment(db, Number(req.params.id), { to, mode: req.body?.mode, actor: req.user });
    if (changed.ok) changed.synced = await syncChannelOwners(db);
    return changed;
  }).catch(oneRepRefused);
  await afterSync(out.synced);
  if (out.error === "one_rep_per_channel" && !out.taken) out.taken = await rowBlockers(pool, Number(req.params.id), to);
  if (out.error) return assignError(res, out.error, out.taken);
  if (out.taken) return res.status(409).json({ error: "Somebody else has this direction on these days", code: "taken", taken: out.taken });
  res.json({ ok: true });
});
staffRouter.delete("/assignments/:id", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const out = await inTransaction(async (db) => {
    const changed = await changeAssignment(db, Number(req.params.id), { remove: true, actor: req.user });
    if (changed.ok) changed.synced = await syncChannelOwners(db);
    return changed;
  });
  await afterSync(out.synced);
  out.error ? assignError(res, out.error) : res.json({ ok: true });
});

// ---- one place says whose a channel is (channelOwners.js; roadmap point 5) -------------------------------------------------------------
// Whether the Staff list already leads: the Admin screens show the channel owner / "Sales channel" read-only once it does.
staffRouter.get("/channel-lead", async (req, res) => {
  res.json({ lead: await staffLeads() });
});
// The one-time check: every channel whose Admin owner is not the person the Staff list names today, and every sales rep whose admin
// "Sales channel" is not one of their Staff channels.
staffRouter.get("/channel-check", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json({ ...(await channelCheck()), can_finish: req.user.role === "admin" });
});
// Finished: the Staff list leads from now on; the Admin fields are written from it at once.
staffRouter.post("/channel-check/finish", async (req, res) => {
  // a company-wide switch of who owns what (cash hand-over, routes): only the admin, as setting an owner was before
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin access required" });
  const done = await inTransaction((db) => startStaffLead(db, req.user));
  await afterSync(done);
  res.json({ ok: true, ...done });
});

// ---- payroll ---------------------------------------------------------------------------------------------------------------------
// One month for everybody the user may see: the list the Payroll tab shows.
staffRouter.get("/payroll", async (req, res) => {
  const scope = await scopeOf(req.user);
  if (!scope.all && !scope.ids.size) return res.status(403).json({ error: "Not allowed" });
  const month = monthOf(String(req.query.month ?? ""));
  const [settings, holidays, lines] = await Promise.all([getStaffSettings(), holidaysOf(month), salaryLines()]);
  const today = yerevanToday();
  const people = payrollPeople(scope, month);
  // everybody's pay terms and directions in one query each
  const [rules, assignments] = await Promise.all([rulesOf(people.map((p) => p.id)), assignmentsOf(people.map((p) => p.id))]);
  const rows = [];
  for (const p of people) {
    const pay = await payForStaff(p, month, { settings, holidays, today, lines, rules, assignments });
    const { days, items, payment_lines, channels, clients, ...rest } = pay; // the list shows the sums; one person's screen has the lines
    rows.push({ id: p.id, name: p.name, position: p.position, kind: p.kind, reports_to: p.reports_to, active: p.active, end_date: p.end_date, ...rest });
  }
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  // Salary payments of the month that name nobody on the list (the managers link them to a person in one tap).
  const unmatched = canManageStaff(req.user.role) ? await unmatchedSalaryLines(month, pool, lines) : [];
  res.json({ month, today, rows, unmatched, totals: { total: sum("total"), paid: sum("paid"), balance: sum("balance"), unchecked_days: sum("unchecked_days") } });
});

// Link a Salary payment to a person: the payment's name part (Info without the month) becomes one of the person's pay keys, so this payment
// and every later one written the same way count for them.
staffRouter.post("/people/:id/pay-keys", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const entryId = Number(req.body?.entry_id);
  const line = (await salaryLines()).find((l) => l.id === entryId);
  if (!line) return res.status(404).json({ error: "Payment not found" });
  if (!line.key) return res.status(400).json({ error: "This payment has no text to link by: write the person's position in its Info" });
  const key = line.key.slice(0, 120);
  const found = await inTransaction(async (db) => {
    const { rows } = await db.query("SELECT name, pay_keys FROM staff_members WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return false;
    const before = rows[0].pay_keys ?? [];
    if (before.includes(key)) return true;
    await db.query("UPDATE staff_members SET pay_keys = array_append(pay_keys, $2), updated_at = now() WHERE id = $1", [id, key]);
    await logStaffChange(db, {
      staffId: id, staffName: rows[0].name, action: "pay_key_linked",
      before: { pay_keys: before }, after: { pay_keys: [...before, key], entry_id: entryId, amount_amd: -line.amt, date: line.date }, actor: req.user,
    });
    return true;
  });
  if (!found) return res.status(404).json({ error: "Not found" });
  res.json({ ok: true, key: line.key });
});

// One person's month: the day-by-day table, the pay items, the numbers.
staffRouter.get("/people/:id/pay", async (req, res) => {
  const id = Number(req.params.id);
  const scope = await scopeOf(req.user);
  if (!scope.ids.has(id)) return res.status(403).json({ error: "Not allowed" });
  const person = scope.rows.find((r) => r.id === id);
  const month = monthOf(String(req.query.month ?? ""));
  const rules = await rulesOf([id]);
  const pay = await payForStaff(person, month, { rules });
  // what the commission line is made of, direction by direction, with the rule of each day
  pay.commission.parts = await commissionPartsOf(person, month, pool, rules.get(id) ?? null);
  // the rule history for the people who change it (the Pay rule card)
  if (canManageStaff(req.user.role)) pay.pay_rules = await rulesForPage(id);
  const canMark = canMarkFor(req.user, scope, id);
  // the day notes and who marked are for the people who mark this person; the person himself (or anyone else who only views) sees the kinds
  if (!canMark) pay.days = pay.days.map(({ note, marked_by_name, marked_at, ...day }) => day);
  res.json({ person, can_mark: canMark, mark_block: markBlock(req.user, scope, id), can_manage: canManageStaff(req.user.role), can_see_history: seesStaffHistory(req.user.role), can_mark_claims: marksClaimNotDuplicate(req.user.role), min_visit_pct: person.min_visit_pct ?? (await getStaffSettings()).min_visit_pct, ...pay });
});

// Mark (or clear, status = null) one day. The note: a text sets it; missing or "" keeps the one there (a changed kind keeps the reason typed
// before; an older phone always sends note: ""); clear_note: true clears it. Every set / change / clear is logged in staff_audit (day_marked),
// in the same transaction as the mark.
staffRouter.put("/people/:id/days/:day", async (req, res) => {
  const id = Number(req.params.id);
  const day = req.params.day;
  if (!isRealDay(day)) return res.status(400).json({ error: "Bad date" });
  const scope = await scopeOf(req.user);
  if (!scope.ids.has(id)) return res.status(403).json({ error: "Not allowed" });
  if (!canMarkFor(req.user, scope, id)) return res.status(403).json({ error: "Only the accountant, admin / CEO or the boss of this person can mark days" });
  const person = scope.rows.find((r) => r.id === id);
  // the kind allowed that day (staffTimesheet.js, the same rule as the bulk mark); "worked" sent for a Sunday / holiday means worked on a day
  // off and is stored as the explicit "extra" (only that kind pays extra)
  const rule = checkDayKind({ day, status: req.body?.status ?? null, holidays: await holidaysOf(day.slice(0, 7)), person, sundayWorked: true });
  if (rule.reason) return res.status(400).json({ error: DAY_RULE_ERRORS[rule.reason], ...(rule.reason === "unknown_status" ? {} : { code: rule.reason }) });
  const text = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 300) : "";
  const note = req.body?.clear_note === true ? null : text || undefined; // undefined = keep the note
  await inTransaction((db) => writeDayMark(db, { staffId: id, staffName: person.name, day, status: rule.status, note, actor: req.user }));
  res.json({ ok: true });
});

// ---- the team timesheet (owner, 2026-12-02): the whole team x the days, many days at once, the .xlsx -------------------------------------
// The month for everybody on this user's Payroll list, in one answer: each person's days (state, kind, checked) and totals from payForStaff,
// whether this user may mark the row and, when not, why ("own" / "not_boss").
async function timesheetOf(req, scope) {
  const month = monthOf(String(req.query.month ?? ""));
  const who = { canMark: (id) => canMarkFor(req.user, scope, id), blockOf: (id) => markBlock(req.user, scope, id), selfId: scope.self?.id ?? null };
  return buildTimesheet({ people: payrollPeople(scope, month), month, today: yerevanToday(), who });
}
staffRouter.get("/timesheet", async (req, res) => {
  const scope = await scopeOf(req.user);
  if (!scope.all && !scope.ids.size) return res.status(403).json({ error: "Not allowed" });
  res.json({ ...(await timesheetOf(req, scope)), can_export: exportsStaffTimesheet(req.user.role) });
});
// The same month as an .xlsx (people x days with short Armenian codes, totals, legend): admin / CEO / accountant only.
staffRouter.get("/timesheet.xlsx", async (req, res) => {
  if (!exportsStaffTimesheet(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const scope = await scopeOf(req.user);
  const grid = await timesheetOf(req, scope);
  const wb = await timesheetWorkbook(grid);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="timesheet-${grid.month}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});

// Many days at once: { month, marks: [{ staff_id, day, status | null, note?, clear_note? }], only_unmarked? }. Each mark is checked like the
// one-day PUT; the allowed ones are written in ONE transaction (one staff_audit line per changed day), the rest come back with the reason.
// { month, marks: [{ staff_id, day }], confirm_unchecked: true }: "confirm the not-checked days" -- each such day is stored as the automatic
// rule decides it now (worked / absent, payroll.js), so pay does not change (staffTimesheet.js applyBulkMarks).
staffRouter.post("/days/bulk", async (req, res) => {
  const month = String(req.body?.month ?? "");
  const marks = req.body?.marks;
  if (!monthBounds(month)) return res.status(400).json({ error: "Bad month" });
  if (!Array.isArray(marks) || !marks.length) return res.status(400).json({ error: "No days to mark" });
  if (marks.length > MAX_BULK_MARKS) return res.status(400).json({ error: `At most ${MAX_BULK_MARKS} days at once` });
  const scope = await scopeOf(req.user);
  if (!scope.all && !scope.ids.size) return res.status(403).json({ error: "Not allowed" });
  const who = {
    people: new Map(scope.rows.filter((r) => scope.ids.has(r.id)).map((r) => [r.id, r])),
    canMark: (id) => canMarkFor(req.user, scope, id),
    blockOf: (id) => markBlock(req.user, scope, id),
  };
  const confirmUnchecked = req.body?.confirm_unchecked === true;
  res.json(await applyBulkMarks({ month, marks, onlyUnmarked: req.body?.only_unmarked === true, confirmUnchecked, today: yerevanToday(), actor: req.user, who }));
});

// Premiums, bonuses, deductions.
staffRouter.post("/people/:id/items", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const { kind, amount_amd: amt, note } = req.body ?? {};
  const b = monthBounds(String(req.body?.month ?? ""));
  const amount = Math.round(Number(amt));
  if (!b || !ITEM_KINDS.includes(kind) || !(amount > 0)) return res.status(400).json({ error: "Month, kind and a positive amount are required" });
  const cleanNote = typeof note === "string" ? note.trim().slice(0, 300) || null : null;
  try {
    const itemId = await inTransaction(async (db) => {
      const { rows } = await db.query(
        "INSERT INTO staff_pay_items (staff_id, month, kind, amount_amd, note, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        [id, b.start, kind, amount, cleanNote, req.user.id]
      );
      await logStaffChange(db, {
        staffId: id, staffName: await nameOf(db, id), action: "item_added", itemId: rows[0].id,
        after: { kind, amount_amd: amount, month: b.start.slice(0, 7), note: cleanNote }, reason: req.body?.reason, actor: req.user,
      });
      return rows[0].id;
    });
    res.status(201).json({ id: itemId });
  } catch (err) {
    if (err.code === "23503") return res.status(404).json({ error: "Not found" });
    throw err;
  }
});
// A removed item is kept (soft delete, plan 1.8): hidden from the month's pay, still in the history with who removed it and why.
// The reason comes in the body or as ?reason= (an older phone sends neither: still allowed, logged without a reason).
staffRouter.delete("/items/:itemId", async (req, res) => {
  if (!canManageStaff(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const reason = cleanReason(req.body?.reason ?? req.query.reason);
  const found = await inTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE staff_pay_items SET deleted_at = now(), deleted_by = $2, delete_reason = $3 WHERE id = $1 AND deleted_at IS NULL
       RETURNING id, staff_id, kind, amount_amd::float8 AS amount_amd, to_char(month, 'YYYY-MM') AS month, note`,
      [Number(req.params.itemId), req.user.id, reason]
    );
    const it = rows[0];
    if (!it) return false;
    await logStaffChange(db, {
      staffId: it.staff_id, staffName: await nameOf(db, it.staff_id), action: "item_deleted", itemId: it.id,
      before: { kind: it.kind, amount_amd: it.amount_amd, month: it.month, note: it.note }, reason, actor: req.user,
    });
    return true;
  });
  found ? res.json({ ok: true }) : res.status(404).json({ error: "Not found" });
});

// "Not a duplicate" (owner, 2026-11-29): admin / CEO mark a flagged bonus claim as a separate real bonus (true) or undo it (false).
staffRouter.put("/claims/:claimId/not-duplicate", async (req, res) => {
  if (!marksClaimNotDuplicate(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const claimId = Number(req.params.claimId);
  const value = req.body?.not_duplicate;
  if (!Number.isInteger(claimId) || typeof value !== "boolean") return res.status(400).json({ error: "A claim and a boolean not_duplicate are required" });
  const out = await inTransaction((db) => setClaimNotDuplicate(db, claimId, value, { reason: cleanReason(req.body?.reason), actor: req.user }));
  if (out === "not_found") return res.status(404).json({ error: "Not found" });
  if (out === "not_counted") return res.status(409).json({ error: "Only an approved or paid claim counts in payroll" });
  res.json({ ok: true });
});

// The person's pay history (admin / CEO only).
staffRouter.get("/people/:id/history", async (req, res) => {
  if (!seesStaffHistory(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Bad id" });
  res.json({ entries: await staffHistory(id) });
});

