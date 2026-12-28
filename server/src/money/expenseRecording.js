// A person's cash expense recorded in Cashflow, and taken out again (docs/money-plan.md M4; owner, 2026-12-28). The same people and the same
// buttons as for a payment (paymentRecording.js: accountant, CEO, admin, any time). The row is money out, in the category the accountant
// chooses, from the desk of whoever paid -- or from another desk, when that desk gave the money back. Recorded, the expense itself is not
// changed or deleted any more: first it is taken out of Cashflow, with a reason. Every step is a line of the audit log.
import { writeAudit } from "../system/auditTrail.js";
import { afterExcelStopSql } from "../erp/excelStopped.js";
import { changeIn, logEntry, rowOf } from "./cashEntryStore.js";

export const EXPENSE_MATCH_DAYS = 5;
const DAY = "((ce.created_at AT TIME ZONE 'Asia/Yerevan')::date)";
/** The old Excel holds expense ce: a row of the same sum within 5 days. Never for one made after the Excel stopped. */
const EXCEL_HAS_SQL = `(NOT ${afterExcelStopSql("ce.created_at")} AND EXISTS (
  SELECT 1 FROM cash_entries x JOIN cash_categories k ON k.id = x.category_id
   WHERE x.origin = 'excel' AND k.kind = 'expense' AND ABS(x.amount_amd + ce.amount_amd) <= 1 AND x.entry_date BETWEEN ${DAY} - ${EXPENSE_MATCH_DAYS} AND ${DAY} + ${EXPENSE_MATCH_DAYS}))`;
export const EXPENSE_RECORDED_SQL = `(ce.cash_entry_id IS NOT NULL OR ${EXCEL_HAS_SQL})`;

export class ExpenseError extends Error {
  constructor(status, message, code, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

async function lockExpense(db, id) {
  const { rows: [e] } = await db.query(
    `SELECT ce.*, u.name AS user_name, to_char(${DAY}, 'YYYY-MM-DD') AS day FROM cash_expenses ce JOIN users u ON u.id = ce.user_id WHERE ce.id = $1 FOR UPDATE OF ce`,
    [id]
  );
  if (!e) throw new ExpenseError(404, "Expense not found", "gone");
  return e;
}

// Rows typed in the app for the same sum around the day, tied to nothing: the same money may be in Cashflow already.
const NEAR_SQL = `
  SELECT x.id, to_char(x.entry_date, 'YYYY-MM-DD') AS date, (-x.amount_amd)::float8 AS amount, x.info, a.name AS account, k.name AS category
    FROM cash_entries x JOIN cash_categories k ON k.id = x.category_id AND k.kind = 'expense' LEFT JOIN cash_accounts a ON a.id = x.account_id
   WHERE x.origin = 'manual' AND x.currency = 'AMD' AND round(x.amount_amd) = -round($1::numeric) AND x.entry_date BETWEEN $2::date - ${EXPENSE_MATCH_DAYS} AND $2::date + ${EXPENSE_MATCH_DAYS}
     AND NOT EXISTS (SELECT 1 FROM cash_expenses o WHERE o.cash_entry_id = x.id) AND NOT EXISTS (SELECT 1 FROM purchase_costs pc WHERE pc.cash_entry_id = x.id)
   ORDER BY x.entry_date, x.id`;

const auditLine = (e, user, action, extra) =>
  ({ user, area: "money", action, entity: "cash_expense", entityId: e.id, label: `${e.user_name} · ${e.purpose}`, amount: e.amount_amd, ...extra });

/** Inside a transaction: the choices for the "Record" sheet. The desk of whoever paid is made when they have none: roll back after reading. */
export async function expenseChoices(db, id) {
  const e = await lockExpense(db, id);
  const { rows: [own] } = await db.query("SELECT cash_desk_of($1) AS id", [e.user_id]);
  const { rows: [d] } = await db.query("SELECT id, name FROM cash_accounts WHERE id = $1", [own.id]);
  const [{ rows: desks }, { rows: categories }, { rows: [last] }] = await Promise.all([
    db.query("SELECT id, name FROM cash_accounts WHERE kind = 'cash' AND active AND id <> $1 ORDER BY sort_order, lower(name)", [d?.id ?? 0]),
    db.query(
      `SELECT c.id, c.name, c.name_hy, g.name AS group_name, g.name_hy AS group_name_hy FROM cash_categories c LEFT JOIN cash_categories g ON g.id = c.parent_id
        WHERE c.kind = 'expense' AND c.active AND NOT c.is_group AND lower(c.name) NOT IN ('lost tender deposit', 'bank guarantee fee') ORDER BY g.sort_order NULLS LAST, g.name, c.sort_order, c.name`
    ),
    // the category the same words got last time
    db.query(
      `SELECT x.category_id FROM cash_expenses o JOIN cash_entries x ON x.id = o.cash_entry_id WHERE lower(btrim(o.purpose)) = lower(btrim($1)) ORDER BY o.recorded_at DESC LIMIT 1`,
      [e.purpose]
    ),
  ]);
  // "own": found by the person, not by a number: a desk made only for this answer does not exist yet when the answer is read
  return { own_desk: d?.name ?? null, desks, categories, category_id: last?.category_id ?? null };
}

/**
 * Inside a transaction. deskId null = the desk of whoever paid. A row of the same sum typed by hand nearby: nothing is saved and the error
 * (409 "held") carries the rows; the answer comes with the next call: 'add_row', or 'in_cashflow' + rowId.
 */
export async function recordExpense(db, { id, user, categoryId, deskId = null, answer = null, rowId = null }) {
  const e = await lockExpense(db, id);
  if (e.cash_entry_id) throw new ExpenseError(409, "This expense is already recorded", "recorded");
  const { rows: [s] } = await db.query(`SELECT excel_stopped_at IS NOT NULL AS stopped FROM app_settings WHERE id = 1`);
  if (!s?.stopped) throw new ExpenseError(409, "The Excel is still in charge: it records the expenses", "excel_live");
  const { rows: [x] } = await db.query(`SELECT ${EXCEL_HAS_SQL} AS held FROM cash_expenses ce WHERE ce.id = $1`, [e.id]);
  if (x.held) throw new ExpenseError(409, "The Excel already holds this expense", "in_excel");
  const { rows: near } = await db.query(NEAR_SQL, [e.amount_amd, e.day]);
  let entryId;
  const made = answer !== "in_cashflow";
  if (!made) {
    entryId = near.find((r) => r.id === Number(rowId))?.id;
    if (!entryId) throw new ExpenseError(409, "This row is no longer free: look again", "changed");
    // locked, then looked at again: two expenses never take one row (the unique index would refuse the second one too)
    const before = await rowOf(db, entryId, { lock: true });
    if (!before || before.expense_id) throw new ExpenseError(409, "This row is no longer free: look again", "changed");
    await db.query("UPDATE cash_expenses SET cash_entry_id = $2, row_made = false, recorded_by = $3, recorded_at = now() WHERE id = $1", [e.id, entryId, user.id]);
    await logEntry(db, entryId, "update", user.id, { before, after: await rowOf(db, entryId), note: `Holds app expense ${e.id}` });
  } else {
    if (near.length && answer !== "add_row") throw new ExpenseError(409, "Cashflow has a row of the same sum around that day", "held", { rows: near });
    const { rows: [cat] } = await db.query("SELECT id FROM cash_categories WHERE id = $1 AND kind = 'expense' AND active AND NOT is_group", [Number.isInteger(Number(categoryId)) ? Number(categoryId) : 0]);
    if (!cat) throw new ExpenseError(400, "Choose what kind of expense it is", "category");
    const { rows: [desk] } = deskId
      ? await db.query("SELECT id FROM cash_accounts WHERE id = $1 AND kind = 'cash' AND active", [Number.isInteger(Number(deskId)) ? Number(deskId) : 0])
      : await db.query("SELECT cash_desk_of($1) AS id", [e.user_id]);
    if (!desk?.id) throw new ExpenseError(400, "Choose the cash desk", "desk");
    const { rows: [row] } = await db.query(
      `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, info, origin, created_by) VALUES ($1, $2, 'AMD', $2, $3, $4, $5, 'app', $6) RETURNING id`,
      [e.day, -Number(e.amount_amd), cat.id, desk.id, `${e.purpose} · ${e.user_name}`.slice(0, 300), user.id]
    );
    entryId = row.id;
    await db.query("UPDATE cash_expenses SET cash_entry_id = $2, row_made = true, recorded_by = $3, recorded_at = now() WHERE id = $1", [e.id, entryId, user.id]);
    await logEntry(db, entryId, "create", user.id, { after: await rowOf(db, entryId), note: `From app expense ${e.id}` });
  }
  const { rows: [now] } = await db.query("SELECT a.name AS desk, k.name AS category FROM cash_entries x LEFT JOIN cash_accounts a ON a.id = x.account_id LEFT JOIN cash_categories k ON k.id = x.category_id WHERE x.id = $1", [entryId]);
  await writeAudit(db, auditLine(e, user, "record", { after: now }));
  return now;
}

/** Inside a transaction. The row the app made goes, one typed by hand stays and is only untied. `amount`: what the warning showed. */
export async function unrecordExpense(db, { id, user = null, reason, amount = null }) {
  const why = String(reason ?? "").trim().slice(0, 300);
  if (why.length < 3) throw new ExpenseError(400, "Write why it is taken out of Cashflow", "reason_required");
  const e = await lockExpense(db, id);
  if (!e.cash_entry_id) throw new ExpenseError(409, "This expense is not recorded in Cashflow", "not_recorded");
  if (amount !== null && Math.round(Number(amount)) !== Math.round(Number(e.amount_amd))) throw new ExpenseError(409, "The amount changed meanwhile: look again", "changed");
  const before = await rowOf(db, e.cash_entry_id, { lock: true });
  const { rows: [was] } = await db.query("SELECT a.name AS desk, k.name AS category FROM cash_entries x LEFT JOIN cash_accounts a ON a.id = x.account_id LEFT JOIN cash_categories k ON k.id = x.category_id WHERE x.id = $1", [e.cash_entry_id]);
  await db.query("UPDATE cash_expenses SET cash_entry_id = NULL, row_made = NULL, recorded_by = NULL, recorded_at = NULL WHERE id = $1", [e.id]);
  const note = `App expense ${e.id} taken out of Cashflow: ${why}`.slice(0, 300);
  if (e.row_made) await changeIn(db, e.cash_entry_id, "delete", null, user?.id ?? null, "delete", note);
  else await logEntry(db, e.cash_entry_id, "update", user?.id ?? null, { before, after: await rowOf(db, e.cash_entry_id), note });
  await writeAudit(db, auditLine(e, user, "unrecord", { before: was, reason: why }));
  return was;
}
