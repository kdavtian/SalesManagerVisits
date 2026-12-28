// "Հավաքագրիր պարտքը" (collect the debt): after every ERP sync, a sales rep gets
// an automatic task for their next visit to each of THEIR customers that is
// overdue with debt (Excel debt > 0 and its oldest unpaid invoice older than the
// customer's credit term, `customers.credit_term_days`, default 45; see debtAge.js).
//  - channels KF and CAS are skipped (owner's rule); customers nobody has to visit (SM B2B, CVO, PCO, OEM) get a CALL
//    task (task_kind call_customer, owner 2026-10-18) instead of a visit task: it goes to the customer's rep (the assigned one; the
//    holder of its channel once app_settings.channel_owner_live is on, plan D1c2, customers/owner.js repOfCustomerSql), or to the
//    sales director (Martin) when the customer has no sales manager;
//  - one open automatic task per customer (unique index, migration 102);
//  - after a rep closes one, no new one for the same customer for 14 days;
//  - a customer whose overdue debt is all frozen credit (net debt, netDebt.js) gets no task and an open one is cancelled (closeFrozenDebtTasks);
//  - when the debt is gone the open task is closed as done; when the debt is still there but
//    not overdue (older tasks created by the previous, cruder rule) it is cancelled;
//  - each rep gets ONE notification per run, not one per customer;
//  - at most MAX_PER_REP new tasks per rep per run (largest debts first), so
//    the first run does not bury a rep under dozens of tasks;
//  - the rep records the OUTCOME when closing it (paid / partial / promised on a
//    date / no answer / refused). While a promise date is in the future no new task
//    is created; when it has passed and the debt is still there, a new task is
//    created at once and the sales director is told the promise was broken.
// A second kind, `reorder_followup`, asks the rep to call or visit a customer who
// stopped ordering in their usual rhythm (see createReorderFollowupTasks).
import { isCallChannel, debtSkippedSql, rulesOf } from "../shared/salesChannelRules.js";
import { bulletNames } from "../utils/bullets.js";
import { pool } from "../db/pool.js";
import { notifyUser } from "../shared/notifications.js";
import { queueSyncNotice } from "../erp/syncNotifier.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { DEBT_AGE_LATERAL, overdueDebtSql, debtAgeDaysSql } from "./debtAge.js";
import { LIVE_DEBT_CANDIDATE_SQL, liveDebtMap, oldestDue } from "./liveDebt.js";
import { excelStopped } from "../erp/excelStopped.js";
import { lastPayments } from "./customerPayments.js";
import { appOrderDaysSql } from "../orders/orderRhythm.js";
import { MIN_TASK_PAYMENT_AMD } from "../team/taskPaymentRule.js";
import { repOfCustomerSql } from "../customers/owner.js";

// Release 5 (owner 2026-11-03: Vaghinak's debt tasks on the LIVE debt): the Excel picks the overdue debtors, then the live debt
// (money/liveDebt.js: + app orders the Excel does not have yet - app payments it does not have yet, oldest orders paid first) has
// the last word -- a customer whose app / bank payment already paid the overdue part gets no task, and the task names the live
// amount. Rows need customer_id, erp_customer_id, debt_amd, term_days; returns the ones still overdue, live numbers in, biggest first.
async function stillOverdueLive(rows, today) {
  if (!rows.length) return rows;
  const live = await liveDebtMap(pool, rows.map((r) => ({ id: r.customer_id, erp_customer_id: r.erp_customer_id, debt_amd: r.debt_amd, credit_term_days: r.term_days })), today);
  return rows
    .flatMap((r) => {
      const l = live.get(r.customer_id);
      if (!l) return [r];
      if (!(l.aging.overdue_amd > 0)) return [];
      // the most overdue piece by its own term (plan X3: an app order's own payment term), so the title's "N days, M late" adds up
      const worst = oldestDue(l.aging, Number(r.term_days));
      return [{ ...r, debt_amd: l.debt_amd, days_open: worst ? worst.days_open : r.days_open, term_days: worst ? worst.term_days : r.term_days }];
    })
    .sort((a, b) => Number(b.debt_amd) - Number(a.debt_amd));
}

// Frozen credit (owner, 2026-11-05: "the Max Oil customers have a frozen debt Vaghinak does not consider; he should close the tasks by
// himself"). A new task already looks at the NET debt (stillOverdueLive); an OPEN one only looked at the Excel's gross debt, so it stayed
// open for ever once the overdue part was frozen. Closes (cancelled, not "paid": nobody collected anything) every open automatic debt task
// whose customer has frozen credit and no overdue debt left on the net live debt. `customerId` limits it to one customer (the moment the
// frozen amount is saved); returns the closed ids.
export const FROZEN_TASK_NOTE = "Սառեցված վարկ՝ ժամկետանց պարտք չկա";
export async function closeFrozenDebtTasks(today = yerevanToday(), customerId = null) {
  // Excel stopped (plan X1): a customer with no Excel row too (Excel debt 0, liveDebtMap)
  const { rows } = await pool.query(
    `SELECT t.id AS task_id, c.id AS customer_id, c.erp_customer_id, erp.debt_amd, COALESCE(c.credit_term_days, 45) AS credit_term_days
     FROM tasks t
     JOIN customers c ON c.id = t.customer_id
     ${(await excelStopped(pool)) ? "LEFT JOIN" : "JOIN"} erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     WHERE t.auto_kind = 'debt_collection' AND t.status = 'open' AND c.frozen_credit_amd > 0 AND ($1::int IS NULL OR c.id = $1)`,
    [customerId]
  );
  if (!rows.length) return [];
  const live = await liveDebtMap(pool, rows.map((r) => ({ id: r.customer_id, erp_customer_id: r.erp_customer_id, debt_amd: r.debt_amd, credit_term_days: r.credit_term_days })), today);
  const ids = rows.filter((r) => { const l = live.get(r.customer_id); return l && !(l.aging.overdue_amd > 0); }).map((r) => r.task_id);
  if (!ids.length) return [];
  const { rows: closed } = await pool.query(
    "UPDATE tasks SET status = 'cancelled', completion_note = $2, updated_at = now() WHERE id = ANY($1) AND status = 'open' RETURNING id",
    [ids, FROZEN_TASK_NOTE]
  );
  return closed;
}

// Excel stopped (plan X1): an open automatic debt task closes when the LIVE debt has no overdue part left. As the Excel rule did:
//   money came in since the task was made (any amount: a payment under 20,000 that cleared the overdue part counts) -> done, paid;
//   no money since the task, nothing owed: the one-off Excel review ("Already in Excel") or a return settled it -> cancelled, not "paid";
//   no money since the task, the rest still inside its term -> cancelled, not due yet.
export const SETTLED_BY_REVIEW_NOTE = "Պարտքը մաքրվել է Excel-ի ստուգմամբ (վճարում չի եղել)";
export const SETTLED_NO_MONEY_NOTE = "Պարտքը մաքրվել է առանց վճարման (վերադարձ կամ ճշգրտում)";
async function closeOnLiveDebt(today) {
  const { rows } = await pool.query(
    `SELECT t.id AS task_id, c.id AS customer_id, c.erp_customer_id, erp.debt_amd, COALESCE(c.credit_term_days, 45) AS credit_term_days,
            (EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = c.id AND p.status IN ('pending', 'approved') AND p.created_at >= t.created_at)
             OR EXISTS (SELECT 1 FROM customer_payments cp WHERE cp.customer_id = c.id AND cp.voided_at IS NULL AND cp.legacy_payment_id IS NULL
                          AND cp.created_at >= t.created_at)
             -- plan X3: the accountant's own Cashflow "money in" row for this customer (by customer_id, else its ERP id)
             OR EXISTS (SELECT 1 FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND k.kind = 'income'
                         WHERE e.origin <> 'excel' AND e.amount_amd > 0 AND e.created_at >= t.created_at
                           AND (e.customer_id = c.id OR (e.customer_id IS NULL AND NULLIF(btrim(c.erp_customer_id), '') IS NOT NULL
                                                         AND btrim(e.erp_customer_id) = btrim(c.erp_customer_id))))) AS money_since,
            EXISTS (SELECT 1 FROM excel_stop_reviews x JOIN orders o ON o.id = x.order_id
                     WHERE o.customer_id = c.id AND x.decision = 'in_excel' AND x.decided_at >= t.created_at) AS reviewed_since
       FROM tasks t JOIN customers c ON c.id = t.customer_id LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
      WHERE t.auto_kind = 'debt_collection' AND t.status = 'open'`
  );
  if (!rows.length) return [];
  const live = await liveDebtMap(pool, rows.map((r) => ({ id: r.customer_id, erp_customer_id: r.erp_customer_id, debt_amd: r.debt_amd, credit_term_days: r.credit_term_days })), today);
  const groups = { paid: [], review: [], noMoney: [], notDue: [] };
  for (const r of rows) {
    const l = live.get(r.customer_id);
    if (!l || l.aging.overdue_amd > 0) continue;
    if (r.money_since) groups.paid.push(r.task_id);
    else if (l.debt_amd > 0) groups.notDue.push(r.task_id);
    else groups[r.reviewed_since ? "review" : "noMoney"].push(r.task_id);
  }
  const close = async (ids, sql, note) => (ids.length ? (await pool.query(sql, [ids, note])).rows : []);
  const DONE = "UPDATE tasks SET status = 'done', completed_at = now(), completion_note = $2, outcome = 'paid', updated_at = now() WHERE id = ANY($1) AND status = 'open' RETURNING id";
  const CANCEL = "UPDATE tasks SET status = 'cancelled', completion_note = $2, updated_at = now() WHERE id = ANY($1) AND status = 'open' RETURNING id";
  return [
    ...(await close(groups.paid, DONE, "Ժամկետանց պարտքը մարվել է")),
    ...(await close(groups.review, CANCEL, SETTLED_BY_REVIEW_NOTE)),
    ...(await close(groups.noMoney, CANCEL, SETTLED_NO_MONEY_NOTE)),
    ...(await close(groups.notDue, CANCEL, "Վճարման ժամկետը դեռ չի լրացել")),
  ];
}

export const DEBT_TASK_TITLE = "Հավաքագրիր պարտքը";
export const REORDER_TASK_TITLE = "Հաճախորդը վաղուց չի պատվիրել՝ զանգահարիր կամ այցելիր";
// Customers nobody has to visit (owner, 2026-10-18): Vaghinak gives their rep a CALL task instead of a visit task.
// Which directions are chased by phone is the direction's own setting (sales_channels.debt_mode = 'call': SM B2B, CVO, PCO, OEM today).
export { isCallChannel };
export const DEBT_CALL_TITLE = "Զանգահարիր՝ հիշեցրու պարտքի մասին";
export const REORDER_CALL_TITLE = "Զանգահարիր՝ հարցրու՝ պատվեր պետք է՞";
const MAX_PER_REP = 15;
const COOLDOWN_DAYS = 14;

// A real extract has hundreds of customers; fewer rows than this means an empty / test sync, so "this customer is
// not in the extract any more" proves nothing (see the drop-out rule in createDebtCollectionTasks).
const MIN_ERP_ROWS_TO_TRUST_ABSENCE = 20;

// The customer paid since the task was created: the workbook's last payment date, or a payment row in its cashflow
// (bank transfers reach the app ONLY this way). Uses the task (t), customer (c) and erp aliases of the UPDATE below.
// "Paid since the task was made" needs a payment big enough: the workbook's cashflow payments since the task together reach MIN(20,000, what
// was owed before them = the Excel debt + them) -- a tiny payment closes nothing (taskPaymentRule.js, owner 2026-11-08). A customer with no
// cashflow line since the task falls back to a newer last-payment date (the workbook may carry that and no lines).
// op: ">=" counts the task's own day (the workbook has dates, not times), ">" only the days after it.
const paidSinceSql = (op, anyAmount = false) => {
  const day = "(t.created_at AT TIME ZONE 'Asia/Yerevan')::date";
  const lines = `FROM erp_cashflow_lines cf WHERE cf.erp_customer_id = c.erp_customer_id AND cf.amount_amd > 0 AND cf.cashflow_date ${op} ${day}`;
  const sum = `COALESCE((SELECT sum(cf.amount_amd) ${lines}), 0)`;
  // anyAmount: step 1 below (the OVERDUE money is gone altogether, so the task's goal is met by whatever was paid)
  if (anyAmount) return `(${sum} > 0 OR (NOT EXISTS (SELECT 1 ${lines}) AND COALESCE(erp.last_payment_date ${op} ${day}, false)))`;
  return `((${sum} > 0 AND ${sum} >= LEAST(${MIN_TASK_PAYMENT_AMD}, GREATEST(COALESCE(erp.debt_amd, 0) + ${sum}, 1)))
    OR (NOT EXISTS (SELECT 1 ${lines}) AND COALESCE(erp.last_payment_date ${op} ${day}, false)))`;
};
const PAID_SINCE_TASK_SQL = paidSinceSql(">=", true);

// Strictly AFTER the day the task was made (the workbook has dates, not times: a payment dated the task's own day may have come before it, and
// the task's title even names it as "last payment"). The app's own events close a same-day payment (taskAutoComplete.js).
const PAID_AFTER_TASK_SQL = paidSinceSql(">");

// Directions never chased (sales_channels.debt_mode = 'none': KF and CAS today); the phone ones get CALL tasks (isCallChannel).
const SKIPPED_CHANNELS_SQL = `NOT ${debtSkippedSql("c.sales_channel")}`;
// Overdue = the oldest unpaid invoice is older than the credit term (see debtAge.js).

// Who is shown as the creator of automatic tasks: a sales director, else the CEO, else an admin.
async function systemCreatorId(db) {
  const { rows } = await db.query(
    `SELECT id FROM users WHERE role IN ('sales_director', 'ceo', 'admin')
     ORDER BY CASE role WHEN 'sales_director' THEN 0 WHEN 'ceo' THEN 1 ELSE 2 END, id LIMIT 1`
  );
  return rows[0]?.id ?? null;
}

// The sales director who receives CVO / PCO debt tasks that have no sales manager: the one named
// Martin if there is one, else the first sales director.
async function martinId(db) {
  const { rows } = await db.query(
    `SELECT id FROM users WHERE role = 'sales_director'
     ORDER BY (name ILIKE '%martin%' OR name ILIKE '%մարտին%') DESC, id LIMIT 1`
  );
  return rows[0]?.id ?? null;
}

// The task title in plain words (owner, 2026-10-24/25): the rep sees BOTH facts -- how old the oldest unpaid invoice is, and how many days the
// customer is past the credit term -- so they can talk to the customer properly:
// "Հավաքագրիր 2,420,000 դր պարտքը (94 օրվա հաշիվ, ժամկետից 49 օր ուշացում), վերջին վճարումը արվել է 23.10.2026-ին"
const amdPlain = (n) => `${Math.round(Number(n)).toLocaleString("en-US")} դր`;
const dmy = (d) => {
  const [y, m, day] = String(d).slice(0, 10).split("-");
  return `${day}.${m}.${y}`;
};
export function debtTaskTitle({ call, debt, daysOpen, termDays = 45, lastPayment, promiseBroken }) {
  let age = "";
  if (daysOpen != null) {
    const late = daysOpen - termDays;
    age = late > 0 ? ` (${daysOpen} օրվա հաշիվ, ժամկետից ${late} օր ուշացում)` : ` (${daysOpen} օրվա հաշիվ)`;
  }
  const paid = lastPayment ? `, վերջին վճարումը արվել է ${dmy(lastPayment)}-ին` : "";
  const head = call ? `Զանգահարիր՝ հիշեցրու ${amdPlain(debt)} պարտքի մասին` : `Հավաքագրիր ${amdPlain(debt)} պարտքը`;
  return `${head}${age}${paid}${promiseBroken ? " · խոստումը չի կատարվել" : ""}`;
}

// A task created for a rep, for the single notification a run sends per rep.
function addTo(map, repId, entry) {
  const list = map.get(repId) ?? [];
  list.push(entry);
  map.set(repId, list);
}

async function insertAutoTask(kind, args, retried = false) {
  const { title, creatorId, repId, customerId, today, itemText, taskKind = null } = args;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, due_is_next_visit, auto_kind, task_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING id`,
      [title, creatorId, repId, customerId, today, taskKind !== "call_customer", kind, taskKind]
    );
    if (rows[0] && itemText) await client.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, 0)", [rows[0].id, itemText]);
    await client.query("COMMIT");
    return rows[0]?.id ?? null;
  } catch (err) {
    await client.query("ROLLBACK");
    // A foreign-key error: the person picked as "creator" (or the rep / customer) was deleted while the run was going
    // (seen in CI: another test file deleted the sales director this run had just picked). Pick the creator again once;
    // if it still fails the task is simply skipped until the next run.
    if (err.code !== "23503" || retried) {
      console.error("Automatic task failed:", err.message);
      return null;
    }
  } finally {
    client.release();
  }
  const fresh = await systemCreatorId(pool);
  return fresh && fresh !== creatorId ? insertAutoTask(kind, { ...args, creatorId: fresh }, true) : null;
}

// One notification per rep for everything a run created.
async function notifyReps(perRep) {
  for (const [repId, list] of perRep) {
    if (!list.length) continue;
    const title = list.length === 1 ? `Նոր առաջադրանք՝ ${list[0].label}` : `${list.length} նոր առաջադրանք`;
    await notifyUser(repId, "task_assigned", {
      title,
      body: bulletNames(list.map((x) => x.customer), 3),
      url: list.length === 1 ? `/#/tasks?open=${list[0].taskId}` : "/#/tasks",
    }).catch((err) => console.error("Automatic task notification failed:", err.message));
  }
}

async function notifyBrokenPromises(director, broken) {
  if (!broken.length || !director) return;
  await notifyUser(director, "task_assigned", {
    title: `Վճարման խոստումը չի կատարվել՝ ${broken.length}`,
    body: bulletNames(broken, 3),
    url: "/#/tasks",
  }).catch((err) => console.error("Broken-promise notification failed:", err.message));
}

export async function createDebtCollectionTasks(now = new Date(), { notify = true } = {}) {
  const today = yerevanToday(now);
  // 1) Close open automatic tasks whose debt is gone or no longer overdue. DONE (paid) when the debt is gone, or when
  //    the customer paid since the task was created (a bank transfer clearing the overdue invoices while newer
  //    in-term ones remain); CANCELLED only when the debt is still there and nobody paid anything (older tasks
  //    created by the previous, cruder rule).
  // Excel stopped (plan X1): the Excel debt no longer moves, so the live debt decides instead (closeOnLiveDebt below)
  const stoppedExcel = await excelStopped(pool);
  const { rows: closed } = stoppedExcel ? { rows: await closeOnLiveDebt(today) } : await pool.query(
    `UPDATE tasks t SET
       status = CASE WHEN COALESCE(erp.debt_amd, 0) > 0 AND NOT ${PAID_SINCE_TASK_SQL} THEN 'cancelled' ELSE 'done' END,
       completed_at = CASE WHEN COALESCE(erp.debt_amd, 0) > 0 AND NOT ${PAID_SINCE_TASK_SQL} THEN NULL ELSE now() END,
       completion_note = CASE WHEN COALESCE(erp.debt_amd, 0) = 0 THEN 'Պարտքը մարվել է (Excel)'
                              WHEN ${PAID_SINCE_TASK_SQL} THEN 'Ժամկետանց պարտքը մարվել է (Excel)'
                              ELSE 'Վճարման ժամկետը դեռ չի լրացել (Excel)' END,
       outcome = CASE WHEN COALESCE(erp.debt_amd, 0) > 0 AND NOT ${PAID_SINCE_TASK_SQL} THEN NULL ELSE 'paid' END,
       updated_at = now()
     FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id ${DEBT_AGE_LATERAL}
     WHERE t.customer_id = c.id AND t.auto_kind = 'debt_collection' AND t.status = 'open'
       AND NOT ${overdueDebtSql("$1::date")} AND erp.erp_customer_id IS NOT NULL
     RETURNING t.id`,
    [today]
  );

  // 1b) The customer PAID after the task was made (a payment line in the workbook's cashflow, or a newer last-payment date) but still
  //     owes overdue money: step 1 leaves the task open, because the debt is still overdue. The app closes the same task for a payment of at least MIN(20,000, the debt before it)
  //     it records itself (a payment of at least MIN(20,000, the debt before it), taskAutoComplete.js), so the workbook's payments close it the same way: partial while
  //     something is left on the Excel debt, paid when nothing is. Both the automatic task and the one a person gave (type "Collect
  //     debt"). Owner, 2026-11-08: customer 10136, task of 10/10/2026, payments after it, the task stayed open.
  // Not touched: a task with a promise still running (outcome 'promised', date ahead) keeps its promise so a broken one is still caught
  // (the promise logic below reopens it); a customer with no Excel row (no proof the debt is gone).
  // Excel stopped (plan X3): no workbook payment comes any more; closeOnLiveDebt (step 1) and taskAutoComplete.js decide on the app's money
  const { rows: paidAfter } = stoppedExcel ? { rows: [] } : await pool.query(
    `UPDATE tasks t SET status = 'done', completed_at = now(), completion_note = 'Ավտոմատ՝ վճարում է ստացվել (Excel)',
       outcome = CASE WHEN COALESCE(erp.debt_amd, 0) > 1 THEN 'partial' ELSE 'paid' END, updated_at = now()
     FROM customers c JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     WHERE t.customer_id = c.id AND (t.auto_kind = 'debt_collection' OR t.task_kind = 'collect_debt') AND t.status = 'open'
       AND NOT (COALESCE(t.outcome, '') = 'promised' AND COALESCE(t.promise_date, DATE '1900-01-01') >= $1::date) -- (no NULL logic: a task without an outcome is not excluded)
       AND ${PAID_AFTER_TASK_SQL}
     RETURNING t.id, t.assignee_id, t.creator_id, t.auto_kind, t.title, c.name AS customer_name`,
    [today]
  );
  for (const r of paidAfter) {
    await pool.query("UPDATE task_items SET done = true, done_at = COALESCE(done_at, now()) WHERE task_id = $1", [r.id]);
    // told one by one only when this is not a sync run: a sync tells every person ONCE (syncNotifier), whatever it closed
    if (!notify) continue;
    if (r.assignee_id) {
      await notifyUser(r.assignee_id, "task_completed", {
        title: "Առաջադրանքը ավտոմատ կատարվեց",
        body: `${r.customer_name} · վճարում է ստացվել (Excel)`,
        url: `/#/tasks?open=${r.id}`,
      }).catch((err) => console.error("Auto-complete notification failed:", err.message));
    }
    if (!r.auto_kind && r.creator_id && r.creator_id !== r.assignee_id) {
      await notifyUser(r.creator_id, "task_completed", {
        title: `Առաջադրանքը կատարված է՝ ${r.title}`,
        body: `${r.customer_name} · վճարում է ստացվել (Excel)`,
        url: `/#/tasks?open=${r.id}`,
      }).catch((err) => console.error("Auto-complete creator notification failed:", err.message));
    }
  }
  closed.push(...paidAfter);

  // The workbook extract REPLACES the whole customer table on every sync: a customer whose debt is fully paid and who
  // has no recent orders simply drops out of it. Such a customer has no row to compare with, so the rule above never
  // saw them and their task stayed open for ever (customer 10167, 2026-10-15). Absent from a real extract = paid up.
  // (not while Excel is stopped: no extract comes any more, and a customer with no row owes on the live debt -- plan X1)
  const { rows: droppedOut } = stoppedExcel ? { rows: [] } : await pool.query(
    `UPDATE tasks t SET status = 'done', completed_at = now(), completion_note = 'Պարտքը մարվել է (Excel-ի ցանկում հաճախորդն այլևս չկա)', outcome = 'paid', updated_at = now()
     FROM customers c
     WHERE t.customer_id = c.id AND t.auto_kind = 'debt_collection' AND t.status = 'open'
       AND c.erp_customer_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM erp_customer_data e WHERE e.erp_customer_id = c.erp_customer_id)
       AND (SELECT count(*) FROM erp_customer_data) >= $1
     RETURNING t.id`,
    [MIN_ERP_ROWS_TO_TRUST_ABSENCE]
  );
  closed.push(...droppedOut);
  closed.push(...(await closeFrozenDebtTasks(today)));

  // Management decided this account is disputed / with lawyers / written off: no automatic chasing (Operations control).
  const { rows: onHold } = await pool.query(
    `UPDATE tasks t SET status = 'cancelled', completion_note = 'Ղեկավարության որոշում՝ պարտքի հավաքագրումը դադարեցված է', updated_at = now()
     FROM debt_decisions d
     WHERE t.customer_id = d.customer_id AND d.decision IN ('dispute', 'legal', 'write_off') AND t.auto_kind = 'debt_collection' AND t.status = 'open'
     RETURNING t.id`
  );
  closed.push(...onHold);

  // A promise that ran out while the task stayed open (a debt task only closes on a payment, owner 2026-11-05): the promise is over, the
  // task is due again today and the sales director is told, once.
  const { rows: brokenOpen } = await pool.query(
    `UPDATE tasks t SET outcome = NULL, promise_date = NULL, due_date = $1::date, due_is_next_visit = false, deadline_reminder_sent_on = NULL,
       completion_note = 'Խոստումը չի կատարվել', updated_at = now()
     FROM customers c
     WHERE c.id = t.customer_id AND (t.auto_kind = 'debt_collection' OR t.task_kind = 'collect_debt') AND t.status = 'open'
       AND t.outcome = 'promised' AND t.promise_date < $1::date
     RETURNING c.name AS customer_name`,
    [today]
  );
  const perRep = new Map();
  const creatorId = await systemCreatorId(pool);
  if (!creatorId) return { created: 0, closed: closed.length, perRep };

  // 2) New tasks: overdue debtors, no open task, no recent task, no promise still running.
  // Excel stopped (plan X1): every customer who may owe on the live debt (no Excel row = Excel debt 0); the live aging below decides
  // who is overdue (stillOverdueLive), the Excel's own aging cannot.
  const director = await martinId(pool);
  const stopped = await excelStopped(pool);
  const params = [COOLDOWN_DAYS, today];
  const rep = await repOfCustomerSql("c", params, { day: today }); // the customer's rep (plan D1c2: by channel once the switch is on)
  const { rows: found } = await pool.query(
    `SELECT c.id AS customer_id, c.name AS customer_name, c.sales_channel, c.erp_customer_id,
            CASE WHEN u.role IN ('sales_manager', 'sales_director') AND u.status = 'active' THEN u.id END AS rep_id,
            fc.force_collect, erp.debt_amd, COALESCE(c.credit_term_days, 45) AS term_days, to_char(erp.last_payment_date, 'YYYY-MM-DD') AS last_payment_date, COALESCE(${debtAgeDaysSql("$2::date")}, erp.days_since_payment) AS days_open,
            (SELECT to_char(t.promise_date, 'YYYY-MM-DD') FROM tasks t WHERE t.customer_id = c.id AND t.auto_kind = 'debt_collection' AND t.outcome = 'promised'
             ORDER BY t.created_at DESC LIMIT 1) AS last_promise_date
     FROM customers c
     ${stopped ? "LEFT JOIN" : "JOIN"} erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     ${DEBT_AGE_LATERAL}
     ${rep.join}
     LEFT JOIN users u ON u.id = ${rep.idExpr}
     CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM debt_decisions d WHERE d.customer_id = c.id AND d.decision = 'collect') AS force_collect) fc
     WHERE ${stopped ? LIVE_DEBT_CANDIDATE_SQL : overdueDebtSql("$2::date")}
       AND (${SKIPPED_CHANNELS_SQL} OR fc.force_collect)
       AND NOT EXISTS (SELECT 1 FROM debt_decisions dd WHERE dd.customer_id = c.id AND dd.decision IN ('dispute', 'legal', 'write_off'))
       AND NOT EXISTS (
         SELECT 1 FROM tasks t WHERE t.customer_id = c.id AND (t.auto_kind = 'debt_collection' OR t.task_kind = 'collect_debt')
           AND (t.status = 'open'
                OR t.promise_date >= $2::date
                -- the 14-day pause after a task is for a task nobody acted on; a task CLOSED BY A PAYMENT (paid / partial) does not hold the
                -- next one back: if overdue money is still left, Vaghinak makes a new task with a new deadline (owner, 2026-11-08)
                OR (t.promise_date IS NULL AND t.created_at > now() - ($1 || ' days')::interval AND NOT (t.status = 'done' AND COALESCE(t.outcome, '') IN ('paid', 'partial')))))
     ORDER BY erp.debt_amd DESC NULLS LAST`,
    params
  );
  // Customers without a sales manager only get a task if they are in a call channel (SM B2B / CVO / PCO / OEM) or are
  // forced -- then it goes to the sales director.
  const candidates = (await stillOverdueLive(found, today))
    .map((c) => ({ ...c, rep_id: c.rep_id ?? (isCallChannel(c.sales_channel) || c.force_collect ? director : null) }))
    .filter((c) => c.rep_id);
  // Excel stopped (plan X3): the title's "last payment on" from the one payment history (money/customerPayments.js), not the Excel's date
  if (stopped && candidates.length) {
    const last = await lastPayments(pool, candidates.map((c) => c.customer_id));
    for (const c of candidates) c.last_payment_date = last.get(c.customer_id)?.date ?? null;
  }

  let created = 0;
  const broken = brokenOpen.map((r) => r.customer_name);
  const counts = new Map();
  for (const cand of candidates) {
    if ((counts.get(cand.rep_id) ?? 0) >= MAX_PER_REP) continue;
    const promiseBroken = Boolean(cand.last_promise_date) && cand.last_promise_date < today;
    // No checklist item: ticking it would close the task without recording the outcome.
    const call = isCallChannel(cand.sales_channel);
    const title = debtTaskTitle({ call, debt: cand.debt_amd, daysOpen: cand.days_open, termDays: cand.term_days, lastPayment: cand.last_payment_date, promiseBroken });
    const taskId = await insertAutoTask("debt_collection", {
      title, creatorId, repId: cand.rep_id, customerId: cand.customer_id, today, itemText: null, taskKind: call ? "call_customer" : null,
    });
    if (!taskId) continue;
    created++;
    counts.set(cand.rep_id, (counts.get(cand.rep_id) ?? 0) + 1);
    addTo(perRep, cand.rep_id, { taskId, customer: cand.customer_name, label: call ? DEBT_CALL_TITLE : DEBT_TASK_TITLE });
    if (promiseBroken) broken.push(cand.customer_name);
  }

  // A broken promise is also reported to the sales director (by the caller when notify is false).
  if (notify) {
    await notifyBrokenPromises(director, broken);
    await notifyReps(perRep);
  }
  return { created, closed: closed.length, perRep, broken: broken.length, brokenNames: broken, director };
}

// Customers who ordered regularly (>= 4 orders, usual gap 7-90 days) and are now well past
// their rhythm get a "call or visit" task for their rep -- but only when no credit term is
// exceeded: no overdue debt and no credit-limit breach (owner's rule, 2026-10-10).
const REORDER_COOLDOWN_DAYS = 30;
const REORDER_MAX_PER_REP = 10;
export async function createReorderFollowupTasks(now = new Date(), { notify = true } = {}) {
  const today = yerevanToday(now);
  // The customer ordered again, but through the workbook (accountant / direct order), not through the app: the app's
  // own order hook never fires for those, so close the task from the ERP order lines -- the automatic task and the "Make an order"
  // one a person gave (the app's own hook closes both kinds too).
  const { rows: ordered } = await pool.query(
    `UPDATE tasks t SET status = 'done', completed_at = now(), completion_note = 'Ավտոմատ՝ պատվեր է ստացվել (Excel)', updated_at = now()
     FROM customers c
     WHERE t.customer_id = c.id AND (t.auto_kind = 'reorder_followup' OR t.task_kind = 'make_order') AND t.status = 'open' AND c.erp_customer_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM erp_order_lines l WHERE l.erp_customer_id = c.erp_customer_id
                     AND (l.order_date >= (t.created_at AT TIME ZONE 'Asia/Yerevan')::date AND t.auto_kind = 'reorder_followup'
                          OR l.order_date > (t.created_at AT TIME ZONE 'Asia/Yerevan')::date) -- a person's task: an order dated its own day may be older than it
                     AND COALESCE(l.qty, 0) > 0 AND COALESCE(l.revenue_amd, 0) > 0)
     RETURNING t.id`
  );
  if (ordered.length) await pool.query("UPDATE task_items SET done = true, done_at = COALESCE(done_at, now()) WHERE task_id = ANY($1)", [ordered.map((r) => r.id)]);
  const perRep = new Map();
  const creatorId = await systemCreatorId(pool);
  if (!creatorId) return { created: 0, perRep };
  const director = await martinId(pool);
  // Excel stopped (plan X3): the order days are the Excel's + the app's own orders (orderRhythm.js appOrderDaysSql), per customer, so a
  // customer without an ERP id counts too, and the last order is the newer of the two (the guard on newer app orders is then built in)
  const stoppedExcel = await excelStopped(pool);
  const daysSql = stoppedExcel
    ? `days AS (
       SELECT c0.id AS cid, l.order_date FROM erp_order_lines l JOIN customers c0 ON c0.erp_customer_id = l.erp_customer_id
       WHERE l.order_date >= $1::date - 400 GROUP BY c0.id, l.order_date
       UNION
       SELECT a.customer_id, a.order_date FROM (${appOrderDaysSql("$1::date - 400")}) a
     )`
    : `days AS (
       SELECT erp_customer_id AS cid, order_date FROM erp_order_lines
       WHERE order_date >= $1::date - 400 GROUP BY erp_customer_id, order_date
     )`;
  const params = [today, REORDER_COOLDOWN_DAYS];
  const rep = await repOfCustomerSql("c", params, { day: today });
  const { rows: found } = await pool.query(
    `WITH ${daysSql}, gaps AS (
       SELECT cid, order_date, order_date - LAG(order_date) OVER (PARTITION BY cid ORDER BY order_date) AS gap FROM days
     ), stats AS (
       SELECT cid, MAX(order_date) AS last_order, COUNT(gap) AS n_gaps,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY gap) AS median_gap
       FROM gaps WHERE gap IS NOT NULL GROUP BY cid
     )
     SELECT c.id AS customer_id, c.name AS customer_name, c.sales_channel, c.erp_customer_id, c.credit_limit_amd::float8 AS credit_limit_amd,
            COALESCE(erp.debt_amd, 0)::float8 AS debt_amd, COALESCE(c.credit_term_days, 45) AS term_days,
            CASE WHEN u.role IN ('sales_manager', 'sales_director') AND u.status = 'active' THEN u.id END AS rep_id,
            ROUND(st.median_gap)::int AS usual_gap, ($1::date - st.last_order)::int AS days_since
     FROM customers c
     JOIN stats st ON ${stoppedExcel ? "st.cid = c.id" : "st.cid = c.erp_customer_id"}
     LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     ${rep.join}
     LEFT JOIN users u ON u.id = ${rep.idExpr}
     WHERE st.n_gaps >= 3 AND st.median_gap BETWEEN 7 AND 90
       AND ($1::date - st.last_order) > GREATEST(st.median_gap * 1.5, st.median_gap + 7)
       AND ($1::date - st.last_order) <= 365
       AND ${SKIPPED_CHANNELS_SQL}
       ${stoppedExcel ? "" : "AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.created_at::date > st.last_order AND o.status <> 'draft')"}
       AND NOT EXISTS (
         SELECT 1 FROM tasks t WHERE t.customer_id = c.id AND (t.auto_kind = 'reorder_followup' OR t.task_kind = 'make_order')
           AND (t.status = 'open' OR t.created_at > now() - ($2 || ' days')::interval))
     ORDER BY ($1::date - st.last_order) - st.median_gap DESC`,
    params
  );
  // no overdue debt and within the credit limit -- on the LIVE debt (release 5): an app payment the Excel lacks counts, an app order too
  const live = found.length
    ? await liveDebtMap(pool, found.filter((c) => c.erp_customer_id || stoppedExcel).map((c) => ({ id: c.customer_id, erp_customer_id: c.erp_customer_id, debt_amd: c.debt_amd, credit_term_days: c.term_days })), today)
    : new Map();
  const candidates = found
    .filter((c) => {
      const l = live.get(c.customer_id);
      const debt = l ? l.debt_amd : Number(c.debt_amd);
      if (l && l.aging.overdue_amd > 0) return false;
      return c.credit_limit_amd == null || debt <= Number(c.credit_limit_amd);
    })
    .map((c) => ({ ...c, rep_id: c.rep_id ?? (isCallChannel(c.sales_channel) ? director : null) }))
    .filter((c) => c.rep_id);
  let created = 0;
  const counts = new Map();
  for (const cand of candidates) {
    if ((counts.get(cand.rep_id) ?? 0) >= REORDER_MAX_PER_REP) continue;
    const call = isCallChannel(cand.sales_channel);
    const taskId = await insertAutoTask("reorder_followup", {
      title: call ? REORDER_CALL_TITLE : REORDER_TASK_TITLE, taskKind: call ? "call_customer" : null, creatorId, repId: cand.rep_id, customerId: cand.customer_id, today,
      itemText: `Սովորաբար պատվիրում է ~${cand.usual_gap} օրը մեկ, վերջին պատվերը ${cand.days_since} օր առաջ էր`,
    });
    if (!taskId) continue;
    created++;
    counts.set(cand.rep_id, (counts.get(cand.rep_id) ?? 0) + 1);
    addTo(perRep, cand.rep_id, { taskId, customer: cand.customer_name, label: call ? REORDER_CALL_TITLE : REORDER_TASK_TITLE });
  }
  if (notify) await notifyReps(perRep);
  return { created, perRep };
}

// Both kinds, ONE notification per rep. After an ERP sync (viaSync) the lines join the sync's single
// combined notification (syncNotifier.js) instead of a notification of their own.
export async function runAutoTasks(now = new Date(), { viaSync = false } = {}) {
  const debt = await createDebtCollectionTasks(now, { notify: false });
  const reorder = await createReorderFollowupTasks(now, { notify: false });
  const merged = new Map();
  for (const m of [debt.perRep, reorder.perRep]) for (const [rep, list] of m) for (const e of list) addTo(merged, rep, e);
  if (viaSync) {
    for (const [repId, list] of merged) {
      if (!list.length) continue;
      queueSyncNotice({
        type: "task_assigned",
        userIds: [repId],
        text: list.length === 1 ? `Նոր առաջադրանք՝ ${list[0].customer}` : `${list.length} նոր առաջադրանք`,
        url: list.length === 1 ? `/#/tasks?open=${list[0].taskId}` : "/#/tasks",
        title: list.length === 1 ? `Նոր առաջադրանք՝ ${list[0].label}` : `${list.length} նոր առաջադրանք`,
        order: 3,
      });
    }
    if (debt.brokenNames?.length && debt.director) {
      queueSyncNotice({ type: "task_assigned", userIds: [debt.director], text: `Վճարման խոստումը չի կատարվել՝ ${debt.brokenNames.length}`, url: "/#/tasks", order: 4 });
    }
  } else {
    await notifyBrokenPromises(debt.director, debt.brokenNames ?? []);
    await notifyReps(merged);
  }
  return { debt: debt.created, reorder: reorder.created };
}

// Why did (or did not) the automatic tasks appear? (owner, 2026-10-24: "he hasn't created any debt collection or visit tasks lately -- is it ok?")
// Every customer with an overdue debt is put in exactly ONE bucket, in the order the creator checks them, so the numbers add up.
export async function autoTaskDiagnostics(now = new Date()) {
  const today = yerevanToday(now);
  const stopped = await excelStopped(pool); // plan X1: the same customers the creator looks at
  const params = [COOLDOWN_DAYS, today];
  const rep = await repOfCustomerSql("c", params, { day: today }); // the same rep as the creator
  const { rows } = await pool.query(
    `SELECT c.id AS customer_id, c.erp_customer_id, erp.debt_amd, COALESCE(c.credit_term_days, 45) AS term_days, c.sales_channel,
            CASE WHEN u.role IN ('sales_manager', 'sales_director') AND u.status = 'active' THEN u.id END AS rep_id,
            fc.force_collect,
            EXISTS (SELECT 1 FROM debt_decisions dd WHERE dd.customer_id = c.id AND dd.decision IN ('dispute', 'legal', 'write_off')) AS on_hold,
            EXISTS (SELECT 1 FROM tasks t WHERE t.customer_id = c.id AND (t.auto_kind = 'debt_collection' OR t.task_kind = 'collect_debt') AND t.status = 'open') AS has_open,
            EXISTS (SELECT 1 FROM tasks t WHERE t.customer_id = c.id AND (t.auto_kind = 'debt_collection' OR t.task_kind = 'collect_debt') AND t.promise_date >= $2::date) AS promise_running,
            EXISTS (SELECT 1 FROM tasks t WHERE t.customer_id = c.id AND (t.auto_kind = 'debt_collection' OR t.task_kind = 'collect_debt')
                      AND t.promise_date IS NULL AND t.created_at > now() - ($1 || ' days')::interval AND NOT (t.status = 'done' AND COALESCE(t.outcome, '') IN ('paid', 'partial'))) AS cooling
     FROM customers c
     ${stopped ? "LEFT JOIN" : "JOIN"} erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     ${DEBT_AGE_LATERAL}
     ${rep.join}
     LEFT JOIN users u ON u.id = ${rep.idExpr}
     CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM debt_decisions d WHERE d.customer_id = c.id AND d.decision = 'collect') AS force_collect) fc
     WHERE ${stopped ? LIVE_DEBT_CANDIDATE_SQL : overdueDebtSql("$2::date")}`,
    params
  );
  const buckets = { paid_in_app: 0, channel_skipped: 0, on_hold: 0, has_open: 0, promise_running: 0, cooling: 0, no_rep: 0, ready: 0 };
  const perRep = new Map();
  const live = new Set((await stillOverdueLive(rows, today)).map((r) => r.customer_id));
  // Excel stopped (plan X3): the candidates are everyone who may owe; "overdue" is the live debt's word alone (the same as the creator)
  if (stopped) rows.splice(0, rows.length, ...rows.filter((r) => live.has(r.customer_id)));
  for (const r of rows) {
    if (!live.has(r.customer_id)) buckets.paid_in_app++;
    else if (rulesOf(r.sales_channel).debt_mode === "none" && !r.force_collect) buckets.channel_skipped++;
    else if (r.on_hold) buckets.on_hold++;
    else if (r.has_open) buckets.has_open++;
    else if (r.promise_running) buckets.promise_running++;
    else if (r.cooling) buckets.cooling++;
    else if (!(r.rep_id || isCallChannel(r.sales_channel) || r.force_collect)) buckets.no_rep++;
    else {
      buckets.ready++;
      const key = r.rep_id ?? "director";
      perRep.set(key, (perRep.get(key) ?? 0) + 1);
    }
  }
  const capped = [...perRep.values()].reduce((n, c) => n + Math.max(0, c - MAX_PER_REP), 0);
  const [{ rows: last }, { rows: sync }] = await Promise.all([
    pool.query(
      `SELECT auto_kind, MAX(created_at) AS last_created, COUNT(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS last_7_days,
              COUNT(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS last_30_days
       FROM tasks WHERE auto_kind IN ('debt_collection', 'reorder_followup') GROUP BY auto_kind`
    ),
    pool.query("SELECT at, workbook_modified_at FROM erp_sync_runs ORDER BY at DESC LIMIT 1"),
  ]);
  return {
    overdue_total: rows.length,
    ...buckets,
    capped_by_limit: capped,
    max_per_rep: MAX_PER_REP,
    cooldown_days: COOLDOWN_DAYS,
    last_sync_at: sync[0]?.at ?? null,
    workbook_modified_at: sync[0]?.workbook_modified_at ?? null,
    tasks: Object.fromEntries(last.map((l) => [l.auto_kind, { last_created: l.last_created, last_7_days: l.last_7_days, last_30_days: l.last_30_days }])),
  };
}
