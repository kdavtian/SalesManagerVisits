// The kinds of day mark in Staff (owner, 2026-10-23; sick / vacation / half day and work on a day off added 2026-12-02). ONE list for the
// server (validation, pay, reminders, plan days) and the phone app (buttons, legend, colours). How each kind is paid lives in
// server/src/money/payroll.js (computeMonthPay); who may mark lives in shared/roles.js (canMarkStaffDays).
//   completed    = worked (a working day): a full paid day whatever the visits were
//   extra        = worked on a Sunday / company holiday: one extra paid day on top (only this stored kind pays extra: an older "completed"
//                  on such a day, or a holiday added later on a day already marked "completed", stays a plain day off, as before 2026-12-02)
//   half_day     = half of the daily rate
//   vacation     = paid, does not use the paid-day-off allowance
//   dayoff       = a day off: paid while the person's monthly allowance lasts, then not paid
//   birthday_off = the birthday gift: paid, does not use the allowance
//   sick         = not paid, does not use the allowance
//   unpaid       = absent, not paid
export const DAY_MARKS = ["completed", "half_day", "vacation", "dayoff", "birthday_off", "sick", "unpaid", "extra"];

// The person is not at work that day: no plan reminder, and the day is left out of the plan-days count (field/overdueReminders.js,
// field/routes/visitPlans.js).
export const ABSENCE_MARKS = ["dayoff", "birthday_off", "sick", "vacation"];

// What may be marked on a Sunday or a company holiday: only "worked on a day off" (it pays one extra day); on a working day everything else.
export const MARKS_ON_NON_WORKING_DAYS = ["extra"];
export const MARKS_ON_WORKING_DAYS = DAY_MARKS.filter((k) => !MARKS_ON_NON_WORKING_DAYS.includes(k));

// The short Armenian codes of the team timesheet file (owner, 2026-12-02: "like the old Excel Tabel"). A past working day nobody marked
// gets the code of what the automatic rule did, with a star: "Ա*" paid, "Բց*" not paid (a visit-based day below the plan).
export const TIMESHEET_CODES = { completed: "Ա", extra: "+1", half_day: "½", vacation: "Ար", dayoff: "Հն", birthday_off: "Ծն", sick: "Հվ", unpaid: "Բց" };
