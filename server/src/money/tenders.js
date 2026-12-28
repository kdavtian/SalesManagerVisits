// Tender deposits (owner, 2026-12-27; migration 276): each tender's money paid, returned and still to get back. The money is Cashflow rows with
// tender_id: "Tender deposits" (internal: neither income nor expense), "Lost tender deposit" and "Bank guarantee fee" (expenses).
// Routes: routes/tenders.js. The reminder job is tender-late (jobs/index.js).
import { pool } from "../db/pool.js";
import { notifyUser } from "../shared/notifications.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { isWarehouseWorkingTime } from "../orders/stalePackedReminder.js";
import { insertEntry, logEntry, rowOf } from "./cashEntryStore.js";

export const DEPOSITS = "tender deposits";
const LOST = "lost tender deposit";
const FEE = "bank guarantee fee";
export const LOST_DAYS = 7; // a lost tender gives the deposit back within 7 days
const ADMIN_AFTER_DAYS = 7;

export class TenderError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
const fail = (code, message, status) => {
  throw new TenderError(code, message, status);
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const text = (v, max) => String(v ?? "").trim().slice(0, max) || null;
const isDay = (v) => DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && addDays(v, 0) === v; // 31 February is no day
const dayOr = (v, fallback) => (v == null || v === "" ? fallback : isDay(v) ? v : fail("date", "Choose the date"));
const amountOf = (v) => {
  const n = Math.round(Number(v));
  return n > 0 && n <= 1e12 ? n : fail("amount", "Enter the amount");
};

const LIST_SQL = `
  SELECT t.id, t.code, t.holder, t.status, t.due_date::text AS due_date, t.guarantee_amd::float8 AS guarantee_amd, t.guarantee_until::text AS guarantee_until, t.note,
         COALESCE(m.paid, 0)::float8 AS paid_amd, COALESCE(m.back, 0)::float8 AS returned_amd, ROUND(COALESCE(m.paid - m.back - m.lost, 0))::float8 AS owed_amd,
         COALESCE(m.lost, 0)::float8 AS lost_amd, COALESCE(m.n, 0)::int AS n, COALESCE(m.kept, false) AS kept
    FROM tenders t LEFT JOIN (
      -- a deposit that is not coming back leaves this category by a plus row beside its expense row (tender_kept): it is not "returned"
      SELECT e.tender_id, count(*) AS n, bool_or(e.tender_kept) AS kept,
             COALESCE(-SUM(e.amount_amd) FILTER (WHERE lower(c.name) = '${DEPOSITS}' AND e.amount < 0), 0) AS paid,
             COALESCE(SUM(e.amount_amd) FILTER (WHERE lower(c.name) = '${DEPOSITS}' AND e.amount > 0), 0) - COALESCE(-SUM(e.amount_amd) FILTER (WHERE lower(c.name) = '${LOST}'), 0) AS back,
             COALESCE(-SUM(e.amount_amd) FILTER (WHERE lower(c.name) = '${LOST}'), 0) AS lost
        FROM cash_entries e JOIN cash_categories c ON c.id = e.category_id WHERE e.tender_id IS NOT NULL GROUP BY e.tender_id
    ) m ON m.tender_id = t.id`;

/** Every tender with its sums; the ones with money still to get back first, by due date. */
export async function listTenders(db = pool) {
  const { rows } = await db.query(`${LIST_SQL} ORDER BY (ROUND(COALESCE(m.paid - m.back - m.lost, 0)) > 0) DESC, t.due_date NULLS LAST, t.id DESC LIMIT 500`);
  return { tenders: rows, owed_amd: rows.reduce((n, r) => n + Math.max(0, r.owed_amd), 0) };
}

export async function tenderOf(id, db = pool) {
  const { rows: [t] } = await db.query(`${LIST_SQL} WHERE t.id = $1`, [id]);
  if (!t) return null;
  const { rows } = await db.query(
    `SELECT e.id, e.entry_date::text AS date, e.amount::float8 AS amount, e.currency, c.name AS category, a.name AS account
       FROM cash_entries e LEFT JOIN cash_categories c ON c.id = e.category_id LEFT JOIN cash_accounts a ON a.id = e.account_id
      WHERE e.tender_id = $1 ORDER BY e.entry_date, e.id`,
    [id]
  );
  return { ...t, rows };
}

async function categoryId(db, name) {
  const { rows: [c] } = await db.query("SELECT id FROM cash_categories WHERE lower(name) = $1", [name]);
  return c?.id ?? fail("category", `The category "${name}" is missing`, 409);
}

// One Cashflow row of a tender. The same client_ref sent again returns the row it made.
async function row(db, tender, { category, signed, accountId, date, ref, kept = false }, userId) {
  if (ref) {
    const { rows: [had] } = await db.query("SELECT id FROM cash_entries WHERE client_ref = $1", [ref]);
    if (had) return had.id;
  }
  if (!kept && !(await db.query("SELECT 1 FROM cash_accounts WHERE id = $1", [Number(accountId) || 0])).rowCount) fail("account", "Choose the account");
  const id = await insertEntry(db, {
    entry_date: date, amount: signed, currency: "AMD", amount_amd: signed, category_id: await categoryId(db, category), account_id: kept ? null : Number(accountId),
    ref: tender.code.slice(0, 100), info: [tender.code, tender.holder].filter(Boolean).join(" · ").slice(0, 300),
  }, userId);
  await db.query("UPDATE cash_entries SET tender_id = $2, client_ref = $3, tender_kept = $4 WHERE id = $1", [id, tender.id, ref || null, kept]);
  return id;
}

async function lockTender(db, id) {
  const { rows: [t] } = await db.query("SELECT * FROM tenders WHERE id = $1 FOR UPDATE", [Number(id) || 0]);
  return t ?? fail("not_found", "Tender not found", 404);
}

/** pay | return | kept | kept_undo | guarantee | guarantee_off on a tender, inside the caller's transaction. */
export async function moveMoney(db, tenderId, b, userId, today = yerevanToday()) {
  const t = await lockTender(db, tenderId);
  const ref = text(b.client_ref, 80);
  // sent again after a lost answer: already done
  if (ref && (await db.query("SELECT 1 FROM cash_entries WHERE client_ref = $1", [ref])).rowCount) return t.id;
  const date = dayOr(b.date, today);
  if (b.action === "pay") {
    await row(db, t, { category: DEPOSITS, signed: -amountOf(b.amount), accountId: b.account_id, date, ref }, userId);
  } else if (b.action === "return" || b.action === "kept") {
    const { owed_amd: owed } = await tenderOf(t.id, db);
    const amount = b.action === "kept" ? Math.round(owed) : amountOf(b.amount);
    if (!(owed > 0) || amount > Math.round(owed)) fail("too_much", "More than is still to get back", 409);
    if (b.action === "return") {
      await row(db, t, { category: DEPOSITS, signed: amount, accountId: b.account_id, date, ref }, userId);
    } else {
      // the customer keeps it: the money leaves "to get back" and becomes an expense. No account: nothing moved in a bank or a cash box
      await row(db, t, { category: DEPOSITS, signed: amount, date, ref, kept: true }, userId);
      await row(db, t, { category: LOST, signed: -amount, date, kept: true }, userId);
    }
  } else if (b.action === "kept_undo") {
    const { rows } = await db.query("SELECT id FROM cash_entries WHERE tender_id = $1 AND tender_kept", [t.id]);
    for (const { id } of rows) await logEntry(db, id, "delete", userId, { before: await rowOf(db, id), note: `Tender ${t.code}` });
    await db.query("DELETE FROM cash_entries WHERE tender_id = $1 AND tender_kept", [t.id]);
  } else if (b.action === "guarantee") {
    await db.query("UPDATE tenders SET guarantee_amd = $2, guarantee_until = $3, updated_at = now() WHERE id = $1", [t.id, amountOf(b.amount), dayOr(b.until, null)]);
    if (Number(b.fee) > 0) await row(db, t, { category: FEE, signed: -amountOf(b.fee), accountId: b.account_id, date, ref }, userId);
  } else if (b.action === "guarantee_off") {
    await db.query("UPDATE tenders SET guarantee_amd = NULL, guarantee_until = NULL, updated_at = now() WHERE id = $1", [t.id]);
  } else fail("action", "Unknown action");
  return t.id;
}

const cleanStatus = (s) => (["waiting", "won", "lost"].includes(s) ? s : fail("status", "Unknown status"));

/** A new tender, with its first money when given ({ money: { action, ... } }). */
export async function createTender(db, b, userId) {
  const code = text(b.code, 80) ?? fail("code", "Enter the tender ID");
  const ref = text(b.money?.client_ref, 80);
  const { rows: [t] } = await db.query(
    "INSERT INTO tenders (code, holder, due_date, created_by, client_ref) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id",
    [code, text(b.holder, 120), dayOr(b.due_date, null), userId, ref]
  );
  if (!t) {
    // the same tap sent again (also while the first one was still being saved): the tender it made
    const { rows: [had] } = ref ? await db.query("SELECT id FROM tenders WHERE client_ref = $1", [ref]) : { rows: [] };
    if (had) return had.id;
    fail("exists", "This tender is already in the list", 409);
  }
  if (b.money) await moveMoney(db, t.id, b.money, userId);
  return t.id;
}

export async function updateTender(db, id, b, today = yerevanToday()) {
  const t = await lockTender(db, id);
  const status = b.status === undefined ? t.status : cleanStatus(b.status);
  let due = b.due_date === undefined ? undefined : dayOr(b.due_date, null);
  // lost: the money is due within 7 days, unless a date was given
  if (b.status !== undefined && status !== t.status && status === "lost" && !due) due = addDays(today, LOST_DAYS);
  if (b.status !== undefined && status !== t.status && status === "won" && !due) fail("due_needed", "Choose when the deposit comes back");
  const code = b.code === undefined ? t.code : text(b.code, 80) ?? fail("code", "Enter the tender ID");
  try {
    await db.query(
      `UPDATE tenders SET code = $2, holder = $3, status = $4, due_date = ${due === undefined ? "due_date" : "$6::date"}, note = $5, updated_at = now() WHERE id = $1`,
      [t.id, code, b.holder === undefined ? t.holder : text(b.holder, 120), status, b.note === undefined ? t.note : text(b.note, 500), ...(due === undefined ? [] : [due])]
    );
  } catch (err) {
    if (err.code === "23505") fail("exists", "This tender is already in the list", 409);
    throw err;
  }
}

/** An existing Cashflow row (typed as "Office", or from the bank) becomes this tender's deposit or its return. */
export async function linkRow(db, entryId, tenderId, userId) {
  const t = await lockTender(db, tenderId);
  const before = await rowOf(db, Number(entryId) || 0, { lock: true });
  if (!before) fail("not_found", "Not found", 404);
  if (before.currency !== "AMD" || before.tender_kept) fail("fixed_row", "This row cannot be moved to a tender", 409);
  await db.query("UPDATE cash_entries SET category_id = $2, tender_id = $3, updated_at = now() WHERE id = $1", [before.id, await categoryId(db, DEPOSITS), t.id]);
  await logEntry(db, before.id, "update", userId, { before, after: await rowOf(db, before.id), note: `Tender ${t.code}` });
}

export async function deleteTender(db, id) {
  const t = await lockTender(db, id);
  if ((await db.query("SELECT 1 FROM cash_entries WHERE tender_id = $1 LIMIT 1", [t.id])).rowCount) fail("has_rows", "This tender has payments: it stays", 409);
  await db.query("DELETE FROM tenders WHERE id = $1", [t.id]);
}

// ---- reminders ---------------------------------------------------------------------------------------------------------------------------
const dmy = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

/** Past its date and still not back: a task for the accountant; 7 days later one for the admin. Once per date. Returns the tasks made. */
export async function checkLateTenders(now = new Date(), { db = pool, force = false } = {}) {
  if (!force && !isWarehouseWorkingTime(now)) return 0;
  const today = yerevanToday(now);
  const { tenders } = await listTenders(db);
  let made = 0;
  for (const t of tenders.filter((x) => x.owed_amd > 0 && x.due_date && x.due_date < today)) {
    for (const [col, from, roles] of [["late_task_for", t.due_date, ["accountant"]], ["late_admin_for", addDays(t.due_date, ADMIN_AFTER_DAYS), ["admin"]]]) {
      if (from >= today) continue;
      const client = await db.connect();
      const told = [];
      const title = `Տենդերի գումարը չի վերադարձվել՝ ${t.code}`.slice(0, 120);
      const body = `${[t.holder, `${Math.round(t.owed_amd).toLocaleString("en-US")} դր`, `ժամկետը՝ ${dmy(t.due_date)}`].filter(Boolean).join(" · ")}`;
      try {
        await client.query("BEGIN");
        const claim = await client.query(`UPDATE tenders SET ${col} = due_date WHERE id = $1 AND due_date = $2::date AND ${col} IS DISTINCT FROM due_date`, [t.id, t.due_date]);
        if (claim.rowCount) {
          const users = async (list) => (await client.query("SELECT id FROM users WHERE role = ANY($1) AND status = 'active' ORDER BY id", [list])).rows;
          let people = await users(roles);
          if (!people.length) people = await users(["admin"]);
          for (const u of people) {
            const { rows: [task] } = await client.query(
              "INSERT INTO tasks (title, creator_id, assignee_id, due_date, auto_kind) VALUES ($1, $2, $2, $3::date, 'tender_late') RETURNING id",
              [title, u.id, today]
            );
            await client.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, 0)", [task.id, body.slice(0, 300)]);
            told.push([u.id, task.id]);
          }
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        told.length = 0;
        console.error(`Late tender ${t.id} failed:`, err.message);
      } finally {
        client.release();
      }
      made += told.length;
      for (const [userId, taskId] of told) {
        notifyUser(userId, "task_assigned", { title: `Նոր առաջադրանք՝ ${title}`.slice(0, 120), body, url: `/#/tasks?open=${taskId}` }).catch((err) => console.error("Late tender notification failed:", err.message));
      }
    }
  }
  return made;
}
