// Periodic "you still have unvisited planned stops today" push reminder.
// Run every 2 hours by the background job scheduler (jobs/index.js), only when
// push is set up. Runs a few times a day rather than continuously, and remembers who it
// already nudged today so a rep gets at most one reminder per day.

import { noVisitSql } from "../shared/salesChannelRules.js";
import { pool } from "../db/pool.js";
import { enabled as pushEnabled } from "../shared/push.js";
import { notifyUser } from "../shared/notifications.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { plannedForUsers } from "./plannedCustomers.js";
import { ABSENCE_MARKS } from "../shared/staffDays.js";

const lastNotifiedDate = new Map(); // user_id -> "YYYY-MM-DD" already notified

function todayKey() {
  return yerevanToday();
}

export async function checkOverdueReminders() {
  if (!pushEnabled) return;

  const today = todayKey();
  // Sundays and company holidays are not working days: nobody is reminded (the same days pay leaves out, money/payroll.js).
  if (new Date(`${today}T00:00:00Z`).getUTCDay() === 0) return;
  const { rows: holiday } = await pool.query("SELECT 1 FROM company_holidays WHERE holiday_date = $1", [today]);
  if (holiday.length) return;

  // Everyone with a day plan or a weekly route rule for today, minus a person marked away that day (day off, birthday, sick, vacation).
  const { rows: people } = await pool.query(
    `SELECT u.id FROM users u
     WHERE u.status = 'active'
       AND (EXISTS (SELECT 1 FROM visit_plans p WHERE p.user_id = u.id AND p.plan_date = $1)
            OR EXISTS (SELECT 1 FROM visit_plan_rules r WHERE r.user_id = u.id AND r.day_of_week = $2 AND r.active))
       AND NOT EXISTS (SELECT 1 FROM staff_members s JOIN staff_days d ON d.staff_id = s.id
                       WHERE s.user_id = u.id AND d.day = $1 AND d.status = ANY($3))`,
    [today, new Date(`${today}T00:00:00Z`).getUTCDay(), ABSENCE_MARKS]
  );
  const waiting = people.map((p) => p.id).filter((id) => lastNotifiedDate.get(id) !== today);
  // plannedCustomers.js: the approved day plan, else the plan in force before a waiting change, else the weekly rule (plan 1.3)
  const planned = await plannedForUsers(waiting, today, { today });
  const plans = waiting.map((id) => ({ user_id: id, customer_ids: planned.get(id)?.ids ?? [] }));

  for (const plan of plans) {
    if (lastNotifiedDate.get(plan.user_id) === today) continue;
    if (!plan.customer_ids?.length) continue;

    // Competitors are market-intelligence records, not required field visits; customers of a direction served without field visits
    // (sales_channels.visit_mode = 'no_visit': KF, CAS, CVO, PCO and -- owner 2026-11-12 -- OEM too) get no reminders. Filtered server-side
    // too, so legacy plans cannot create false reminders.
    const { rows: eligibleRows } = await pool.query(
      `SELECT id FROM customers
       WHERE id = ANY($1)
         AND COALESCE(customer_tier, 'potential') <> 'competitor'
         AND NOT ${noVisitSql("sales_channel")}
         AND closed_at IS NULL`,
      [plan.customer_ids]
    );
    const eligibleIds = eligibleRows.map((row) => row.id);
    if (!eligibleIds.length) continue;

    const { rows: visitedRows } = await pool.query(
      `SELECT DISTINCT customer_id FROM checkins
       WHERE user_id = $1 AND customer_id = ANY($2) AND (timestamp AT TIME ZONE 'Asia/Yerevan')::date = $3`,
      [plan.user_id, eligibleIds, today]
    );
    const visited = new Set(visitedRows.map((r) => r.customer_id));
    const remaining = eligibleIds.filter((id) => !visited.has(id));
    if (!remaining.length) continue;

    lastNotifiedDate.set(plan.user_id, today);
    await notifyUser(plan.user_id, "visit_reminder", {
      title: "Պլանավորված այցելություններ են սպասում",
      body: `Ձեզ դեռ մնացել է ${remaining.length} պլանավորված կանգառ այսօրվա համար։`,
      url: "/#/map",
    });
  }
}
