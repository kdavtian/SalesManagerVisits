# Staff module (owner, 2026-10-23)

People, who reports to whom, payroll. It replaces the Excel sheets Tabel, Sales Team 2026 and Plan 2026: nothing is copied from them, everything (people, fixed salaries, rules) is set in the module.

## Data (migration 141)
- `staff_members`: name, position, `kind` (executive / director / rep / office / warehouse / driver), `reports_to` (the tree; loops are refused), optional `user_id` (the person's app login, one login = one person), fixed monthly salary, `visit_based`, own visit threshold, paid day-offs per month, commission (`commission_basis` none / collected / sales, `commission_pct`, channels counted / never counted), start / end date, active.
- `staff_days`: an explicit mark for one day, with an optional note, who marked it and when (all shown in the day sheet). The kinds (`client/public/js/shared/staffDays.js`, migration 237, owner 2026-12-02): `completed` (worked: a full day), `extra` (worked on a Sunday / holiday: one extra paid day), `half_day` (half the daily rate), `vacation` (paid), `dayoff` (paid within the allowance), `birthday_off` (paid, not from the allowance), `sick` (not paid, not from the allowance), `unpaid` (absent). A Sunday / holiday takes only `extra` (a `completed` sent for one is stored as `extra`); a working day never takes `extra`. Only `extra` pays extra: a `completed` there from before 2026-12-02, or a holiday added later on a day already marked `completed`, stays a plain day off. The note: a typed text sets it, a missing or empty one keeps it (older phones send `""`), `clear_note: true` clears it. Every set / change / clear is written to `staff_audit` (`day_marked`, before / after kind and note) in the same transaction and shows in admin / CEO History. The note and who marked are returned only to those who may mark the person.
- `staff_salary_history` (migration 237, owner 2026-12-02): the fixed salary and commission % by month. A change applies from the month it is made (Yerevan), or from the month before when chosen on the pay form (`effective_from`, only this or last month; anything else is a 400); earlier months keep theirs. A person with no history rows (added by SQL) gets their old terms written from their start month (or 2000-01) before the first change. Payroll reads the terms in force for the month (`money/salaryHistory.js`); before the first row, the first row. Backfilled with everybody's terms from their start, so no month changed. `staff_members` keeps the current values; the change is logged in `staff_audit` with `effective_from`. Commission basis, channels, day-off allowance and the visit rule are still read as they are now.
- `staff_pay_items`: premiums, bonuses and deductions of a month.
- `app_settings.staff_settings`: company rule `min_visit_pct` (default 75, changed by the CEO / admin in Staff -> Rules).

## Pay (server/src/money/payroll.js)
`pay = daily rate x paid days + commission + premiums + bonuses - deductions`, `balance = pay - paid`.
- **Daily rate** = fixed salary / working days of the month (Mon-Sat minus `company_holidays`). October 2026: 27 days, 200,000 AMD -> 7,407 per day.
- **A day is paid** when it is marked `completed` or `vacation` (`half_day` = half); or it is a `dayoff` inside the person's paid allowance or the `birthday_off` gift; `extra` on a Sunday / holiday adds one daily rate on top; `sick` and `unpaid` pay nothing; or nothing marks it and
  - the person is visit-based and the rep did at least the threshold % of the visits in that day's **approved plan** (check-ins of the planned customers), or
  - the person is not visit-based (every working day).
  A visit-based day with **no planned customers is paid automatically** (owner, 2026-10-23: nothing to measure against). Planned customers of a day (`server/src/field/plannedCustomers.js`, plan 1.3, owner 2026-11-29): an approved one-off day plan; else, while a one-off change waits for approval or was refused, the plan in force before it; else the **weekly route rule** of that weekday (only customers the rep may check in at -- their own and the offices -- minus customers visited in the last few days), frozen in `weekly_plan_days` from 23:30 that evening so a later rule change does not rewrite it. The weekly rule counts from `app_settings.weekly_plan_pay_from` (2026-12-01); earlier days keep the old count (approved one-off plans only). The rep's Home card, the afternoon reminder, Vaghinak and the dashboard's planned-vs-visited use the same list. A day marked `unpaid` or a day off over the allowance is not paid. Today stays open until the % of an existing plan is reached.
- **Commission**: the person's % of the money collected (Cashflow "Oil order" rows of their channel) or of sales (order lines, internal stock customer 10000 excluded), minus the channels that never count (the sales director excludes KF and CAS).
- **Paid** = Cashflow "Salary" rows whose Info is `<position> <YYYY> <MON>` (`SM YVN 2026 OCT`). Other spellings of the position (`Sales Manager YVN`) go in the person's "other spellings".

## Access (server/src/team/routes/staff.js, roles.js)
- admin / CEO / accountant: see everyone, manage people and pay items. Only admin / CEO change the company rules.
- Anyone else: themselves and everybody below them in the tree (the sales director -> the reps).
- Marking days (`canMarkStaffDays`, owner 2026-12-02): admin / CEO / accountant for anybody; a boss for the people below them; one's own days only admin / CEO / accountant (owner 2026-12-02; every mark is in the person's History). Anyone else opening a day sees one line saying who marks it.
- A person who left (inactive, end date set) stays on the Payroll list of every month they worked part of.

## Screens (`#/staff`, `#/staff/<id>`)
Payroll (month list with earned / paid / balance and, per person and in total, the days nobody checked yet: "N չստուգված օր"; an unmarked past day is still paid by the automatic rule, the calendar shows it grey and dashed), People (add / edit), Structure (the tree), Rules; a person's month with the day calendar (tap a day to mark it), the breakdown and premiums / bonuses / deductions. Tile `qa_staff`; the warehouse manager and driver Homes have a Staff tile for their own pay.

## Not yet
- Salary payments are read from Cashflow, not created here (Cashflow phase 2: add entries in the app).
- Importing the people from the old Excel sheets is deliberately not done.
