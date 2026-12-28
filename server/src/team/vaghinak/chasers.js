// Vaghinak's two chasers beyond the field rules (owner, 2026-10-15; no mandatory customer fields were changed):
//  1. MISSING CUSTOMER DATA: reps get a small task (next visit) for customers with no phone or no region, three a day
//     at most, planned customers first; customers nobody owns (no manager / no channel) go to the sales director.
//     The tasks close themselves when the data is filled. In test (shadow) mode only a shadow message is written.
//  2. ORDERS WAITING TOO LONG at a step (confirm, pack): the person who holds the step gets a message; at twice the
//     limit it goes to the CEO and admins too. Limits are Vaghinak settings (slaConfirmH, slaPackH).
import { createMessage, plannedForDay } from "./engine.js";
import { durationHy } from "./phrases.js";
import { createOpsTask, usersWithRole } from "../opsTasks.js";
import { orderFlow } from "../../reports/opsReports.js";
import { bullets, bulletNames } from "../../utils/bullets.js";
import { listPurchases } from "../../products/purchases.js";
import { EXCEL_STOPPED_AT_SQL, excelStopped } from "../../erp/excelStopped.js";
import { moneySince, paymentHistory } from "../../money/customerPayments.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { repOfCustomerSql } from "../../customers/owner.js";

const MAX_NEW_PER_REP_PER_DAY = 3;
const MAX_OPEN_PER_REP = 8;
const COOLDOWN_DAYS = 14;
// A real customer (not a prospect) whose data is chased: one in the Excel (an ERP id, not the company's own stock account 10000) -- or, once
// the Excel has stopped (plan X3), also one without an ERP id who already has an app order (not a draft, not cancelled).
const REAL_CUSTOMER_SQL = (c) => `((${c}.erp_customer_id IS NOT NULL AND ${c}.erp_customer_id <> '10000')
       OR (${EXCEL_STOPPED_AT_SQL} IS NOT NULL AND NULLIF(btrim(${c}.erp_customer_id), '') IS NULL
           AND EXISTS (SELECT 1 FROM orders ro WHERE ro.customer_id = ${c}.id AND ro.status <> 'draft' AND ro.cancelled_at IS NULL)))`;


export async function dataChase({ db, day, settings, pick }) {
  // close what is fixed
  await db.query(
    `UPDATE tasks t SET status = 'done', completed_at = now(), completion_note = 'Տվյալները լրացվել են', updated_at = now()
     FROM customers c
     WHERE t.auto_kind = 'data_missing' AND t.status = 'open' AND t.customer_id = c.id AND COALESCE(c.phone, '') <> '' AND COALESCE(c.region, '') <> ''`
  );
  let created = 0;

  // the customer's rep (plan D1c2): the assigned one, or the holder of its channel on the day once the switch is on
  const params = [day, COOLDOWN_DAYS];
  const repSql = await repOfCustomerSql("c", params, { day, db });
  const { rows: candidates } = await db.query(
    `SELECT c.id, c.name, u.id AS rep_id, (COALESCE(c.phone, '') = '') AS no_phone, (COALESCE(c.region, '') = '') AS no_region,
            u.name AS rep_name, u.name_hy, u.role, u.vaghinak_address,
            COALESCE((SELECT MAX(l.order_date) FROM erp_order_lines l WHERE l.erp_customer_id = c.erp_customer_id), DATE '2000-01-01') AS last_order
     FROM customers c
     ${repSql.join}
     JOIN users u ON u.id = ${repSql.idExpr} AND u.role = 'sales_manager' AND u.status = 'active' AND u.vaghinak_muted_day IS DISTINCT FROM $1::date
     WHERE ${REAL_CUSTOMER_SQL("c")} AND NOT COALESCE(c.checkin_for_all, false) AND c.closed_at IS NULL
       AND (COALESCE(c.phone, '') = '' OR COALESCE(c.region, '') = '')
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.customer_id = c.id AND t.auto_kind = 'data_missing' AND (t.status = 'open' OR t.created_at > now() - ($2 || ' days')::interval))`,
    params
  );
  const byRep = new Map();
  for (const c of candidates) (byRep.get(c.rep_id) ?? byRep.set(c.rep_id, []).get(c.rep_id)).push(c);
  const planned = await plannedForDay(db, [...byRep.keys()], day);
  for (const [repId, list] of byRep) {
    const plan = planned.get(repId) ?? new Set();
    list.sort((a, b) => (plan.has(b.id) ? 1 : 0) - (plan.has(a.id) ? 1 : 0) || String(b.last_order).localeCompare(String(a.last_order)) || a.name.localeCompare(b.name));
    const { rows: open } = await db.query("SELECT count(*)::int AS n FROM tasks WHERE assignee_id = $1 AND auto_kind = 'data_missing' AND status = 'open'", [repId]);
    const room = Math.min(MAX_NEW_PER_REP_PER_DAY, MAX_OPEN_PER_REP - open[0].n);
    if (room <= 0) continue;
    const picked = list.slice(0, room);
    const rep = { id: repId, name: list[0].rep_name, name_hy: list[0].name_hy, role: list[0].role, vaghinak_address: list[0].vaghinak_address };
    if (settings.mode === "live") {
      for (const c of picked) {
        const items = [c.no_phone ? "Հեռախոսահամար" : null, c.no_region ? "Տարածաշրջան (մարզ / շրջան)" : null].filter(Boolean);
        if (await createOpsTask({ kind: "data_missing", title: `Լրացրու հաճախորդի տվյալները՝ ${c.name}`, assigneeId: repId, customerId: c.id, dueIsNextVisit: true, items, notify: false, db })) created++;
      }
    }
    // one friendly message per rep per day (a shadow one in test mode)
    await createMessage(db, rep, { kind: "data_chase", level: 1, day, ctx: { n: picked.length, names: bulletNames(picked.map((c) => c.name)) }, audience: "rep", settings, pick });
  }

  // customers nobody owns -> the sales director (no rep, or no channel; once the switch is on no channel already means no rep)
  const ownerParams = [];
  const owner = await repOfCustomerSql("c", ownerParams, { day, db });
  const { rows: unowned } = await db.query(
    `SELECT c.id, c.name FROM customers c
     ${owner.join}
     WHERE ${REAL_CUSTOMER_SQL("c")} AND NOT COALESCE(c.checkin_for_all, false) AND c.closed_at IS NULL
       AND (${owner.idExpr} IS NULL OR COALESCE(c.sales_channel, '') = '') ORDER BY c.id DESC`,
    ownerParams
  );
  if (unowned.length) {
    const directors = await usersWithRole("sales_director", db);
    const { rows: dirRows } = directors.length ? await db.query("SELECT id, name, name_hy, role, vaghinak_address FROM users WHERE id = ANY($1)", [directors]) : { rows: [] };
    for (const d of dirRows) {
      if (settings.mode === "live") {
        if (await createOpsTask({ kind: "data_missing", title: `Նշանակիր պատասխանատու կամ ուղղություն՝ ${unowned.length} հաճախորդի համար`, assigneeId: d.id, items: unowned.slice(0, 8).map((c) => c.name), notify: false, db })) created++;
      }
      await createMessage(db, d, { kind: "data_chase_owner", level: 1, day, ctx: { n: unowned.length }, audience: "management", settings, pick });
    }
  }
  return created;
}

// Who holds the step -> a message; twice over the limit -> also the CEO and admins.
export async function orderChase({ db, day, settings, pick }) {
  const flow = await orderFlow(db, 7);
  let created = 0;
  const holders = {
    confirm: async () => {
      const ids = await usersWithRole("sales_director", db);
      return ids.length ? ids : [...(await usersWithRole("ceo", db)), ...(await usersWithRole("admin", db))];
    },
    pack: async () => {
      const ids = await usersWithRole("warehouse_manager", db);
      return ids.length ? ids : await usersWithRole("sales_director", db);
    },
  };
  const userRow = async (ids) => (ids.length ? (await db.query("SELECT id, name, name_hy, role, vaghinak_address FROM users WHERE id = ANY($1)", [ids])).rows : []);
  for (const step of ["confirm", "pack"]) {
    const over = flow.waiting.filter((w) => w.step === step && w.over_sla);
    if (!over.length) continue;
    const oldest = over[0];
    const appCount = over.filter((w) => w.via_app).length;
    const ctx = { stats: bullets([`Պատվերներ՝ ${over.length}`, appCount ? `Հավելվածից (KAD OS)՝ ${appCount}` : null, `Ամենաերկարը՝ ${durationHy(Math.round(oldest.waiting_h * 60))}`, `Առաջինը՝ ${oldest.customer_name}`]) };
    for (const u of await userRow(await holders[step]())) {
      if (await createMessage(db, u, { kind: `order_waiting_${step}`, level: 1, day, ctx, audience: "management", settings, pick })) created++;
    }
    const worst = over.filter((w) => w.waiting_h > 2 * (w.sla_h ?? flow.sla[step]));
    if (worst.length) {
      const escalate = await userRow([...(await usersWithRole("ceo", db)), ...(await usersWithRole("admin", db))]);
      for (const u of escalate) {
        if (await createMessage(db, u, { kind: "order_waiting_escalation", level: 1, day, ctx: { stats: bullets([`Պատվերներ՝ ${worst.length}`, `Ամենաերկարը՝ ${durationHy(Math.round(worst[0].waiting_h * 60))}`]) }, audience: "management", settings, pick })) created++;
      }
    }
  }
  return created;
}

// DOWNPAYMENT FOLLOW-UP (1.338.0): an order with a downpayment whose goods are already packed or delivered, while the
// customer has not paid that amount since the order was made (payments of the customer, not rejected, dated from the
// order day). The rep gets a message and a task, once a day, three times at most; management hears about orders
// delivered 3+ days ago with the downpayment still missing. The task closes itself when the money is in. In shadow mode
// only shadow messages are written and no reminder is counted.
const amdText = (n) => `${Math.round(n).toLocaleString("en-US")} դրամ`;

export async function downpaymentChase({ db, day, settings, pick, now = new Date() }) {
  const { rows } = await db.query(
    `SELECT o.id, o.customer_id, o.user_id AS rep_id, o.downpayment_amd::float8 AS down, o.downpayment_reminders, o.downpayment_reminded_on::text AS reminded_on,
            c.name AS customer_name, u.name, u.name_hy, u.role, u.vaghinak_address,
            GREATEST(
              COALESCE((SELECT sum(p.amount_amd) FROM payments p WHERE p.customer_id = o.customer_id AND p.status <> 'rejected'
                         AND p.payment_date >= o.created_at - interval '1 day'), 0),
              -- a bank transfer reaches the app only through the workbook's cashflow (GREATEST, not a sum: a payment a rep recorded
              -- and the same money later seen in the cashflow must not count twice)
              COALESCE((SELECT sum(cf.amount_amd) FROM erp_cashflow_lines cf WHERE cf.erp_customer_id = c.erp_customer_id AND cf.amount_amd > 0
                         AND cf.cashflow_date >= (o.created_at AT TIME ZONE 'Asia/Yerevan')::date - 1), 0)
            )::float8 AS paid, o.created_at,
            COALESCE((SELECT MIN(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status IN ('packed_stock_out', 'delivered')), o.updated_at) AS since
     FROM orders o
     JOIN customers c ON c.id = o.customer_id
     JOIN users u ON u.id = o.user_id AND u.role = 'sales_manager' AND u.status = 'active' AND u.vaghinak_muted_day IS DISTINCT FROM $1::date
     WHERE o.downpayment_amd > 0 AND o.status IN ('packed_stock_out', 'delivered', 'recorded') AND o.created_at > $2::timestamptz - interval '60 days'`,
    // the tick's own clock, not the database's: a tick for a given moment sees the same 60 days (a test's fixed day stopped matching
    // once the real date moved 60 days past it, 2026-12-10)
    [day, now]
  );
  // Excel stopped (plan X3): what the customer paid since the order from the live debt's own list (customerPayments.js): the Excel lines up
  // to the stop, then the app's money, a pair (a bank payment and her row, a rep payment and its row) once
  if (rows.length && (await excelStopped(db))) {
    const history = await paymentHistory(db, rows.map((o) => o.customer_id));
    for (const o of rows) {
      const since = new Date(new Date(o.created_at).getTime() - 86400000);
      o.paid = moneySince(history.get(o.customer_id), { since, excelFromDay: yerevanToday(since), by: "date" }); // paid on or after (order - 1 day), as before
    }
  }
  const missing = rows.filter((o) => o.paid < o.down);
  // close the tasks whose customer has no missing downpayment any more
  await db.query(
    `UPDATE tasks SET status = 'done', completed_at = now(), completion_note = 'Կանխավճարը ստացվել է', updated_at = now()
     WHERE auto_kind = 'downpayment' AND status = 'open' AND NOT (customer_id = ANY($1::int[]))`,
    [[...new Set(missing.map((o) => o.customer_id))]]
  );
  let created = 0;
  const byRep = new Map();
  for (const o of missing) {
    if (o.downpayment_reminders >= 3 || o.reminded_on === day) continue;
    (byRep.get(o.rep_id) ?? byRep.set(o.rep_id, []).get(o.rep_id)).push(o);
  }
  for (const [repId, list] of byRep) {
    const rep = { id: repId, name: list[0].name, name_hy: list[0].name_hy, role: list[0].role, vaghinak_address: list[0].vaghinak_address };
    if (settings.mode === "live") {
      for (const o of list) {
        await createOpsTask({ kind: "downpayment", title: `Կանխավճար՝ ${o.customer_name} (${amdText(o.down - o.paid)})`, assigneeId: repId, customerId: o.customer_id, notify: false, db });
        await db.query("UPDATE orders SET downpayment_reminders = downpayment_reminders + 1, downpayment_reminded_on = $2 WHERE id = $1", [o.id, day]);
      }
    }
    if (await createMessage(db, rep, { kind: "downpayment_due", level: 1, day, ctx: { items: bulletNames(list.map((o) => `${o.customer_name} — ${amdText(o.down - o.paid)}`)) }, audience: "rep", settings, pick })) created++;
  }
  // delivered 3+ days ago and still no downpayment -> management
  const late = missing.filter((o) => now.getTime() - new Date(o.since).getTime() > 3 * 86400000);
  if (late.length) {
    const ids = [...(await usersWithRole("sales_director", db)), ...(await usersWithRole("ceo", db)), ...(await usersWithRole("admin", db))];
    const { rows: mgmt } = ids.length ? await db.query("SELECT id, name, name_hy, role, vaghinak_address FROM users WHERE id = ANY($1)", [ids]) : { rows: [] };
    const ctx = { stats: bullets([`Պատվերներ՝ ${late.length}`, `Գումար՝ ${amdText(late.reduce((s, o) => s + (o.down - o.paid), 0))}`, `Առաջինը՝ ${late[0].customer_name}`]) };
    for (const u of mgmt) if (await createMessage(db, u, { kind: "downpayment_overdue", level: 1, day, ctx, audience: "management", settings, pick })) created++;
  }
  return created;
}

// Purchases beside the Excel Purchase_IN (owner, 2026-11-07, optimization idea 1): once a day the accountant hears which supplier invoices of the
// last 60 days are only in the Excel or differ from it, so they are fixed in minutes instead of being searched for. Silent while the bot has
// sent no Purchase_IN yet (nothing to compare) and when everything matches.
export async function purchaseChase({ db, day, settings, pick }) {
  const { rows: [{ n }] } = await db.query("SELECT count(*)::int AS n FROM erp_purchase_lines");
  if (!n) return 0;
  const from = new Date(Date.parse(`${day}T00:00:00Z`) - 60 * 86400000).toISOString().slice(0, 10);
  // Excel stopped (plan X4): an invoice dated after the stop can never be in the Excel, so it is never a gap; only the gaps from before
  // the stop are chased, and only while they are inside the 60 days
  const stopped = await excelStopped(db);
  const open = (await listPurchases({ from, to: stopped && stopped.day < day ? stopped.day : day }, db)).filter((r) => r.status === "excel_only" || r.status === "diff");
  if (!open.length) return 0;
  const label = { excel_only: "միայն Excel-ում", diff: "տարբերվում է" };
  const list = bullets(open.slice(0, 6).map((r) => `№ ${r.invoice_no} · ${r.supplier || "—"} · ${label[r.status]}`));
  const { rows: people } = await db.query(
    "SELECT id, name, name_hy, role, vaghinak_address FROM users WHERE role = 'accountant' AND status = 'active' AND vaghinak_muted_day IS DISTINCT FROM $1::date",
    [day]
  );
  for (const u of people) {
    await createMessage(db, u, {
      kind: "purchase_check",
      level: 1,
      day,
      ctx: { n: open.length, excel_only: open.filter((r) => r.status === "excel_only").length, diff: open.filter((r) => r.status === "diff").length, list },
      audience: "management",
      settings,
      pick,
    });
  }
  return 0;
}
