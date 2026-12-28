// Payroll rules (owner, 2026-10-23). Pure calculation in computeMonthPay; the loaders below feed it from the database.
//   pay = daily rate x paid days + commission + premiums + bonuses - deductions        (balance = pay - what Cashflow already paid)
//   daily rate = fixed salary / the month's working days (Mon-Sat, minus company holidays)
//   a day is PAID when: it is marked completed (worked) or vacation; or it is a day off inside the person's paid allowance, or the birthday
//     gift; a half_day pays half; sick and unpaid pay nothing (sick does not use the allowance); a Sunday / company holiday marked "extra"
//     (worked on a day off) pays one extra day on top (owner, 2026-12-02; the kinds: shared/staffDays.js; an old "completed" there pays
//     nothing extra, as before); or nothing marks it and
//     - the person is visit-based and >= min % of that day's planned visits were done (company default 75 %), or
//     - the person is not visit-based (a normal working day), or the day has no planned customers (owner, 2026-10-23: a forgotten plan
//       is paid automatically; there is nothing to measure against). Planned = field/plannedCustomers.js: since 2026-12-01 (plan 1.3)
//       the weekly route rule counts too, not only one-off day plans;  a day marked unpaid, or a day off over the allowance, is not paid.
//       Today stays open until the % of an existing plan is reached.
//   commission = pct x (money collected | sales) of the person's channels, minus the excluded channels.
//   the rule of each DAY (payRules.js, owner 2026-12-09): salary, % basis and %, the visit rule and days off are read from the person's rule in
//     force on that day; a paid day pays (that day's salary / the month's working days); a payment or sale counts at that day's basis and %;
//     a day off uses that day's allowance minus the days off already paid this month. The % is rounded once, on the month total.
//   bonus claims (plan 1.8, owner 2026-11-29): a bonus-challenge reward claim that was approved or paid counts in the month it was approved
//     (Yerevan), read-only from the claim; a paid claim also counts as paid. A claim whose person + amount equal a manual "bonus" item of
//     that month or the month before (the challenge month, typed before the claim was approved) is a probable duplicate: shown flagged and
//     NOT added again.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { assignmentsOf, coveringRows } from "../team/staffAssignments.js";
import { plannedDaysOf, weeklyPlanPayFrom } from "../field/plannedCustomers.js";
import { rulesOf, ruleOn, ruleSpans, ruleFieldsOf, basisOnSql } from "./payRules.js";
import { excelTwinIds, paySourceSql } from "./paySales.js";
import { excelStopped } from "../erp/excelStopped.js";

export const STAFF_DEFAULTS = Object.freeze({ min_visit_pct: 75 });
export const MONTHS_EN = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

export function normalizeStaffSettings(raw) {
  const s = { ...STAFF_DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
  s.min_visit_pct = Math.min(100, Math.max(1, Math.round(Number(s.min_visit_pct) || STAFF_DEFAULTS.min_visit_pct)));
  return s;
}

export async function getStaffSettings(db = pool) {
  const { rows } = await db.query("SELECT staff_settings FROM app_settings WHERE id = 1");
  return normalizeStaffSettings(rows[0]?.staff_settings);
}

export async function saveStaffSettings(patch, db = pool) {
  const next = normalizeStaffSettings({ ...(await getStaffSettings(db)), ...patch });
  await db.query(
    `INSERT INTO app_settings (id, staff_settings) VALUES (1, $1::jsonb)
     ON CONFLICT (id) DO UPDATE SET staff_settings = EXCLUDED.staff_settings`,
    [JSON.stringify(next)]
  );
  return next;
}

// "YYYY-MM" -> { start: "YYYY-MM-01", end: "YYYY-MM-DD" (last day), days: ["YYYY-MM-01", ...] }
export function monthBounds(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const days = Array.from({ length: last }, (_, i) => `${m[1]}-${m[2]}-${String(i + 1).padStart(2, "0")}`);
  return { start: days[0], end: days[last - 1], days };
}

const isSunday = (ymd) => new Date(`${ymd}T00:00:00Z`).getUTCDay() === 0;

// "SM YVN 2026 OCT" -> { key: "sm yvn", month: "2026-10" }; null when the text carries no month.
// The Excel rule is exactly "<Position> <YYYY> <MON>", but people type it many ways (owner, 2026-10-27: a salary paid to Martin showed in
// Cashflow and Staff said "nothing paid"). Accepted too: "SEP 2026", "September 2026", "2026-09", "09/2026", "SM YVN, 2026 SEP.", extra spaces.
const MONTH_WORDS = [
  ["jan", "january", "հունվար"], ["feb", "february", "փետրվար"], ["mar", "march", "մարտ"], ["apr", "april", "ապրիլ"],
  ["may", "մայիս"], ["jun", "june", "հունիս"], ["jul", "july", "հուլիս"], ["aug", "august", "օգոստոս"],
  ["sep", "sept", "september", "սեպտեմբեր"], ["oct", "october", "հոկտեմբեր"], ["nov", "november", "նոյեմբեր"], ["dec", "december", "դեկտեմբեր"],
];
const monthIndex = (word) => MONTH_WORDS.findIndex((w) => w.includes(word.toLowerCase().replace(/\.$/, "")));
const normKey = (x) => String(x ?? "").toLowerCase().replace(/[.,;:()_\-/]+/g, " ").replace(/\s+/g, " ").trim();

export function parseSalaryInfo(info) {
  const text = String(info ?? "").trim();
  const patterns = [
    [/(\d{4})\s*[-/. ]\s*([\p{L}]{3,10}\.?)\s*$/u, (m) => [m[1], monthIndex(m[2])]],
    [/([\p{L}]{3,10}\.?)\s*[-/. ,]\s*(\d{4})\s*\.?$/u, (m) => [m[2], monthIndex(m[1])]],
    [/(\d{4})[-/.](\d{1,2})\s*$/, (m) => [m[1], Number(m[2]) - 1]],
    [/(\d{1,2})[-/.](\d{4})\s*$/, (m) => [m[2], Number(m[1]) - 1]],
  ];
  for (const [re, pick] of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const [year, mi] = pick(m);
    if (!(mi >= 0 && mi < 12)) continue;
    return { key: normKey(text.slice(0, m.index)), month: `${year}-${String(mi + 1).padStart(2, "0")}` };
  }
  return null;
}

// How strongly a payroll line's key names this person: 3 = their position or one of their pay keys, 2 = their full name, 1 = their first name
// or a text that contains their full name, 0 = not them.
export function salaryKeyMatches(key, staff) {
  return salaryMatchScore(key, staff) > 0;
}
function salaryMatchScore(key, staff) {
  const k = normKey(key);
  if (!k) return 0;
  const keys = new Set([staff.position, ...(staff.pay_keys ?? [])].map(normKey).filter(Boolean));
  if (keys.has(k)) return 3;
  const name = normKey(staff.name);
  if (!name) return 0;
  if (k === name) return 2;
  if (k === name.split(" ")[0] || ` ${k} `.includes(` ${name} `)) return 1;
  return 0;
}

// Every Salary row of the ledger with the month it pays (the month written in its Info, or -- when the Info has none -- the month it was paid
// in) and the ONE person it pays: the best match wins; a tie between two people (two Armens, a first name only) links nobody, so a payment
// is never counted twice -- it waits in the "not linked" list instead.
export async function salaryLines(db = pool) {
  const [{ rows }, { rows: staff }] = await Promise.all([
    db.query(
      `SELECT e.id, e.entry_date::text AS date, e.info, e.amount_amd::float8 AS amt, a.name AS account, a.kind AS account_kind
       FROM cash_entries e JOIN cash_categories c ON c.id = e.category_id LEFT JOIN cash_accounts a ON a.id = e.account_id
       WHERE lower(c.name) = 'salary'`
    ),
    db.query("SELECT id, name, position, pay_keys, active, start_date::text AS start_date, end_date::text AS end_date FROM staff_members"),
  ]);
  return rows.map((r) => {
    const p = parseSalaryInfo(r.info);
    const key = p ? p.key : normKey(r.info);
    let best = 0;
    let who = [];
    for (const s of staff) {
      const score = salaryMatchScore(key, s);
      if (score > best) [best, who] = [score, [s.id]];
      else if (score && score === best) who.push(s.id);
    }
    const month = p ? p.month : r.date.slice(0, 7);
    // A tie on the position ("SM YVN" when the old rep left and a new one took the job): the person who worked that month wins, then the
    // one still working here. Still a tie -> nobody.
    if (who.length > 1) {
      const byId = new Map(staff.map((s) => [s.id, s]));
      const narrow = (ids, keep) => {
        const kept = ids.filter((id) => keep(byId.get(id)));
        return kept.length ? kept : ids;
      };
      who = narrow(who, (s) => workedInMonth(s, month));
      if (who.length > 1) who = narrow(who, (s) => s.active);
    }
    return { ...r, key, month, month_from_date: !p, staff_id: who.length === 1 ? who[0] : null };
  });
}

export function workedInMonth(s, month) {
  const first = `${month}-01`;
  const last = `${month}-31`; // compared as text: every real date of the month is <= "YYYY-MM-31"
  return (!s.start_date || s.start_date <= last) && (!s.end_date || s.end_date >= first);
}

// Is the person on the Payroll list of `month`? Only in the months they worked: not before the start date, not after the end date
// (owner, 2026-12-06). A person switched off without an end date is on no list (the form now always stores the day they left).
export const onPayrollOf = (s, month) => workedInMonth(s, month) && (s.active || !!s.end_date);

// Salary rows of `month` that are linked to nobody: shown on Payroll so they can be linked to a person in one tap.
export async function unmatchedSalaryLines(month, db = pool, lines = null) {
  return (lines ?? (await salaryLines(db)))
    .filter((l) => l.month === month && l.staff_id === null)
    .map(({ id, date, info, amt, account, month_from_date }) => ({ id, date, info, amount_amd: -amt, account, month_from_date }));
}

/**
 * @param staff        a staff_members row
 * @param month        "YYYY-MM"
 * @param ctx          { today: "YYYY-MM-DD", holidays: Set, defaultMinPct, marks: Map(day -> status | { status, note, marked_by_name, marked_at }), visits: Map(day -> {planned, done}),
 *                       commissionBase: number, items: [{id, kind, amount_amd}], claims: [{id, amount_amd, status}], paid: number }
 */
// The unpaid part of a working day by its state (the team timesheet's "unpaid" column; "future" and "off" days are not counted).
const UNPAID_UNITS = { unpaid: 1, sick: 1, dayoff_unpaid: 1, half: 0.5 };

// the first day the visit rule without a login stops paying unmarked days (owner's answer, 2026-12-07)
export const NO_LOGIN_UNPAID_FROM = "2026-12-01";

// ctx.rules: the person's pay rules (payRules.js); without them the staff row is the rule of every day (unit tests, old callers).
// ctx.commissionSegments: [{ from, to, basis, pct, base }] (commissionSegmentsOf); without them one segment from the staff row + commissionBase.
export function computeMonthPay(staff, month, ctx) {
  const b = monthBounds(month);
  const holidays = ctx.holidays ?? new Set();
  const workingSet = b.days.filter((d) => !isSunday(d) && !holidays.has(d));
  const W = workingSet.length;
  const rules = ctx.rules?.length ? ctx.rules : null;
  const ruleOfDay = (d) => (rules ? ruleOn(rules, d) : staff);
  const shown = ruleFieldsOf(rules ? ruleOn(rules, shownDay(month, ctx.today)) : staff);
  // per rule: the paid units (a half day = 0.5), extra days, and days still to come; each pays (that rule's salary / W) a unit
  const perRule = new Map();
  const tally = (r) => {
    if (!perRule.has(r)) perRule.set(r, { fixed: Number(r.fixed_salary_amd) || 0, units: 0, unitsToDate: 0, extra: 0, extraToDate: 0, future: 0 });
    return perRule.get(r);
  };
  let dayoffsUsed = 0;
  const days = [];
  let paidDays = 0; // working days paid (a half day counts 0.5)
  let extraDays = 0; // a Sunday / holiday marked "extra" (worked on a day off): one more daily rate each
  let uncheckedDays = 0; // past working days nobody marked: paid (or not) by the automatic rule, not confirmed by a person
  let unpaidDays = 0; // working days not paid: absent, sick, a day off over the allowance (1 each), a half day (0.5); days to come are not
  for (const d of b.days) {
    const r = ruleOfDay(d);
    const t = tally(r);
    const minPct = r.min_visit_pct ?? ctx.defaultMinPct ?? STAFF_DEFAULTS.min_visit_pct;
    const working = !isSunday(d) && !holidays.has(d);
    const m = ctx.marks?.get(d) ?? null;
    const mark = typeof m === "string" ? m : (m?.status ?? null);
    const outside = (staff.start_date && d < String(staff.start_date).slice(0, 10)) || (staff.end_date && d > String(staff.end_date).slice(0, 10));
    const v = ctx.visits?.get(d) ?? null;
    const pct = v && v.planned > 0 ? Math.round((v.done / v.planned) * 100) : null;
    let state;
    // Sunday / holiday: not in the basis; only the explicit "extra" pays one more day (an old "completed" there, or a holiday added later on
    // a day already marked "completed", stays a day off: never a silent +1)
    if (!working) state = mark === "extra" && !outside ? "extra" : "off";
    else if (outside) state = "outside";
    else if (mark === "completed" || mark === "extra") state = "paid"; // "extra" on a day that is a working day again (holiday removed): worked
    else if (mark === "unpaid") state = "unpaid";
    else if (mark === "sick") state = "sick"; // not paid, and the paid-day-off allowance stays untouched (owner, 2026-12-02)
    else if (mark === "vacation") state = "vacation"; // paid
    else if (mark === "half_day") state = "half"; // half the daily rate
    else if (mark === "birthday_off") state = "dayoff_paid"; // the birthday gift (owner, 2026-11-03): paid, and it does not use the paid-day-off allowance
    else if (mark === "dayoff") {
      if (dayoffsUsed < (Number(r.paid_dayoffs_per_month) || 0)) {
        dayoffsUsed++;
        state = "dayoff_paid";
      } else state = "dayoff_unpaid";
    } else if (d > ctx.today) state = "future";
    else if (!r.visit_based) state = "paid";
    // the visit rule with no login: the visits cannot be read, so a day nobody marked is not paid (owner, 2026-12-07: "no pay"); the
    // accountant marks the days worked, or links the login. From December 2026 on: months before keep what they were paid by.
    else if (!staff.user_id && d >= NO_LOGIN_UNPAID_FROM) state = d === ctx.today ? "future" : "unpaid";
    else if (!staff.user_id) state = "paid";
    else if (!v || v.planned <= 0) state = "paid"; // nothing planned that day: paid automatically (owner's rule)
    else if (pct >= minPct) state = "paid";
    else state = d === ctx.today ? "future" : "unpaid"; // the day is not over yet
    const units = state === "paid" || state === "dayoff_paid" || state === "vacation" ? 1 : state === "half" ? 0.5 : 0;
    paidDays += units;
    t.units += units;
    if (d <= ctx.today) t.unitsToDate += units;
    unpaidDays += UNPAID_UNITS[state] ?? 0;
    if (state === "extra") {
      extraDays++;
      t.extra++;
      if (d <= ctx.today) t.extraToDate++;
    }
    if (state === "future") t.future++;
    // not checked (owner, 2026-12-02): a PAST working day still paid by the automatic rule that nobody confirmed; the accountant sees how many
    // are left. Today and later days are never "not checked" (the day is not over).
    const checked = !working || outside || !!mark || d >= ctx.today;
    if (!checked) uncheckedDays++;
    days.push({
      date: d, state, mark, checked, planned: v?.planned ?? null, done: v?.done ?? null, pct,
      note: m && typeof m === "object" ? (m.note ?? null) : null,
      marked_by_name: m && typeof m === "object" ? (m.marked_by_name ?? null) : null,
      marked_at: m && typeof m === "object" ? (m.marked_at ?? null) : null,
    });
  }
  const futureDays = days.filter((x) => x.state === "future").length;
  const round = (n) => Math.round(n);
  // each rule's days at its own daily rate, rounded once (one rule = exactly the old salary / W x days)
  const ratePay = (pick) => [...perRule.values()].reduce((s, x) => s + (W ? x.fixed / W : 0) * pick(x), 0);
  const dayPay = round(ratePay((x) => x.units + x.extra));
  const window = commissionWindow(staff, month);
  const segments = (ctx.commissionSegments ?? [{ from: window?.from ?? b.start, to: window?.to ?? b.end, basis: staff.commission_basis, pct: Number(staff.commission_pct) || 0, base: Number(ctx.commissionBase) || 0 }])
    .map((g) => ({ ...g, base: Number(g.base) || 0, pct: Number(g.pct) || 0 }));
  const earning = segments.filter((g) => g.basis && g.basis !== "none");
  const commissionBase = earning.reduce((s, g) => s + g.base, 0);
  // the parts of the month at their own basis and %, added exactly and rounded once (owner, 2026-12-09)
  const commission = round(earning.reduce((s, g) => s + (g.base * g.pct) / 100, 0));
  const sum = (kind) => (ctx.items ?? []).filter((i) => i.kind === kind).reduce((s, i) => s + Number(i.amount_amd), 0);
  const premiums = sum("premium");
  const bonuses = sum("bonus");
  const deductions = sum("deduction");
  const claims = markClaimDuplicates([...(ctx.items ?? []), ...(ctx.prevBonusItems ?? [])], ctx.claims ?? []);
  const counted = claims.filter((c) => !c.duplicate_of_item_id);
  const claimBonuses = counted.reduce((s, c) => s + Number(c.amount_amd), 0);
  // a recorded payout is credit even when the entitlement is a duplicate of a hand-typed bonus: the manual item is not proof it was paid
  const claimsPaid = claims.filter((c) => c.status === "paid").reduce((s, c) => s + Number(c.amount_amd), 0);
  const total = dayPay + commission + premiums + bonuses + claimBonuses - deductions;
  const paidCashflow = Number(ctx.paid) || 0;
  const paid = paidCashflow + claimsPaid;
  return {
    month,
    working_days: W,
    daily_rate: round(W ? shown.fixed_salary_amd / W : 0),
    paid_days: paidDays,
    extra_days: extraDays,
    unchecked_days: uncheckedDays,
    unpaid_days: unpaidDays,
    future_days: futureDays,
    day_pay: dayPay,
    // what is already earned today, and what the month can still reach if every remaining day is paid
    day_pay_to_date: round(ratePay((x) => x.unitsToDate + x.extraToDate)),
    day_pay_max: round(ratePay((x) => x.units + x.extra + x.future)),
    // from / to: the days counted, when the person started or left inside the month (null = the whole month); outside: no day counts;
    // no_channels: nothing is chosen to count, so the base is 0 until somebody picks the directions or "all"
    commission: {
      basis: earning.length === 1 ? earning[0].basis : shown.commission_basis, pct: earning.length === 1 ? earning[0].pct : shown.commission_pct,
      base_amd: round(commissionBase), amount: commission,
      from: window && !window.whole ? window.from : null, to: window && !window.whole ? window.to : null, outside: !window,
      no_channels: earning.length > 0 && staff.commission_all_channels !== true && !!window && ctx.hasChannels === false,
      // the month's parts when the rule changed inside it (each: its days, basis, %, base); one part = no list
      segments: earning.length > 1 ? earning.map((g) => ({ from: g.from, to: g.to, basis: g.basis, pct: g.pct, base_amd: round(g.base), amount: round((g.base * g.pct) / 100) })) : [],
    },
    // the rule shown for the month (in force today, or on the month's last day for a past month) and each rule's days when it changed
    rule: shown,
    rule_spans: rules ? ruleSpans(rules, b.start, b.end).map((x) => ({ from: x.from, to: x.to, ...ruleFieldsOf(x.rule) })) : [],
    // the visit rule is on but no login is linked: the visits cannot be read, so an unmarked past day is not paid until a person marks it
    visits_unknown: !staff.user_id && (rules ? ruleSpans(rules, b.start, b.end).some((x) => x.rule.visit_based) : !!staff.visit_based),
    premiums,
    bonuses,
    deductions,
    // approved / paid bonus-challenge claims of the month (each with duplicate_of_item_id when a manual bonus item already holds it)
    bonus_claims: claims,
    claim_bonuses: claimBonuses,
    total,
    // paid = what Cashflow paid (Salary rows) + the paid bonus claims
    paid,
    paid_cashflow: paidCashflow,
    paid_claims: claimsPaid,
    balance: total - paid,
    days,
  };
}

// Each claim gets duplicate_of_item_id: the id of a manual "bonus" item with the same amount (the person is the same by construction: both
// lists are one person's; the items are this month's and the previous month's bonuses), or null. One manual item covers at most one claim, so two equal claims and one manual
// item leave one claim counted.
// A claim admin / the CEO marked "not a duplicate" (payroll_not_duplicate) is always counted, but it still holds (reserved_item_id) the item
// it would have matched: marking one claim adds that claim and never moves the flag onto another claim of the same amount, this month or next.
export function markClaimDuplicates(items, claims) {
  const free = items.filter((i) => i.kind === "bonus").map((i) => ({ id: i.id, amount: Math.round(Number(i.amount_amd)) }));
  return claims.map((c) => {
    const k = free.findIndex((i) => i.amount === Math.round(Number(c.amount_amd)));
    const held = k >= 0 ? free.splice(k, 1)[0].id : null;
    return c.payroll_not_duplicate ? { ...c, duplicate_of_item_id: null, reserved_item_id: held } : { ...c, duplicate_of_item_id: held };
  });
}

const prevMonth = (month) => {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};

// ---- loaders ---------------------------------------------------------------------------------------------------------------

export async function holidaysOf(month, db = pool) {
  const b = monthBounds(month);
  const { rows } = await db.query("SELECT holiday_date::text AS d FROM company_holidays WHERE holiday_date BETWEEN $1 AND $2", [b.start, b.end]);
  return new Set(rows.map((r) => r.d));
}

// planned = the customers the person had to visit that day; done = how many of THEM got a check-in by the person that day.
// From app_settings.weekly_plan_pay_from on (plan 1.3, owner 2026-11-29) the day's planned list is field/plannedCustomers.js: an approved
// one-off day plan, else the plan in force before a waiting / refused change, else the weekly route rule (frozen once the day is over).
// Days before that date keep the old count -- approved one-off plans only -- so months already paid are not recalculated.
// Days after today are not measured (pay shows them as "future"), so they are not resolved either; upTo can stop earlier still.
export async function visitsOf(userId, month, db = pool, today = yerevanToday(), { upTo = null, payFrom: givenPayFrom = null } = {}) {
  const out = new Map();
  if (!userId) return out;
  const b = monthBounds(month);
  const payFrom = givenPayFrom ?? (await weeklyPlanPayFrom(db));
  if (b.start < payFrom) {
    const { rows } = await db.query(
      `SELECT p.plan_date::text AS day, cardinality(p.customer_ids) AS planned,
              (SELECT COUNT(DISTINCT c.customer_id)::int FROM checkins c
                WHERE c.user_id = p.user_id AND c.customer_id = ANY(p.customer_ids)
                  AND (c.timestamp AT TIME ZONE 'Asia/Yerevan')::date = p.plan_date) AS done
       FROM visit_plans p WHERE p.user_id = $1 AND p.status = 'approved' AND p.plan_date BETWEEN $2 AND $3 AND p.plan_date < $4::date`,
      [userId, b.start, b.end, payFrom]
    );
    for (const r of rows) out.set(r.day, { planned: r.planned, done: r.done });
  }
  const from = b.start > payFrom ? b.start : payFrom;
  const to = [b.end, today, upTo ?? b.end].sort()[0];
  if (from > to) return out;
  const planned = await plannedDaysOf(userId, from, to, { db, today });
  if (!planned.size) return out;
  const { rows: visited } = await db.query(
    `SELECT DISTINCT (timestamp AT TIME ZONE 'Asia/Yerevan')::date::text AS day, customer_id FROM checkins
     WHERE user_id = $1 AND (timestamp AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $2 AND $3`,
    [userId, from, to]
  );
  const seen = new Set(visited.map((r) => `${r.day}:${r.customer_id}`));
  for (const [day, ids] of planned) out.set(day, { planned: ids.length, done: ids.filter((id) => seen.has(`${day}:${id}`)).length });
  return out;
}

// The days of `month` a person's percentage is counted for: only while they work here (owner, 2026-12-06: a rep who started on the 14th
// was paid the % of the money collected from the 1st). null = no day of the month is inside the start / end dates.
// The day whose rule a month shows: today inside the month, else the month's last day (a past month) or first day (a month ahead).
export function shownDay(month, today = yerevanToday()) {
  const b = monthBounds(month);
  return today < b.start ? b.start : today > b.end ? b.end : today;
}

export function commissionWindow(staff, month) {
  const b = monthBounds(month);
  const day = (v) => (v ? String(v).slice(0, 10) : null);
  const start = day(staff.start_date);
  const end = day(staff.end_date);
  const from = start && start > b.start ? start : b.start;
  const to = end && end < b.end ? end : b.end;
  return from > to ? null : { from, to, whole: from === b.start && to === b.end };
}

// Which rows count for the person. "All directions" (commission_all_channels): every row. Otherwise the rows that are theirs ON THE
// ROW'S DAY (staff_assignments, team/staffAssignments.js): a direction given from the 17th counts from the 17th. A client given to one
// person beats the direction: that client's rows count for the person named on the client row, and for nobody through the direction.
// The client row takes the money away from the direction only while its person can earn it that day: works here then, has a percentage,
// and is not an "all directions" person (a manager above the rep). Otherwise the money would count for nobody.
// The "never counted" list is about directions: a client given by name counts whatever its rows' direction is.
// $3 = the person's id, $4 = the directions never counted. `col` = the row's Sales Rep column, `day` = its date, `cust` = its client id.
const covers = (day) => `a.from_date <= ${day} AND (a.to_date IS NULL OR a.to_date >= ${day})`;
const mineSql = (staff, col, day, cust) =>
  `${staff.commission_all_channels === true
    ? `($3::int IS NULL OR TRUE) AND NOT (lower(trim(COALESCE(${col}, ''))) = ANY($4))`
    : `(EXISTS (SELECT 1 FROM staff_assignments a WHERE a.staff_id = $3 AND a.erp_customer_id IS NOT NULL AND a.erp_customer_id = ${cust} AND ${covers(day)})
        OR (EXISTS (SELECT 1 FROM staff_assignments a WHERE a.staff_id = $3 AND a.channel_code IS NOT NULL
                     AND lower(trim(a.channel_code)) = lower(trim(COALESCE(${col}, ''))) AND ${covers(day)})
            AND NOT (lower(trim(COALESCE(${col}, ''))) = ANY($4))
            AND NOT EXISTS (SELECT 1 FROM staff_assignments a JOIN staff_members h ON h.id = a.staff_id
                             WHERE a.erp_customer_id IS NOT NULL AND a.erp_customer_id = ${cust} AND ${covers(day)}
                               AND h.commission_all_channels IS NOT TRUE AND ${basisOnSql("h", day)} <> 'none'
                               AND (h.start_date IS NULL OR h.start_date <= ${day}) AND (h.end_date IS NULL OR h.end_date >= ${day}))))`}`;
const excludedOf = (staff) => (staff.commission_excluded ?? []).map((c) => String(c).trim().toLowerCase());

// The person's rule spans inside the days their % is counted (commissionWindow), joined when basis and % stay the same:
// [{ from, to, basis, pct }] (basis "none" spans included). Without rules: one span from the staff row.
export function commissionSpans(staff, month, rules = null) {
  const w = commissionWindow(staff, month);
  if (!w) return [];
  if (!rules?.length) return [{ from: w.from, to: w.to, basis: staff.commission_basis, pct: Number(staff.commission_pct) || 0 }];
  const out = [];
  for (const x of ruleSpans(rules, w.from, w.to)) {
    const basis = x.rule.commission_basis;
    const pct = Number(x.rule.commission_pct) || 0;
    const last = out[out.length - 1];
    if (last && last.basis === basis && last.pct === pct) last.to = x.to;
    else out.push({ from: x.from, to: x.to, basis, pct });
  }
  return out;
}

// The money one basis counts for the person between two days: money collected ("Oil order" cash in the ledger) or sales (order lines), by
// channel. byChannel: split by the Sales Rep of each row, biggest first. Once the Excel stopped (plan X2) the rows come from the app as well
// (paySales.js: delivered orders on their delivery day, returns in their own month; a row without a Sales Rep by the customer's channel).
async function baseBetween(staff, basis, from, to, db, byChannel = false) {
  const params = [from, to, staff.id ?? null, excludedOf(staff)];
  const stopped = !!(await excelStopped(db));
  const [amount, rep] = ["s.amount", "s.rep"];
  const twins = stopped && basis !== "collected" ? await excelTwinIds(db) : [];
  const where = `${paySourceSql(basis, stopped, twins)} s WHERE ${mineSql(staff, "s.rep", "s.day", "s.cust")}`;
  if (!byChannel) {
    const { rows } = await db.query(`SELECT COALESCE(SUM(${amount}), 0)::float8 AS base FROM ${where}`, params);
    return rows[0].base;
  }
  const { rows } = await db.query(
    `SELECT max(trim(COALESCE(${rep}, ''))) AS channel, SUM(${amount})::float8 AS amd FROM ${where}
      GROUP BY lower(trim(COALESCE(${rep}, ''))) HAVING SUM(${amount}) <> 0 ORDER BY 2 DESC, 1`,
    params
  );
  return rows;
}

// The commission of a month in parts: one per span of the same basis and % (commissionSpans), each with its base. The month's % is
// computed from them (computeMonthPay). rules: the person's pay rules (null = the staff row).
export async function commissionSegmentsOf(staff, month, rules = null, db = pool) {
  const spans = commissionSpans(staff, month, rules);
  return Promise.all(spans.map(async (g) => ({ ...g, base: g.basis === "none" ? 0 : await baseBetween(staff, g.basis, g.from, g.to, db) })));
}

// The commission base of one person for a month by the staff row's basis (kept for callers without rules).
export async function commissionBaseOf(staff, month, db = pool) {
  const segs = await commissionSegmentsOf(staff, month, null, db);
  return segs.reduce((s, g) => s + g.base, 0);
}

// The commission base split by direction (the Sales Rep of each row), biggest first: what the person's "% of ..." line is made of. The
// same rows, filters and days as the month's parts, so the parts add up to its number. A month whose rule changed basis inside it gives
// each line its basis.
export async function commissionPartsOf(staff, month, db = pool, rules = undefined) {
  const r = rules === undefined ? ((await rulesOf([staff.id], db)).get(staff.id) ?? null) : rules;
  const spans = commissionSpans(staff, month, r).filter((g) => g.basis !== "none");
  if (!spans.length) return [];
  const merged = new Map();
  for (const g of spans) {
    for (const row of await baseBetween(staff, g.basis, g.from, g.to, db, true)) {
      const key = `${g.basis}|${String(row.channel).toLowerCase()}`;
      const cur = merged.get(key) ?? { channel: row.channel, basis: g.basis, amd: 0 };
      cur.amd += row.amd;
      merged.set(key, cur);
    }
  }
  const all = [...merged.values()].filter((x) => x.amd !== 0).sort((a, b) => b.amd - a.amd || String(a.channel).localeCompare(String(b.channel)));
  const parts = all.map((x) => ({ channel: x.channel, basis: x.basis, amd: Math.round(x.amd) }));
  // each part is rounded to a dram; the leftover dram or two goes to the biggest one, so the list adds up to the base shown above it
  if (parts.length) parts[0].amd += Math.round(all.reduce((sum, x) => sum + x.amd, 0)) - parts.reduce((sum, c) => sum + c.amd, 0);
  return parts;
}

// What Cashflow already paid this person for the month: Salary rows whose Info names the person (see parseSalaryInfo / salaryKeyMatches).
// `lines` = those rows, oldest first: the day, the amount and where the money came from (a cash desk or a bank account), for the
// person's "Paid" list (owner, 2026-12-05).
export async function paidOf(staff, month, db = pool, lines = null) {
  let paid = 0;
  const mine = [];
  for (const l of lines ?? (await salaryLines(db))) {
    if (l.month === month && l.staff_id === staff.id) {
      paid += -l.amt; // salary rows are negative (money out)
      mine.push({ id: l.id, date: l.date, amount_amd: -l.amt, account: l.account ?? null, account_kind: l.account_kind ?? null });
    }
  }
  mine.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  return { paid, count: mine.length, lines: mine };
}

// day -> { status, note, marked_by, marked_by_name, marked_at }: who marked the day, when, and the note they left (shown in the day sheet).
export async function marksOf(staffId, month, db = pool) {
  const b = monthBounds(month);
  const { rows } = await db.query(
    `SELECT d.day::text AS day, d.status, d.note, d.marked_by, u.name AS marked_by_name, d.marked_at
     FROM staff_days d LEFT JOIN users u ON u.id = d.marked_by WHERE d.staff_id = $1 AND d.day BETWEEN $2 AND $3`,
    [staffId, b.start, b.end]
  );
  return new Map(rows.map(({ day, ...r }) => [day, r]));
}

// Marks one day (status null = clear it). note: a string sets it, null clears it, undefined keeps the note already there (owner, 2026-12-02:
// changing the kind of a day must not lose the reason typed before). Run it inside the caller's transaction: it returns the day as it was and as
// it is now ({ status, note } or null each), for the staff_audit line the caller writes in the same transaction.
// known: the caller already read the day in this transaction -- an object = the row, locked FOR UPDATE by the caller (not read again); null =
// there was no row: the day is only INSERTed (ON CONFLICT DO NOTHING) and { conflict: true } comes back, nothing written, when somebody
// marked it in the meantime. insertOnly: never change a day that has a mark (the same { conflict: true } when it has one).
export async function setDayMark(staffId, day, status, { note, actorId = null, db = pool, known, insertOnly = false } = {}) {
  let before;
  if (known !== undefined && !insertOnly) before = known;
  else if (!insertOnly) {
    const { rows } = await db.query("SELECT status, note FROM staff_days WHERE staff_id = $1 AND day = $2 FOR UPDATE", [staffId, day]);
    before = rows[0] ? { status: rows[0].status, note: rows[0].note ?? null } : null;
  } else before = null;
  if (before === null && (insertOnly || known === null)) {
    if (status === null) return { before: null, after: null }; // nothing there, nothing to clear
    const { rows: saved } = await db.query(
      `INSERT INTO staff_days (staff_id, day, status, note, marked_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (staff_id, day) DO NOTHING
       RETURNING status, note`,
      [staffId, day, status, note ?? null, actorId]
    );
    if (!saved.length) return { before: null, after: null, conflict: true };
    return { before: null, after: { status: saved[0].status, note: saved[0].note ?? null } };
  }
  if (status === null) {
    await db.query("DELETE FROM staff_days WHERE staff_id = $1 AND day = $2", [staffId, day]);
    return { before, after: null };
  }
  const { rows: saved } = await db.query(
    `INSERT INTO staff_days (staff_id, day, status, note, marked_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (staff_id, day) DO UPDATE SET status = EXCLUDED.status, note = CASE WHEN $6 THEN EXCLUDED.note ELSE staff_days.note END,
       marked_by = EXCLUDED.marked_by, marked_at = now()
     RETURNING status, note`,
    [staffId, day, status, note ?? null, actorId, note !== undefined]
  );
  return { before, after: { status: saved[0].status, note: saved[0].note ?? null } };
}

export async function itemsOf(staffId, month, db = pool) {
  const b = monthBounds(month);
  const { rows } = await db.query(
    "SELECT id, kind, amount_amd::float8 AS amount_amd, note, created_at FROM staff_pay_items WHERE staff_id = $1 AND month = $2 AND deleted_at IS NULL ORDER BY created_at, id",
    [staffId, b.start]
  );
  return rows;
}

// The person's bonus-challenge reward claims approved (or approved and then paid) in `month`, Yerevan time. A person with no login has none.
export async function claimsOf(staff, month, db = pool) {
  if (!staff.user_id) return [];
  const { rows } = await db.query(
    `SELECT c.id, c.amount_amd::float8 AS amount_amd, c.status, c.approved_at, c.paid_at, c.payment_reference, t.title, c.payroll_not_duplicate
     FROM bonus_reward_claims c
     JOIN bonus_challenge_rounds r ON r.id = c.round_id
     JOIN bonus_challenge_templates t ON t.id = r.template_id
     WHERE c.user_id = $1 AND c.status IN ('approved', 'paid') AND c.approved_at IS NOT NULL
       AND to_char(c.approved_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM') = $2
     ORDER BY c.approved_at, c.id`,
    [staff.user_id, month]
  );
  return rows;
}

// rules: a Map(staff id -> pay rules) loaded once for a whole list (payRules.js rulesOf); without it the person's rules are read here.
// assignments: every person's direction rows loaded once for a whole list (assignmentsOf()); without it the person's rows are read here.
export async function payForStaff(staff0, month, { settings, holidays, today = yerevanToday(), db = pool, lines = null, rules = null, assignments = null } = {}) {
  // the rule of each day (payRules.js): a later change never rewrites the days before it. The person row shows the month's rule.
  const own = (rules ?? (await rulesOf([staff0.id], db))).get(staff0.id) ?? [];
  const staff = own.length ? { ...staff0, ...ruleFieldsOf(ruleOn(own, shownDay(month, today))) } : staff0;
  const b = monthBounds(month);
  const spans = own.length ? ruleSpans(own, b.start, b.end).map((x) => x.rule) : [staff];
  // the person's directions that cover a day of the month the % is counted for (shown on their page; none = the % counts nothing)
  const window = commissionWindow(staff, month);
  const earns = commissionSpans(staff, month, own.length ? own : null).some((g) => g.basis !== "none");
  const mine = (assignments ?? (await assignmentsOf([staff.id], db))).filter((a) => a.staff_id === staff.id);
  const channels = window && staff.commission_all_channels !== true && earns ? coveringRows(mine, window.from, window.to) : [];
  const [marks, visits, commissionSegments, items, paid, claims, prevItems, prevClaims] = await Promise.all([
    marksOf(staff.id, month, db),
    spans.some((r) => r.visit_based) ? visitsOf(staff.user_id, month, db, today) : new Map(),
    commissionSegmentsOf(staff, month, own.length ? own : null, db),
    itemsOf(staff.id, month, db),
    paidOf(staff, month, db, lines),
    claimsOf(staff, month, db),
    itemsOf(staff.id, prevMonth(month), db),
    claimsOf(staff, prevMonth(month), db),
  ]);
  // last month's bonuses already holding last month's claims cannot hold this month's too (one item, one claim, across months). Last month
  // matches its own items first, so matching its claims against its items alone uses up exactly the items it used.
  const usedPrev = new Set(markClaimDuplicates(prevItems, prevClaims).map((c) => c.duplicate_of_item_id ?? c.reserved_item_id).filter(Boolean));
  const pay = computeMonthPay(staff, month, {
    today,
    holidays: holidays ?? (await holidaysOf(month, db)),
    defaultMinPct: (settings ?? (await getStaffSettings(db))).min_visit_pct,
    marks,
    visits,
    rules: own,
    commissionSegments,
    hasChannels: channels.length > 0 || staff.commission_all_channels === true,
    items,
    claims,
    // a claim is matched against this month's manual bonuses first, then last month's (one item holds at most one claim of this month)
    prevBonusItems: prevItems.filter((i) => i.kind === "bonus" && !usedPrev.has(i.id)),
    paid: paid.paid,
  });
  return {
    ...pay, items, payments: paid.count, payment_lines: paid.lines, fixed_salary_amd: Number(staff.fixed_salary_amd) || 0,
    channels: channels.filter((a) => a.channel_code).map((a) => ({ code: a.channel_code, name: a.channel_name ?? null, from_date: a.from_date, to_date: a.to_date })),
    // single clients given to the person: counted for them whoever has the client's direction
    clients: channels.filter((a) => a.erp_customer_id).map((a) => ({ erp_customer_id: a.erp_customer_id, name: a.customer_name ?? null, from_date: a.from_date, to_date: a.to_date })),
  };
}
