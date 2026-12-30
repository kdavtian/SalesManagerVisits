// Money (and the visit that carries it) a rep sends for a customer who is not his now (plan D1c4, docs/data-simplification-plan.md): the
// phone keeps a save for hours without signal, and meanwhile the customer may have gone to another rep. Three parts:
//   repStanding         THE rule: may it still be taken (one function for payments and visits)
//   tellMoneyRefused    it may not: one audit line and one notice to the accountants and the sales director, saved together
//   takeOfficePayment / settleRefusal   the same item comes again later: the office may have recorded that money by hand meanwhile, so it
//                       is never written twice
import { inTransaction, pool } from "../db/pool.js";
import { mayReachCustomerRow } from "../customers/customerAccess.js";
import { ownerLive, repOfCustomer } from "../customers/owner.js";
import { snapshotDay } from "../customers/ownerSnapshot.js";
import { addDays } from "../utils/periodWindows.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { pushNotification, recordNotification } from "../shared/notifications.js";
import { bullets } from "../utils/bullets.js";
import { writeAudit } from "../system/auditTrail.js";
import { hyName } from "../team/peopleNames.js";

// how long after the day the rep may still send it: as long as a queued visit keeps its own time (utils/capturedAt.js)
export const LATE_DAYS = 7;
// notices about refused money one rep can cause in a day; after them one last "there are more" (the audit lines go on)
export const NOTICES_A_DAY = 20;

/** Was he the customer's rep on that day -> until when (a Date, or "infinity"), else null. Off: the assigned rep (history since migration 284). */
async function repUntil(db, userId, customerId, day) {
  const sql = (await ownerLive(db)) ? "SELECT customer_channel_rep_until($1, $2, $3::date) AS until" : "SELECT customer_manager_until($1, $2, $3::date) AS until";
  return (await db.query(sql, [customerId, userId, day])).rows[0].until;
}

/** The name of the customer's rep now, or null (nobody). */
async function repNameNow(db, customerId) {
  const repId = await repOfCustomer(db, customerId);
  return repId ? ((await db.query("SELECT name FROM users WHERE id = $1", [repId])).rows[0]?.name ?? null) : null;
}

/**
 * May `user` record this at `customer` (a row with id, assigned_manager_id, sales_channel, checkin_for_all), dated `day` (the payment's / the
 * visit's)? The owner's rule (2026-12-30): only for a customer he reaches, or who was his on that day, at most LATE_DAYS ago.
 *   null                              no: refuse
 *   { late: false }                   yes, he reaches the customer (everybody but a sales manager always does)
 *   { late: true, until, repName }    yes, it was his that day: until when, and whose it is now
 * It only lets him ADD a pending payment or a past visit in his own name: it opens no card, list or balance of that customer.
 */
export async function repStanding(user, customer, day, db = pool) {
  if (await mayReachCustomerRow(user, customer, db)) return { late: false };
  const today = yerevanToday();
  const on = day ? snapshotDay(day) : null;
  if (!on || on > today || on < addDays(today, -LATE_DAYS)) return null;
  const until = await repUntil(db, user.id, customer.id, on);
  return until === null ? null : { late: true, until, repName: await repNameNow(db, customer.id) };
}

const amd = (v) => `${Math.round(Number(v)).toLocaleString("en-US")} դր`;
const dmy = (day) => day.split("-").reverse().join("-");
const customerLine = (c) => `Հաճախորդ՝ ${c.name}${c.erp_customer_id ? ` · ID ${c.erp_customer_id}` : ""}`;
const repNowLine = async (name, db) => (name ? `Հաճախորդն այժմ ${await hyName(name, db)}-ինն է` : "Հաճախորդն այժմ մենեջեր չունի");

/** The approver's push line of such a payment; null for an ordinary one. */
export const lateMoneyLine = async (standing, db = pool) =>
  standing?.late ? `${await repNowLine(standing.repName, db)} (վճարման օրը դեռ այս մենեջերինն էր)։ Մուտքագրվել է ${dmy(yerevanToday())}` : null;

/** A payment row as this person may see it: its collector sees the mark, not whose customer it is now. */
export const latePaymentFor = (seesAll, row) => (!row?.late || seesAll ? row : { ...row, late_rep_name: null });

// ---- a refusal the office was told about, and what became of it ----------------------------------------------------------------------
// One item of the phone = its client_ref (the same on every retry); without one, the rep, customer, amount and day.
const itemKey = ({ user, customer, amount, day, clientRef }) => `${user.id}:${clientRef ? String(clientRef).slice(0, 200) : `${customer.id}:${amount}:${snapshotDay(day)}`}`;
const lineOf = async (db, action, key) => (await db.query("SELECT at, after FROM audit_log WHERE action = $1 AND entity_id = $2 ORDER BY id LIMIT 1", [action, key])).rows[0] ?? null;
// The payment that settled the item, while it still counts: one the office deleted or rejected since is no answer (the money would be lost).
const settledBy = async (db, key) =>
  (await db.query(
    `SELECT p.id FROM audit_log s JOIN payments p ON p.id = (s.after->>'payment_id')::int AND p.status <> 'rejected'
      WHERE s.action = 'money_settled' AND s.entity_id = $1 ORDER BY s.id DESC LIMIT 1`, [key])).rows[0]?.id ?? null;
const lockItem = (db, key) => db.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`money-refused:${key}`]);

// The rows are written with the caller's transaction; the pushes go out after it (sendPushes).
async function tellPeople(db, ids, message) {
  const sent = [];
  for (const id of ids) sent.push({ id, message, row: await recordNotification(db, id, "money_refused", message) });
  return sent;
}
const officeIds = async (db) => (await db.query("SELECT id FROM users WHERE role IN ('accountant', 'sales_director') AND status = 'active' ORDER BY id")).rows.map((r) => r.id);
export const sendPushes = (sent) => sent.forEach((s) => s.row && pushNotification(s.id, "money_refused", s.message, s.row).catch((err) => console.error("Push failed:", err)));

/**
 * A payment, or a visit with money, is refused: the office must know, not only that phone. The audit line and the notices are one
 * transaction, once per item. When it cannot be saved this throws: the phone gets a server error and tries again, instead of a refusal
 * nobody was told about.
 */
export async function tellMoneyRefused(item) {
  const { user, customer, amount, day, source } = item;
  const key = itemKey(item);
  const sent = await inTransaction(async (db) => {
    await lockItem(db, key);
    if (await lineOf(db, "money_refused", key)) return [];
    await writeAudit(db, {
      user, area: "money", action: "money_refused", entity: "refused_money", entityId: key, label: customer.name, amount,
      after: { customer_id: customer.id, date: snapshotDay(day), source },
    });
    const { rows: [{ n }] } = await db.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'money_refused' AND user_id = $1 AND at >= ($2::date::timestamp AT TIME ZONE 'Asia/Yerevan')", [user.id, yerevanToday()]);
    if (n > NOTICES_A_DAY + 1) return [];
    const who = await hyName(user.name, db);
    if (n > NOTICES_A_DAY) return tellPeople(db, await officeIds(db), { title: "Չգրանցված գումարներն այսօր շատ են", body: bullets([`Մենեջեր՝ ${who}`, `Այսօր՝ ավելի քան ${NOTICES_A_DAY}։ Մնացածը երևում է Աուդիտում (ադմին, CEO)`]), url: "/#/payments" });
    return tellPeople(db, await officeIds(db), {
      title: "Գումարը ՉԻ գրանցվել. հաճախորդն այս մենեջերինը չէ",
      body: bullets([`Մենեջեր՝ ${who}`, customerLine(customer), await repNowLine(await repNameNow(db, customer.id), db), `Գումար՝ ${amd(amount)}`, `Օր՝ ${dmy(snapshotDay(day))}`, `Եթե գումարը ստացվել է, գրանցեք այն ${who}-ի անունով`]),
      url: `/#/customers/${customer.id}`,
    });
  });
  sendPushes(sent);
}

/**
 * An item that was refused comes again: has the office recorded that money since? A payment of the same customer, rep and amount, whatever
 * its date, entered by somebody else after the refusal, not rejected, not a driver's delivery cash, and not already the answer to another refused item.
 * -> { paymentId, sent } (linked, the rep is told; sendPushes(sent) after the commit) or null (not refused before, or not recorded).
 * Inside the caller's transaction. It takes the lock equal payments share (payment-dup, as routes/payments.js and checkins.js), so of two
 * items sent at the same moment only one gets the office's payment.
 */
export async function takeOfficePayment(db, item) {
  const { user, customer, amount } = item;
  const key = itemKey(item);
  const refusal = await lineOf(db, "money_refused", key);
  if (!refusal) return null;
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`payment-dup:${customer.id}:${user.id}:${amount}`]);
  await lockItem(db, key);
  const before = await settledBy(db, key);
  if (before) return { paymentId: before, sent: [] };
  const { rows: [p] } = await db.query(
    `SELECT p.id, u.name AS by, to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'DD-MM-YYYY') AS day FROM payments p JOIN users u ON u.id = p.created_by
      WHERE p.customer_id = $1 AND p.sales_manager_id = $2 AND round(p.amount_amd) = round($3::numeric) AND p.status <> 'rejected' AND p.created_by <> $2 AND p.created_at >= $4
        AND COALESCE(p.client_ref, '') NOT LIKE 'pod-%' -- cash a driver took at a delivery is other money
        AND NOT EXISTS (SELECT 1 FROM audit_log s WHERE s.action = 'money_settled' AND (s.after->>'payment_id')::int = p.id)
      ORDER BY p.id LIMIT 1`,
    [customer.id, user.id, amount, refusal.at]
  );
  if (!p) return null;
  await writeSettled(db, item, key, p.id, "office");
  const sent = await tellPeople(db, [user.id], {
    title: "Գումարն արդեն գրանցված է",
    body: bullets([customerLine(customer), `Գումար՝ ${amd(amount)}`, `Վճարման օր՝ ${p.day}`, `Գրանցել է՝ ${await hyName(p.by, db)}`, "Հեռախոսում սպասող տողն այլևս պետք չէ"]),
    url: `/#/payments/${p.id}`,
  });
  return { paymentId: p.id, sent };
}
const writeSettled = (db, { user, customer, amount }, key, paymentId, by) =>
  writeAudit(db, { user, area: "money", action: "money_settled", entity: "refused_money", entityId: key, label: customer.name, amount, after: { customer_id: customer.id, payment_id: paymentId, source: by } });

/** An item that was refused before is recorded from the phone after all: the people who were told hear that it is settled. -> sent */
export async function settleRefusal(db, item, paymentId) {
  const key = itemKey(item);
  if (!paymentId || !(await lineOf(db, "money_refused", key)) || (await settledBy(db, key))) return [];
  await writeSettled(db, item, key, paymentId, "phone");
  return tellPeople(db, await officeIds(db), {
    title: "Չգրանցված գումարն արդեն գրանցվեց",
    body: bullets([`Մենեջեր՝ ${await hyName(item.user.name, db)}`, customerLine(item.customer), `Գումար՝ ${amd(item.amount)}`, "Ձեռքով գրանցել պետք չէ։ Եթե արդեն գրանցել եք այլ գումարով կամ անունով, մերժեք մեկը"]),
    url: `/#/payments/${paymentId}`,
  });
}
