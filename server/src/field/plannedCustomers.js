// "Which customers must this person visit on this day" -- ONE answer for pay (the 75 % rule), the rep's Home card, the afternoon
// "planned stops are waiting" push and Vaghinak (improvement plan 1.3, owner 2026-11-29: weekly-plan days count).
//   1. a one-off day plan (a visit_plans row) that is approved -> its customers;
//   2. a one-off change still waiting (pending) or refused (rejected) does NOT empty the day: the plan in force before it keeps counting
//      (fallback_customer_ids = the approved one-off list it overwrote; NULL = it replaced the weekly rule, step 3);
//   3. otherwise the weekly route rule of that weekday, minus the customers visited in the last few days (utils/planSkipRecent.js).
// A worked day's weekly-rule list is frozen once the day is over (weekly_plan_days), so a later rule change or route plan set switch does
// not rewrite days already worked and paid. Today is always live; a future day is a forecast (the rule without the recent-visit skip,
// which depends on visits not made yet).
import { pool } from "../db/pool.js";
import { dropRecentlyVisited, getPlanSkipRecentVisitDays } from "../utils/planSkipRecent.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { accessScope } from "../customers/customerAccess.js";
import { reachesRow } from "../customers/ownerRules.js";
import { ownerLive } from "../customers/owner.js";
import { seesAllActivity } from "../shared/roles.js";

// Pay counts the weekly rule from this day on (app_settings.weekly_plan_pay_from); earlier days keep the old count (approved one-off
// plans only) so months already paid are never recalculated.
export const WEEKLY_PLAN_PAY_FROM_DEFAULT = "2026-12-01";

export async function weeklyPlanPayFrom(db = pool) {
  const { rows } = await db.query("SELECT weekly_plan_pay_from::text AS d FROM app_settings WHERE id = 1");
  return rows[0]?.d ?? WEEKLY_PLAN_PAY_FROM_DEFAULT;
}

const DAY_MS = 86400000;
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// Rule areas (region / subregion) -> customer ids, for many rules in one query. Competitors, offices and closed customers are never
// planned (owner, 2026-11-03 / 2026-11-15). Map(rule.id -> Set of ids).
export async function batchExpandAreas(rules, db = pool) {
  const result = new Map(rules.map((rule) => [rule.id, new Set()]));
  if (!rules.some((rule) => Array.isArray(rule.areas) && rule.areas.length)) return result;
  const { rows: customers } = await db.query("SELECT id, region, subregion FROM customers WHERE COALESCE(customer_tier, '') <> 'competitor' AND NOT COALESCE(checkin_for_all, false) AND closed_at IS NULL");
  for (const rule of rules) {
    if (!Array.isArray(rule.areas) || !rule.areas.length) continue;
    const ids = result.get(rule.id);
    for (const area of rule.areas) {
      if (!area?.region) continue;
      for (const c of customers) {
        if (c.region !== area.region) continue;
        if (area.subregion && c.subregion !== area.subregion) continue;
        ids.add(c.id);
      }
    }
  }
  return result;
}

// The customers a one-off visit_plans row puts on its day, or null when the day falls back to the weekly rule (rules 1-2 above).
export function effectiveOneOffIds(row) {
  if (!row) return null;
  if (row.status === "approved") return row.customer_ids ?? [];
  return row.fallback_customer_ids ?? null;
}

// What a new one-off save over `existing` keeps as the plan in force until it is approved (stored in fallback_customer_ids).
export function fallbackForChange(existing, newStatus) {
  if (newStatus === "approved" || !existing) return null;
  return effectiveOneOffIds(existing);
}

// A weekly rule may still list a customer reassigned to another rep, or an area holding other reps' customers: only the customers the
// person may check in at (customers/customerAccess.js: their own and the offices; management reaches all) count, or a rep would lose a
// day's pay for visits the server refuses. byUser: Map(user_id -> ids iterable) -> Map(user_id -> ids[]).
// Owner by channel on (plan D1c): the rep of each customer ON THAT DAY (customer_rep_on: the channel the customer had that day, held by
// whom that day), so a frozen past day counts what was true when it was worked, not today's channels.
async function onlyReachable(db, byUser, day) {
  const all = [...new Set([...byUser.values()].flatMap((ids) => [...ids]))];
  const out = new Map();
  if (!all.length) {
    for (const userId of byUser.keys()) out.set(userId, []);
    return out;
  }
  const live = await ownerLive(db);
  const [{ rows: customers }, { rows: users }] = await Promise.all([
    live
      ? db.query("SELECT id, checkin_for_all, customer_rep_on(id, $2::date) AS rep_on_day FROM customers WHERE id = ANY($1)", [all, day])
      : db.query("SELECT id, assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = ANY($1)", [all]),
    db.query("SELECT id, role FROM users WHERE id = ANY($1)", [[...byUser.keys()]]),
  ]);
  const byId = new Map(customers.map((c) => [c.id, c]));
  const roleOf = new Map(users.map((u) => [u.id, u.role]));
  for (const [userId, ids] of byUser) {
    const role = roleOf.get(userId);
    let reaches;
    if (seesAllActivity(role)) reaches = () => true;
    else if (live) reaches = (c) => Boolean(c.checkin_for_all) || c.rep_on_day === userId;
    else {
      const scope = await accessScope({ id: userId, role }, db);
      reaches = (c) => reachesRow(scope, c);
    }
    out.set(userId, [...ids].filter((id) => byId.has(id) && reaches(byId.get(id))));
  }
  return out;
}

// The weekly rule of `day`, computed now. userIds = null -> everybody with an active rule that weekday. Map(user_id -> ids[]).
async function liveRuleIds(db, userIds, day) {
  const { rows: rules } = userIds
    ? await db.query("SELECT * FROM visit_plan_rules WHERE user_id = ANY($1) AND day_of_week = $2 AND active", [userIds, weekdayOf(day)])
    : await db.query("SELECT * FROM visit_plan_rules WHERE day_of_week = $1 AND active", [weekdayOf(day)]);
  const out = new Map();
  if (!rules.length) return out;
  const areaIds = await batchExpandAreas(rules, db);
  const windowDays = await getPlanSkipRecentVisitDays(db);
  const reachable = await onlyReachable(db, new Map(rules.map((rule) => [rule.user_id, new Set([...(areaIds.get(rule.id) ?? []), ...(rule.customer_ids ?? [])])])), day);
  for (const rule of rules) out.set(rule.user_id, await dropRecentlyVisited(reachable.get(rule.user_id) ?? [], day, { db, windowDays }));
  return out;
}

// Freezes a finished day's weekly-rule lists (idempotent: the first writer wins, later calls read what it stored). Returns its plans
// as Map(user_id -> ids[]).
export async function freezeRuleDay(day, db = pool) {
  const { rows: done } = await db.query("SELECT plans FROM weekly_plan_days WHERE day = $1", [day]);
  if (done[0]) return new Map(Object.entries(done[0].plans ?? {}).map(([userId, ids]) => [Number(userId), ids]));
  const live = await liveRuleIds(db, null, day);
  const plans = Object.fromEntries([...live].map(([userId, ids]) => [String(userId), ids]));
  await db.query("INSERT INTO weekly_plan_days (day, plans) VALUES ($1, $2::jsonb) ON CONFLICT (day) DO NOTHING", [day, JSON.stringify(plans)]);
  const { rows } = await db.query("SELECT plans FROM weekly_plan_days WHERE day = $1", [day]);
  return new Map(Object.entries(rows[0]?.plans ?? {}).map(([userId, ids]) => [Number(userId), ids]));
}

// The background job (every 15 minutes). From 23:30 Yerevan time today's list is frozen while today's rules are still the ones the rep
// worked by, so a rule edit or route plan set switch after midnight cannot reach the finished day; yesterday is caught up if that was
// missed (and the first reader of a day freezes it too).
export const FREEZE_TODAY_FROM_MIN = 23 * 60 + 30;
export async function freezeFinishedDays(now = new Date(), db = pool) {
  const today = yerevanToday(now);
  const local = new Date(now.getTime() + 4 * 60 * 60 * 1000);
  const frozen = [addDays(today, -1)];
  await freezeRuleDay(frozen[0], db);
  if (local.getUTCHours() * 60 + local.getUTCMinutes() >= FREEZE_TODAY_FROM_MIN) {
    await freezeRuleDay(today, db);
    frozen.push(today);
  }
  return { frozen };
}

// Before planned customer moves are applied (team/channelMovesDue.js): every finished day from the day before the first of them is frozen
// while its customers still have the rep who worked that day. The jobs of one scheduler turn run side by side, so the freeze job alone does
// not guarantee it when the server was down at 23:30 (Codex on #874). At most a month back; a day already frozen costs one read.
export async function freezeDaysBeforeMoves(firstMoveDay, today, db = pool) {
  const from = [addDays(firstMoveDay, -1), addDays(today, -31)].sort()[1];
  for (let day = from; day < today; day = addDays(day, 1)) await freezeRuleDay(day, db);
}

// Weekly-rule lists of several days: Map(day -> Map(user_id -> ids[])). Past days frozen, today live, future days a forecast.
async function ruleIdsForDays(db, userIds, days, today) {
  const out = new Map();
  const past = days.filter((d) => d < today);
  if (past.length) {
    const { rows } = await db.query("SELECT day::text AS day, plans FROM weekly_plan_days WHERE day = ANY($1::date[])", [past]);
    for (const r of rows) out.set(r.day, new Map(Object.entries(r.plans ?? {}).map(([userId, ids]) => [Number(userId), ids])));
    for (const d of past) if (!out.has(d)) out.set(d, await freezeRuleDay(d, db));
  }
  if (days.includes(today)) out.set(today, await liveRuleIds(db, userIds, today));
  const future = days.filter((d) => d > today);
  if (future.length) {
    // one read of the people's rules for every weekday, not one per future day
    const { rows: rules } = await db.query("SELECT * FROM visit_plan_rules WHERE user_id = ANY($1) AND active", [userIds]);
    const areaIds = await batchExpandAreas(rules, db);
    const byWeekday = new Map();
    for (const rule of rules) {
      if (!byWeekday.has(rule.day_of_week)) byWeekday.set(rule.day_of_week, new Map());
      byWeekday.get(rule.day_of_week).set(rule.user_id, new Set([...(areaIds.get(rule.id) ?? []), ...(rule.customer_ids ?? [])]));
    }
    // a forecast: today's owners (a future channel change is not known yet)
    for (const [dow, byUser] of byWeekday) byWeekday.set(dow, await onlyReachable(db, byUser, today));
    for (const d of future) out.set(d, byWeekday.get(weekdayOf(d)) ?? new Map());
  }
  return out;
}

// The planned customers of several people on one day: Map(user_id -> { ids, source: "plan" | "rule" | null }).
export async function plannedForUsers(userIds, day, { db = pool, today = yerevanToday() } = {}) {
  const out = new Map(userIds.map((id) => [id, { ids: [], source: null }]));
  if (!userIds.length) return out;
  const { rows } = await db.query("SELECT user_id, customer_ids, status, fallback_customer_ids FROM visit_plans WHERE user_id = ANY($1) AND plan_date = $2", [userIds, day]);
  const oneOff = new Map(rows.map((r) => [r.user_id, effectiveOneOffIds(r)]));
  const needRule = userIds.filter((id) => (oneOff.get(id) ?? null) === null);
  const rules = needRule.length ? ((await ruleIdsForDays(db, needRule, [day], today)).get(day) ?? new Map()) : new Map();
  for (const id of userIds) {
    const own = oneOff.get(id) ?? null;
    if (own !== null) out.set(id, { ids: own, source: "plan" });
    else if (rules.has(id)) out.set(id, { ids: rules.get(id), source: "rule" });
  }
  return out;
}

// One person's planned customers for every day from..to: Map(day -> ids[]); a day with neither a one-off plan nor a rule is absent.
export async function plannedDaysOf(userId, from, to, { db = pool, today = yerevanToday() } = {}) {
  const out = new Map();
  if (!userId || from > to) return out;
  const days = daysBetween(from, to);
  const { rows } = await db.query(
    "SELECT plan_date::text AS day, customer_ids, status, fallback_customer_ids FROM visit_plans WHERE user_id = $1 AND plan_date BETWEEN $2 AND $3",
    [userId, from, to]
  );
  const oneOff = new Map(rows.map((r) => [r.day, effectiveOneOffIds(r)]));
  const ruleDays = days.filter((d) => (oneOff.get(d) ?? null) === null);
  const rules = ruleDays.length ? await ruleIdsForDays(db, [userId], ruleDays, today) : new Map();
  for (const d of days) {
    const own = oneOff.get(d) ?? null;
    if (own !== null) out.set(d, own);
    else if (rules.get(d)?.has(userId)) out.set(d, rules.get(d).get(userId));
  }
  return out;
}
