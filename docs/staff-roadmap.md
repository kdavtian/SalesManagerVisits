# Staff module roadmap

Owner, 2026-12-07: all 20 points approved. Goal: a very simple, trustworthy, transparent and adjustable pay system that a person
understands without explanation. One point or small group per PR; tick the box and add a Done-log line when it merges.

## What was wrong (research of 2026-12-06)

- The percentage counted the whole month whatever the start / end date.
- A person's sales channel lived in four places nothing compared: the admin team-member sheet (`users.position`), the Staff
  "sales channel" field (`staff_members.channel`, read by nothing), the Staff "channels counted" free text
  (`commission_channels`, the one that pays) and the channel's owner (`sales_channels.manager_user_id`).
- Channels counted were free text: empty = whole company, a typo = 0, two people on one channel = both paid in full.
- The customer's owner did not affect pay; pay followed the Sales Rep text of each Excel row.
- Only salary and % had history, by whole month. No month was ever closed.
- No defaults per role, no custom periods, no automatic premiums; sales plans were not linked to pay.
- Admin "team member" and Staff "person" were two separate lists.
- A rep saw the pay but not the channels and clients it is built from.

## Owner's decisions

- A premium step's amounts and thresholds are adjustable (the 15m step is 150,000 by default).
- Sales steps: only the highest step reached is paid.
- A premium rule can count revenue or cash collected: chosen per rule.
- A client moved to another rep: the money collected from that date on belongs to the new rep (by the date of the money).
- A person who starts mid-month keeps the full premium thresholds.
- A closed month can be changed by the admin, after a warning.

## Steps

### A. Fixes
- [x] 1. The % counts only between the start date and the end date; nobody is on the Payroll list of a month they did not work.
- [x] 2. An empty channel list no longer means "whole company": "All channels" is an explicit choice.
- [x] 3. A person who left stays on the months they worked (from now on the day they are switched off is stored as the end date;
      people switched off earlier without a date need it typed once). A
      visit-based person without a login: from December 2026 a day nobody marked is not paid (owner, 2026-12-07).

### B. One source of truth
- [x] 4. One "Channels & clients" list per person: channel, from date, to date; picked from the channel list, never typed.
- [x] 5. The admin "Sales channel", the Staff "Sales channel", "Channels counted" and the channel "owner" all read from that list;
      the old fields leave the forms.
- [x] 6. Individual clients can be given to another rep from a date; a client rule beats the channel rule.
- [x] 7. One channel or client belongs to one rep at a time: giving it to someone else closes the previous one on that date, with
      a warning before saving.
- [x] 8. One person, two linked sides: Admin = login and access, Staff = pay. A new sales rep login creates the staff record;
      deactivating sets the end date; the name is entered once.

### C. Pay rules
- [x] 9. One "Pay rule" card: salary, % of collected or of revenue, visit rule, paid days off.
- [ ] 10. Defaults per role in Settings; a new person gets the role's rule; a person can have a "Custom" one, with "Back to role
      default".
- [x] 11. Every rule change has a "from date" (a day, not a month); past days never change.
- [ ] 12. Custom periods ("10/12-20/12: 3 % of revenue instead of the usual rule"), per person or per role.
- [ ] 13. Premium rules, calculated automatically: sales steps (highest reached) and plan steps (plan passed, plan +15 %);
      default by role, adjustable per person; each rule counts revenue or collected.
- [ ] 14. The plan for premiums comes from the Team performance plans, by the person's channels.

### D. Transparency and simplicity
- [ ] 15. The person's pay page says the rule in words and lists their channels and clients with dates.
- [ ] 16. Tapping the % line shows the exact payments or sales it is made of, by client.
- [ ] 17. Close a month: locked once paid and checked; the admin can still change it after a warning.
- [ ] 18. Preview before saving a rule: "with this rule this month would be X instead of Y".
- [ ] 19. Person page in four blocks: Pay rule, Premiums, Channels & clients, History; "kind" and the salary-matching keys
      under "Advanced".
- [ ] 20. History shows every change (who, when, old -> new), including name, channels and dates.

## Target structure (for B and C)

- `staff_assignments` (person, channel code OR erp customer id, from, to): the only place that says whose a channel or client
  is on a day. Pay, dashboards and the new-customer autofill read it.
- `staff_pay_rules` (role OR person, from date, optional to date for a custom period, salary, basis, %, visit rule, days off):
  the rule of a day = the person's custom period, else the person's rule, else the role's rule in force on that day.
- `staff_premium_rules` (role OR person, kind sales_step / plan_step, measure revenue / collected, threshold, amount).
- The month's pay is the sum over its days of the rule in force, so a rule change or a custom period never rewrites other days.
- `staff_month_close` (month, closed by, numbers frozen as JSON).

## Done log

- 2026-12-07, step A (points 1-3), APP 1.632.0, migration 239: `commissionWindow` in `server/src/money/payroll.js`;
  `commission_all_channels`; `onPayrollOf`. Point 3 softened: a visit-based person without a login is still paid for unmarked
  days (cutting the pay silently, or having "confirm not-checked days" store them as absences, was the bigger risk); the
  Payroll row and the person page now say so in red.
- 2026-12-07, step B part 1 (points 4 and 7, directions; clients come with point 6), APP 1.633.0, migration 240:
  `staff_assignments` + `server/src/team/staffAssignments.js`; pay reads the rows by the day of each payment / sale; the typed
  `commission_channels` list is no longer read (kept in the table as it was). "Move" or "count for both" is asked when
  somebody else has the direction on those days.
- 2026-12-07, step B part 2 (point 6), APP 1.634.0: a client row in `staff_assignments` beats the direction rows: the client's
  payments and sales count for the person named on it (by the day of the money), and for nobody through the direction.
  The client row takes the money from the direction only while its person can earn it that day (works here, has a %, is not an
  "all channels" person); giving a client out of somebody's direction asks first, by name, and is written in their History.
- 2026-12-07, point 8, APP 1.635.0: `server/src/team/staffLink.js`. A new sales rep login (or a login made a sales rep) gets its
  Staff record (salary 0, no %, start today), or is linked to the one working person of the same name already in Staff. A login
  that LEFT sets the person's last working day; switched back on in the same month the person works again (later: decided in
  Staff, no past month is rewritten). A pause is leave: Staff is not touched. A linked person carries the login's name
  (read-only in Staff); only a real rename is carried over, and name changes are in the History now. Names that already
  differed are left as they are (the salary rows are matched by them). Known limit until point 11: pay set two or more months
  after the login was made cannot be back-dated further than the month before.
- 2026-12-07, point 3 made strict (owner: "no pay"), APP 1.636.0: a visit-based person without a login is not paid for a past day
  nobody marked, from 2026-12-01 (`NO_LOGIN_UNPAID_FROM`; months before keep the soft rule they were paid by). "Confirm not-checked
  days" leaves those days (reason `no_login`): stored as absences they would stay after the login is linked. The red note says so.
- 2026-12-07, point 5 (owner: "the Staff list wins, after a one-time check"), APP 1.637.0: `server/src/team/channelOwners.js`.
  A card on Staff > People opens the check: every channel whose Admin owner differs from the person the Staff list names today,
  and every rep whose admin "Sales channel" is not one of their Staff channels. "X is right" gives the channel to X in Staff from
  a chosen day; "Finish" (two taps) makes Staff lead: the channel owner and the rep's "Sales channel" are written from the Staff
  list on every Staff save, on login status changes and hourly (job `channel-owners-sync`); the Admin, Sales channels and Team
  performance pickers turn read-only and the server refuses a different owner (409 `staff_leads`). Highest role wins when two
  people hold a channel. The dead "Sales channel" text field left the Staff person form.
- 2026-12-09, step C points 9 + 11 (owner's answers 2026-12-09: each day its own rule; a day off uses that day's allowance; any
  from date, with a red warning before last month; the % rounded once on the month total), APP 1.643.0, migration 242:
  `staff_pay_rules` + `server/src/money/payRules.js`. The rule of a day = the latest rule started on or before it (before the first:
  the first). Pay sums the days at their own rule; the % is counted per span at its basis and %. A change starts on a day and is
  compared with today's rule (what the form shows), so a save never rewrites another rule. `staff_members` keeps today's rule (hourly
  job `staff-pay-rule-today` switches on a rule that started); `staff_salary_history` is still written for salary / % (rollback).
  Backfill from the month history + the current settings: every past month's pay byte-identical (proof: 8 people x 5 months x 2 days
  on seeded data, old vs new code; test `staffPayRules.test.js`). One Pay rule card in the person sheet; the person page lists the
  month's rules and the rule history. Known limit: a value equal to today's cannot be set from another day in one save (point 18).
