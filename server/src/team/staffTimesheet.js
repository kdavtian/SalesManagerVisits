// The team timesheet (owner, 2026-12-02: "like the old Excel Tabel"): the whole team x the days of a month in one answer, marking many days at
// once, and the same month as an .xlsx file. Pay is NOT computed here: every row is payroll.js payForStaff (the numbers of the Payroll list
// and the person's page). Who may see / mark a row is decided by the caller (routes/staff.js scope + shared/roles.js canMarkStaffDays) and
// passed in as functions; the day-kind rules (a Sunday / holiday takes only "worked on a day off", a working day never does, nothing is
// marked outside the person's start / end dates) live here once, for the one-day PUT and the bulk mark alike.
import ExcelJS from "exceljs";
import { pool } from "../db/pool.js";
import { DAY_MARKS, MARKS_ON_NON_WORKING_DAYS, MARKS_ON_WORKING_DAYS, TIMESHEET_CODES } from "../shared/staffDays.js";
import { monthBounds, holidaysOf, payForStaff, setDayMark, getStaffSettings, salaryLines } from "../money/payroll.js";
import { assignmentsOf } from "./staffAssignments.js";
import { payHistoryOf } from "../money/salaryHistory.js";
import { logStaffChange, inTransaction } from "./staffAudit.js";

export const MAX_BULK_MARKS = 2000; // a month of 60 people; more is a mistake (or an attack), refused whole
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const isRealDay = (day) => typeof day === "string" && DATE.test(day) && Boolean(monthBounds(day.slice(0, 7))?.days.includes(day));
const isSunday = (ymd) => new Date(`${ymd}T00:00:00Z`).getUTCDay() === 0;
const outsideOf = (person, day) =>
  Boolean((person.start_date && day < String(person.start_date).slice(0, 10)) || (person.end_date && day > String(person.end_date).slice(0, 10)));

// The messages the one-day PUT has always answered with (an older phone shows them as they are).
export const DAY_RULE_ERRORS = {
  unknown_status: "Unknown status",
  non_working_day: "A Sunday or a holiday can only be marked as worked",
  working_day: "Only a Sunday or a holiday can be marked as worked on a day off",
  outside: "This day is outside the person's start and end dates",
};

/**
 * May this kind be put on this day of this person? -> { status } (the kind to store) or { reason } (a key of DAY_RULE_ERRORS).
 * Clearing (status null) is always allowed. `sundayWorked`: the one-day sheet sends "worked" for a Sunday / holiday and means "worked on a
 * day off" (stored as the explicit "extra"); a bulk mark never does that -- "worked" over a row skips its Sundays instead of paying them.
 */
export function checkDayKind({ day, status, holidays, person, sundayWorked = false }) {
  if (status === null) return { status: null };
  if (!DAY_MARKS.includes(status)) return { reason: "unknown_status" };
  const nonWorking = isSunday(day) || holidays.has(day);
  let s = status;
  if (nonWorking && s === "completed" && sundayWorked) s = "extra";
  if (nonWorking && !MARKS_ON_NON_WORKING_DAYS.includes(s)) return { reason: "non_working_day" };
  if (!nonWorking && !MARKS_ON_WORKING_DAYS.includes(s)) return { reason: "working_day" };
  if (person && outsideOf(person, day)) return { reason: "outside" };
  return { status: s };
}

// Sets / changes / clears one day and logs it in staff_audit (day_marked) in the caller's transaction. note: a string sets it, null clears
// it, undefined keeps it. Returns "changed", "unchanged" (the same kind and note again change nothing and log nothing) or "conflict" (with
// `known` null or `insertOnly`: somebody marked the day meanwhile; nothing written, nothing logged). known / insertOnly: setDayMark.
export async function writeDayMark(db, { staffId, staffName, day, status, note, actor, known, insertOnly = false }) {
  const { before, after, conflict } = await setDayMark(staffId, day, status, { note, actorId: actor.id, db, known, insertOnly });
  if (conflict) return "conflict";
  if (JSON.stringify(before) === JSON.stringify(after)) return "unchanged";
  await logStaffChange(db, { staffId, staffName, action: "day_marked", before: before && { day, ...before }, after: after && { day, ...after }, actor });
  return "changed";
}

const cleanNote = (m) => {
  if (m.clear_note === true) return null;
  const text = typeof m.note === "string" ? m.note.trim().slice(0, 300) : "";
  return text || undefined; // missing / empty keeps the note there, as the one-day PUT
};

// "Confirm the not-checked days" (owner review, 2026-12-02): a past working day nobody marked is stored as what the automatic rule decided
// for it -- "worked" where payroll.js pays it, "absent" where it does not (a visit-based person below the visit plan) -- so confirming
// never changes anybody's pay. The rule is payroll.js payForStaff itself, run when the request is applied (never the grid the screen had);
// a mark made after that is safe too: the day is only INSERTed.
const CONFIRM_AS = { paid: "completed", unpaid: "unpaid" };
async function ruleStatesOf(people, month, today) {
  const [settings, holidays, lines, history, assignments] = await Promise.all([getStaffSettings(), holidaysOf(month), salaryLines(), payHistoryOf(people.map((p) => p.id)), assignmentsOf(people.map((p) => p.id))]);
  const out = new Map(); // "id:day" -> the day as payroll computes it
  await mapLimited(people, 6, async (p) => {
    const pay = await payForStaff(p, month, { settings, holidays, today, lines, history, assignments });
    for (const d of pay.days) out.set(`${p.id}:${d.date}`, d);
  });
  return out;
}

/**
 * Many marks of one month in ONE transaction: every mark is checked like the one-day PUT (the person visible and markable by this user, a
 * real day of `month`, the kind allowed that day, inside the start / end dates); the allowed ones are written with one staff_audit line per
 * changed day, the others come back in `skipped` with the reason. A mark equal to what is there changes nothing (`unchanged`). Every mark
 * names its `status` (null clears the day); a mark without one is skipped ("unknown_status"), never read as "clear".
 * onlyUnmarked: a day that has any mark is skipped ("already_marked"), also one marked by somebody else while this request runs (the day is
 * only INSERTed): "confirm" never overwrites a mark made after the grid was loaded.
 * confirmUnchecked (implies onlyUnmarked): the marks name only the days ({ staff_id, day }); each not-checked day is stored as the rule
 * decided it (CONFIRM_AS), a day that is not "not checked" now is skipped ("already_checked"). `confirmed` counts what each became.
 * @param who { people: Map(id -> staff row), canMark(id), blockOf(id) -> "own" | "not_boss" }
 */
export async function applyBulkMarks({ month, marks, onlyUnmarked = false, confirmUnchecked = false, today, actor, who }) {
  const b = monthBounds(month);
  const holidays = await holidaysOf(month);
  const insertOnly = onlyUnmarked || confirmUnchecked;
  const skipped = [];
  const todo = [];
  const seen = new Set();
  for (const m of marks) {
    const staffId = Number(m?.staff_id);
    const day = m?.day;
    const skip = (reason) => skipped.push({ staff_id: Number.isInteger(staffId) ? staffId : null, day: typeof day === "string" ? day.slice(0, 10) : null, reason });
    const person = Number.isInteger(staffId) ? who.people.get(staffId) : null;
    if (!person) { skip("not_allowed"); continue; }
    if (!who.canMark(staffId)) { skip(who.blockOf(staffId)); continue; }
    if (!isRealDay(day) || !b.days.includes(day)) { skip("bad_date"); continue; }
    const key = `${staffId}:${day}`;
    if (seen.has(key)) { skip("duplicate"); continue; }
    seen.add(key);
    // a visit-rule person without a login: their unmarked days are unpaid only because nobody can read their visits; confirming would store
    // them as absences that stay after the login is linked. Left for a person to mark.
    if (confirmUnchecked && person.visit_based && !person.user_id) { skip("no_login"); continue; }
    if (confirmUnchecked) { todo.push({ staffId, day, person, name: person.name }); continue; } // the kind is the rule's, at apply time
    if (!m || typeof m !== "object" || !Object.hasOwn(m, "status")) { skip("unknown_status"); continue; }
    const rule = checkDayKind({ day, status: m.status, holidays, person });
    if (rule.reason) { skip(rule.reason); continue; }
    todo.push({ staffId, day, status: rule.status, note: cleanNote(m), name: person.name });
  }
  let applied = 0;
  let unchanged = 0;
  const confirmed = { completed: 0, unpaid: 0 };
  const rule = confirmUnchecked && todo.length ? await ruleStatesOf([...new Map(todo.map((x) => [x.staffId, x.person])).values()], month, today) : null;
  if (todo.length) {
    await inTransaction(async (db) => {
      // what is there now, locked for the rest of the transaction (one query for the whole list); setDayMark does not read it again
      const { rows } = await db.query(
        `SELECT d.staff_id, d.day::text AS day, d.status, d.note FROM staff_days d
         JOIN unnest($1::int[], $2::date[]) AS k(staff_id, day) ON k.staff_id = d.staff_id AND k.day = d.day FOR UPDATE OF d`,
        [todo.map((x) => x.staffId), todo.map((x) => x.day)]
      );
      const now = new Map(rows.map((r) => [`${r.staff_id}:${r.day}`, { status: r.status, note: r.note ?? null }]));
      for (const x of todo) {
        const cur = now.get(`${x.staffId}:${x.day}`) ?? null;
        if (insertOnly && cur) { skipped.push({ staff_id: x.staffId, day: x.day, reason: "already_marked" }); continue; }
        if (confirmUnchecked) {
          const d = rule.get(`${x.staffId}:${x.day}`);
          x.status = d && d.checked === false && !d.mark ? CONFIRM_AS[d.state] : undefined;
          const ok = x.status && checkDayKind({ day: x.day, status: x.status, holidays, person: x.person }).status === x.status;
          if (!ok) { skipped.push({ staff_id: x.staffId, day: x.day, reason: "already_checked" }); continue; }
        }
        const same = x.status === null ? !cur : cur && cur.status === x.status && (x.note === undefined || cur.note === x.note);
        if (same) { unchanged++; continue; }
        let out = await writeDayMark(db, { staffId: x.staffId, staffName: x.name, day: x.day, status: x.status, note: x.note, actor, known: cur, insertOnly });
        // no row when read, one now: somebody marked the day meanwhile. "Only unmarked" leaves it; a plain mark is written over it as the
        // one-day PUT would (read and locked this time, so the log line has what was there)
        if (out === "conflict" && !insertOnly) out = await writeDayMark(db, { staffId: x.staffId, staffName: x.name, day: x.day, status: x.status, note: x.note, actor });
        if (out === "conflict") skipped.push({ staff_id: x.staffId, day: x.day, reason: "already_marked" });
        else if (out === "changed") {
          applied++;
          if (confirmUnchecked) confirmed[x.status]++;
        } else unchanged++;
      }
    });
  }
  return confirmUnchecked ? { applied, unchanged, skipped, confirmed } : { applied, unchanged, skipped };
}

// ---- the grid ------------------------------------------------------------------------------------------------------------------------
// A day as the grid sends it: the pay's day without the empty fields (930 cells a month); the note and who marked only for those who mark.
function cellOf(d, withNotes) {
  const out = { date: d.date, state: d.state };
  if (d.mark) out.mark = d.mark;
  if (d.checked === false) out.checked = false;
  if (d.planned != null) Object.assign(out, { planned: d.planned, done: d.done, pct: d.pct });
  if (withNotes && d.mark) {
    if (d.note) out.note = d.note;
    if (d.marked_by_name) out.marked_by_name = d.marked_by_name;
    if (d.marked_at) out.marked_at = d.marked_at;
  }
  return out;
}

// Runs fn over the list, at most `limit` at a time (each person is ~8 small queries; all 30 at once would just queue on the pool).
async function mapLimited(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  }));
  return out;
}

/**
 * The month for the given people (already scoped by the caller, in the Payroll list's order): the days with their weekday and whether they
 * are worked, one row per person with every day's state and the totals, and the footer totals.
 * @param who { canMark(id), blockOf(id), selfId }
 */
export async function buildTimesheet({ people, month, today, who }) {
  const b = monthBounds(month);
  const [settings, holidays, lines, history, assignments, profile] = await Promise.all([
    getStaffSettings(), holidaysOf(month), salaryLines(), payHistoryOf(people.map((p) => p.id)), assignmentsOf(people.map((p) => p.id)),
    pool.query("SELECT name FROM company_profile WHERE id = 1"),
  ]);
  const days = b.days.map((date) => ({ date, wd: (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7, off: isSunday(date) || holidays.has(date), holiday: holidays.has(date) }));
  const rows = await mapLimited(people, 6, async (p) => {
    const pay = await payForStaff(p, month, { settings, holidays, today, lines, history, assignments });
    const canMark = who.canMark(p.id);
    return {
      id: p.id, name: p.name, position: p.position, kind: p.kind, reports_to: p.reports_to, active: p.active, start_date: p.start_date, end_date: p.end_date,
      can_mark: canMark, mark_block: canMark ? null : who.blockOf(p.id), is_self: who.selfId === p.id,
      working_days: pay.working_days, daily_rate: pay.daily_rate, paid_days: pay.paid_days, extra_days: pay.extra_days, unpaid_days: pay.unpaid_days,
      unchecked_days: pay.unchecked_days, day_pay: pay.day_pay, total: pay.total, paid: pay.paid, balance: pay.balance,
      visits_unknown: pay.visits_unknown,
      days: pay.days.map((d) => cellOf(d, canMark)),
    };
  });
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  return {
    month, today, company_name: profile.rows[0]?.name ?? null, days, rows,
    totals: { paid_days: sum("paid_days"), extra_days: sum("extra_days"), unpaid_days: sum("unpaid_days"), unchecked_days: sum("unchecked_days"), total: sum("total"), paid: sum("paid"), balance: sum("balance") },
  };
}

// ---- the file ------------------------------------------------------------------------------------------------------------------------
const HY_MONTHS = ["Հունվար", "Փետրվար", "Մարտ", "Ապրիլ", "Մայիս", "Հունիս", "Հուլիս", "Օգոստոս", "Սեպտեմբեր", "Հոկտեմբեր", "Նոյեմբեր", "Դեկտեմբեր"];
const HY_WEEKDAYS = ["Եր", "Եք", "Չո", "Հի", "Ու", "Շա", "Կի"]; // Monday first
// The legend of the file, Armenian first (printed documents are Armenian, KADDev rule 15).
const LEGEND = [
  [TIMESHEET_CODES.completed, "Աշխատել է"], [TIMESHEET_CODES.half_day, "Կես օր"], [TIMESHEET_CODES.vacation, "Արձակուրդ (վճարվող)"],
  [TIMESHEET_CODES.dayoff, "Հանգստյան օր (ըստ թույլատրվածի)"], [TIMESHEET_CODES.birthday_off, "Ծննդյան օր (վճարվող)"], [TIMESHEET_CODES.sick, "Հիվանդ (չվճարվող)"],
  [TIMESHEET_CODES.unpaid, "Բացակա (չվճարվող)"], [TIMESHEET_CODES.extra, "Աշխատել է կիրակի / տոն օրը (+1 օրավարձ)"],
  ["*", "Չստուգված օր՝ հաշվված ավտոմատ կանոնով"], ["—", "Աշխատանքից դուրս (մինչև սկիզբը / հեռանալուց հետո)"],
];
// Light fills by state, the calendar's colours (argb)
const FILL = { paid: "FFDFF3E4", unpaid: "FFF8D7DA", dayoff_paid: "FFDCE8FB", dayoff_unpaid: "FFFDEBD0", sick: "FFEADCF7", vacation: "FFDEDDF8", half: "FFD5F1EE", extra: "FFB7E4C2", off: "FFEEEEEE" };

export function cellCode(d) {
  if (d.state === "outside") return "—";
  if (d.state === "off") return "";
  if (d.mark) return TIMESHEET_CODES[d.mark] ?? "";
  if (d.state === "future") return "";
  return d.checked === false ? `${d.state === "paid" ? TIMESHEET_CODES.completed : TIMESHEET_CODES.unpaid}*` : "";
}

export async function timesheetWorkbook(grid) {
  const [y, mo] = grid.month.split("-").map(Number);
  const wb = new ExcelJS.Workbook();
  wb.creator = grid.company_name || "KAD Motors";
  wb.created = new Date();
  const ws = wb.addWorksheet(`Տաբել ${grid.month}`, { pageSetup: { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 }, views: [{ state: "frozen", xSplit: 2, ySplit: 3 }] });
  const n = grid.days.length;
  const TOTALS = ["Վճարվող օր", "Չվճարվող օր", "Չստուգված", "Հաշվարկված (դր)", "Մնացորդ (դր)"];
  const width = 2 + n + TOTALS.length;
  ws.getRow(1).getCell(1).value = `${grid.company_name || "KAD Motors"} · Տաբել · ${HY_MONTHS[mo - 1]} ${y}`;
  ws.getRow(1).font = { bold: true, size: 13 };
  ws.getRow(2).values = ["Անուն", "Պաշտոն", ...grid.days.map((d) => Number(d.date.slice(8))), ...TOTALS];
  ws.getRow(3).values = ["", "", ...grid.days.map((d) => HY_WEEKDAYS[d.wd]), ...TOTALS.map(() => "")];
  for (const r of [2, 3]) {
    ws.getRow(r).font = { bold: true };
    ws.getRow(r).alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  }
  ws.getColumn(1).width = 26;
  ws.getColumn(2).width = 16;
  for (let i = 0; i < n; i++) ws.getColumn(3 + i).width = 4.2;
  TOTALS.forEach((_, i) => (ws.getColumn(3 + n + i).width = i < 3 ? 9 : 13));
  grid.days.forEach((d, i) => {
    if (d.off) for (const r of [2, 3]) ws.getRow(r).getCell(3 + i).fill = { type: "pattern", pattern: "solid", fgColor: { argb: FILL.off } };
  });
  for (const row of grid.rows) {
    const xr = ws.addRow([row.name, row.position, ...row.days.map(cellCode), row.paid_days + row.extra_days, row.unpaid_days, row.unchecked_days, row.total, row.balance]);
    row.days.forEach((d, i) => {
      const fill = d.state === "off" ? FILL.off : d.checked === false ? null : FILL[d.state];
      const cell = xr.getCell(3 + i);
      cell.alignment = { horizontal: "center" };
      if (fill) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
    });
    // day counts stay General (22 and 21.5; "0.#" showed "22."), money with thousands separators
    for (let i = 3; i < TOTALS.length; i++) xr.getCell(3 + n + i).numFmt = "#,##0";
  }
  const t = grid.totals;
  const foot = ws.addRow(["Ընդամենը", "", ...grid.days.map(() => ""), t.paid_days + t.extra_days, t.unpaid_days, t.unchecked_days, t.total, t.balance]);
  foot.font = { bold: true };
  for (let i = 3; i < TOTALS.length; i++) foot.getCell(3 + n + i).numFmt = "#,##0";
  ws.addRow([]);
  ws.addRow(["Պայմանական նշաններ"]).font = { bold: true };
  for (const [code, label] of LEGEND) ws.addRow([code, label]);
  ws.addRow([`Կիրակի և տոն օրերը՝ մոխրագույն։ Վճարվող օրերի մեջ է նաև կիրակի / տոն օրը աշխատածը (+1)։`]);
  for (let r = 2; r <= 3 + grid.rows.length + 1; r++) {
    for (let c = 1; c <= width; c++) ws.getRow(r).getCell(c).border = { top: { style: "thin", color: { argb: "FFCCCCCC" } }, bottom: { style: "thin", color: { argb: "FFCCCCCC" } }, left: { style: "thin", color: { argb: "FFCCCCCC" } }, right: { style: "thin", color: { argb: "FFCCCCCC" } } };
  }
  return wb;
}
