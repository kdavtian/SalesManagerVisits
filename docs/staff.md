# Staff module (owner, 2026-10-23)

People, who reports to whom, payroll. It replaces the Excel sheets Tabel, Sales Team 2026 and Plan 2026: nothing is copied from them, everything (people, fixed salaries, rules) is set in the module.

## Data (migration 141)
- `staff_members`: name, position, `kind` (executive / director / rep / office / warehouse / driver), `reports_to` (the tree; loops are refused), optional `user_id` (the person's app login, one login = one person), fixed monthly salary, `visit_based`, own visit threshold, paid day-offs per month, commission (`commission_basis` none / collected / sales, `commission_pct`, channels counted / never counted), start / end date, active.
- `staff_days`: an explicit mark for one day: `completed` (counts as a full day), `dayoff`, `unpaid`.
- `staff_pay_items`: premiums, bonuses and deductions of a month.
- `app_settings.staff_settings`: company rule `min_visit_pct` (default 75, changed by the CEO / admin in Staff -> Rules).

## Pay (server/src/money/payroll.js)
`pay = daily rate x paid days + commission + premiums + bonuses - deductions`, `balance = pay - paid`.
- **Daily rate** = fixed salary / working days of the month (Mon-Sat minus `company_holidays`). October 2026: 27 days, 200,000 AMD -> 7,407 per day.
- **A day is paid** when the boss marked it `completed`; or it is a `dayoff` inside the person's paid allowance; or nothing marks it and
  - the person is visit-based and the rep did at least the threshold % of the visits in that day's **approved plan** (check-ins of the planned customers), or
  - the person is not visit-based (every working day).
  A visit-based day with **no planned customers is paid automatically** (owner, 2026-10-23: nothing to measure against). Planned customers of a day (`server/src/field/plannedCustomers.js`, plan 1.3, owner 2026-11-29): an approved one-off day plan; else, while a one-off change waits for approval or was refused, the plan in force before it; else the **weekly route rule** of that weekday (only customers the rep may check in at -- their own and the offices -- minus customers visited in the last few days), frozen in `weekly_plan_days` from 23:30 that evening so a later rule change does not rewrite it. The weekly rule counts from `app_settings.weekly_plan_pay_from` (2026-12-01); earlier days keep the old count (approved one-off plans only). The rep's Home card, the afternoon reminder, Vaghinak and the dashboard's planned-vs-visited use the same list. A day marked `unpaid` or a day off over the allowance is not paid. Today stays open until the % of an existing plan is reached.
- **Commission**: the person's % of the money collected (Cashflow "Oil order" rows of their channel) or of sales (order lines, internal stock customer 10000 excluded), minus the channels that never count (the sales director excludes KF and CAS).
- **Paid** = Cashflow "Salary" rows whose Info is `<position> <YYYY> <MON>` (`SM YVN 2026 OCT`). Other spellings of the position (`Sales Manager YVN`) go in the person's "other spellings".

## Access (server/src/team/routes/staff.js, roles.js)
- admin / CEO / accountant: see everyone, manage people and pay items. Only admin / CEO change the company rules.
- Anyone else: themselves and everybody below them in the tree (the sales director -> the reps).
- Marking days: admin / CEO for anybody; a boss for the people below them (not for themselves); the accountant does not mark days.

## Screens (`#/staff`, `#/staff/<id>`)
Payroll (month list with earned / paid / balance), People (add / edit), Structure (the tree), Rules; a person's month with the day calendar (tap a day to mark it), the breakdown and premiums / bonuses / deductions. Tile `qa_staff`; the warehouse manager and driver Homes have a Staff tile for their own pay.

## Not yet
- Salary payments are read from Cashflow, not created here (Cashflow phase 2: add entries in the app).
- Importing the people from the old Excel sheets is deliberately not done.
