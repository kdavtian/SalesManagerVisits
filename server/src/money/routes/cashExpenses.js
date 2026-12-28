import { Router } from "express";
import { inTransaction, pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { canRecordPayments, seesFinancialExports } from "../../shared/roles.js";
import { writeAudit } from "../../system/auditTrail.js";
import { EXPENSE_RECORDED_SQL, ExpenseError, expenseChoices, recordExpense, unrecordExpense } from "../expenseRecording.js";
import { APP_EXPENSE_IN_EXCEL_SQL, APP_EXPENSE_DAYS_OLD_SQL } from "../expenseWatch.js";

export const cashExpensesRouter = Router();

cashExpensesRouter.use(requireAuth);

const PAGE_SIZE = 100;
// recorded in Cashflow: first taken out there, then changed or deleted (expenseRecording.js)
const LOCKED = { error: "This expense is already recorded in Cashflow: it is taken out there first", code: "recorded" };

// An expense left no trace when it was changed or deleted (audit of 2026-12-28): each step is a line of the audit log, saved with it.
async function audit(db, user, action, before, after) {
  const e = after ?? before;
  const whose = (await db.query("SELECT name FROM users WHERE id = $1", [e.user_id])).rows[0]?.name ?? null;
  const facts = (x) => x && { amount_amd: Number(x.amount_amd), purpose: x.purpose, whose, spent_at: x.created_at };
  await writeAudit(db, { user, area: "money", action, entity: "cash_expense", entityId: e.id, label: [whose, e.purpose].filter(Boolean).join(" · "), amount: e.amount_amd, before: facts(before), after: facts(after) });
}

// A manager sees only their own spend (naturally bounded -- one person's
// field expenses); director/ceo/accountant/admin see everyone's, which
// grows without bound over the org's lifetime -- same LIMIT n+1/has_more
// convention as GET /api/orders (improvement list 7.3). The frontend's own
// search/date filter still works against whatever's been loaded so far,
// same as views/orders.js's own "load more" list.
cashExpensesRouter.get("/", async (req, res) => {
  const params = [];
  let where = "";
  if (!seesFinancialExports(req.user.role)) {
    params.push(req.user.id);
    where = `WHERE ce.user_id = $${params.length}`;
  }
  if (req.query.recorded === "no") where = `${where ? `${where} AND` : "WHERE"} NOT ${EXPENSE_RECORDED_SQL}`;
  const offsetNum = Math.max(0, Number(req.query.offset) || 0);
  params.push(PAGE_SIZE + 1, offsetNum);
  const { rows } = await pool.query(
    `SELECT ce.*, u.name AS user_name, ${APP_EXPENSE_IN_EXCEL_SQL} AS in_excel, ${APP_EXPENSE_DAYS_OLD_SQL}::int AS days_old,
            ${EXPENSE_RECORDED_SQL} AS recorded, da.name AS recorded_desk, dk.name AS category, dk.name_hy AS category_hy, rb.name AS recorded_by_name
     FROM cash_expenses ce
     JOIN users u ON u.id = ce.user_id
     LEFT JOIN cash_entries de ON de.id = ce.cash_entry_id LEFT JOIN cash_accounts da ON da.id = de.account_id LEFT JOIN cash_categories dk ON dk.id = de.category_id
     LEFT JOIN users rb ON rb.id = ce.recorded_by
     ${where}
     ORDER BY ce.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ rows: rows.slice(0, PAGE_SIZE), has_more: rows.length > PAGE_SIZE });
});

cashExpensesRouter.post("/", async (req, res) => {
  const amount = Number(req.body?.amount_amd);
  const purpose = (req.body?.purpose ?? "").trim();
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "amount_amd must be a positive number" });
  }
  if (!purpose) {
    return res.status(400).json({ error: "purpose is required" });
  }
  const row = await inTransaction(async (db) => {
    const { rows } = await db.query(`INSERT INTO cash_expenses (user_id, amount_amd, purpose) VALUES ($1, $2, $3) RETURNING *`, [req.user.id, amount, purpose]);
    await audit(db, req.user, "create", null, rows[0]);
    return rows[0];
  });
  res.status(201).json(row);
});

// Editable/deletable by the rep who logged it, or admin -- not by a
// director/ceo/accountant just because they can see it; they consume this
// as a report, they don't get to alter someone else's expense record.
async function canModify(req, res, next) {
  const { rows } = await pool.query("SELECT user_id FROM cash_expenses WHERE id = $1", [req.params.id]);
  const expense = rows[0];
  if (!expense) return res.status(404).json({ error: "Expense not found" });
  if (expense.user_id !== req.user.id && req.user.role !== "admin") {
    return res.status(403).json({ error: "Not allowed" });
  }
  next();
}

cashExpensesRouter.patch("/:id", canModify, async (req, res) => {
  const updates = [];
  const params = [];
  if (req.body?.amount_amd !== undefined) {
    const amount = Number(req.body.amount_amd);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "amount_amd must be a positive number" });
    }
    params.push(amount);
    updates.push(`amount_amd = $${params.length}`);
  }
  if (req.body?.purpose !== undefined) {
    const purpose = String(req.body.purpose).trim();
    if (!purpose) return res.status(400).json({ error: "purpose cannot be empty" });
    params.push(purpose);
    updates.push(`purpose = $${params.length}`);
  }
  if (!updates.length) {
    return res.status(400).json({ error: "amount_amd or purpose is required" });
  }
  updates.push("updated_at = now()");
  params.push(req.params.id);
  const row = await inTransaction(async (db) => {
    const { rows: [before] } = await db.query("SELECT * FROM cash_expenses WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!before) return null;
    if (before.cash_entry_id) return LOCKED;
    const { rows } = await db.query(`UPDATE cash_expenses SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`, params);
    await audit(db, req.user, "update", before, rows[0]);
    return rows[0];
  });
  if (!row) return res.status(404).json({ error: "Expense not found" });
  if (row === LOCKED) return res.status(409).json(LOCKED);
  res.json(row);
});

cashExpensesRouter.delete("/:id", canModify, async (req, res) => {
  const locked = await inTransaction(async (db) => {
    const { rows: [now] } = await db.query("SELECT cash_entry_id FROM cash_expenses WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (now?.cash_entry_id) return true;
    const { rows: [before] } = await db.query("DELETE FROM cash_expenses WHERE id = $1 RETURNING *", [req.params.id]);
    if (before) await audit(db, req.user, "delete", before, null);
    return false;
  });
  if (locked) return res.status(409).json(LOCKED);
  res.status(204).end();
});

// ---- Record in Cashflow / take out (expenseRecording.js): accountant, CEO, admin ----
const mayRecord = (req, res, next) => (canRecordPayments(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const idOf = (req) => (/^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : 0);
async function answer(res, work) {
  try {
    res.json(await work());
  } catch (err) {
    if (err instanceof ExpenseError) return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
    if (err.code === "23505") return res.status(409).json({ error: "This row is no longer free: look again", code: "row_taken" }); // two expenses, one row, one moment
    throw err;
  }
}
cashExpensesRouter.get("/:id/record", mayRecord, (req, res) =>
  answer(res, async () => {
    // read inside a transaction that is always taken back: a desk made only to name it is not kept
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      return await expenseChoices(client, idOf(req));
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  })
);
// Body { amount: the sum on the screen, category_id, desk_id? } and, as the answer to code "held", { answer: 'add_row' | 'in_cashflow', row_id }
cashExpensesRouter.post("/:id/record", mayRecord, (req, res) => {
  const b = req.body ?? {};
  return answer(res, () => inTransaction((db) => recordExpense(db, { id: idOf(req), user: req.user, amount: b.amount ?? null, categoryId: b.category_id, deskId: b.desk_id ?? null, answer: b.answer ?? null, rowId: b.row_id ?? null })));
});
// Body { reason, amount: what the warning showed }
cashExpensesRouter.post("/:id/unrecord", mayRecord, (req, res) =>
  answer(res, () => inTransaction((db) => unrecordExpense(db, { id: idOf(req), user: req.user, reason: req.body?.reason, amount: req.body?.amount ?? null })))
);
