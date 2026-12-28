import { Router } from "express";
import { inTransaction, pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesFinancialExports } from "../../shared/roles.js";
import { writeAudit } from "../../system/auditTrail.js";
import { APP_EXPENSE_IN_EXCEL_SQL, APP_EXPENSE_DAYS_OLD_SQL } from "../expenseWatch.js";

export const cashExpensesRouter = Router();

cashExpensesRouter.use(requireAuth);

const PAGE_SIZE = 100;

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
  const offsetNum = Math.max(0, Number(req.query.offset) || 0);
  params.push(PAGE_SIZE + 1, offsetNum);
  const { rows } = await pool.query(
    `SELECT ce.*, u.name AS user_name, ${APP_EXPENSE_IN_EXCEL_SQL} AS in_excel, ${APP_EXPENSE_DAYS_OLD_SQL}::int AS days_old
     FROM cash_expenses ce
     JOIN users u ON u.id = ce.user_id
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
    const { rows } = await db.query(`UPDATE cash_expenses SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`, params);
    await audit(db, req.user, "update", before, rows[0]);
    return rows[0];
  });
  if (!row) return res.status(404).json({ error: "Expense not found" });
  res.json(row);
});

cashExpensesRouter.delete("/:id", canModify, async (req, res) => {
  await inTransaction(async (db) => {
    const { rows: [before] } = await db.query("DELETE FROM cash_expenses WHERE id = $1 RETURNING *", [req.params.id]);
    if (before) await audit(db, req.user, "delete", before, null);
  });
  res.status(204).end();
});
