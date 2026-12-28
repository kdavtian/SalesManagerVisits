// Operations control (operations director's console): the numbers and decisions behind the business-process
// review of 2026-10-15. Every section answers: which decision, who takes it, which action follows.
import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { canSetCreditTerms, seesOpsControl, decidesOpsControl, setsFxRate, decidesDeadStock, rolesWhere } from "../../shared/roles.js";
import { creditLimitCounts, creditLimitSuggestions } from "../../orders/creditLimitSuggest.js";
import { legacyBalances } from "../../money/legacyBalances.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { priceRealization, fxStatus, setFxRate, fxReviewDone, deadStock, setStockAction, STOCK_ACTIONS, winback, orderFlow, dataScorecard } from "../opsReports.js";

export const opsControlRouter = Router();
opsControlRouter.use(requireAuth);

export const OPS_VIEW_ROLES = rolesWhere(seesOpsControl);
const requireView = (req, res, next) => (seesOpsControl(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const requireDecide = (req, res, next) => (decidesOpsControl(req.user.role) ? next() : res.status(403).json({ error: "Only the CEO, an operations director or an admin can decide this" }));
opsControlRouter.use(requireView);

export const DEBT_DECISIONS = ["collect", "restructure", "dispute", "legal", "write_off"];

// ---- Legacy balances: old / hard debt, with management's decision per account ----
// A candidate = open debt that is mostly the opening balance, never paid, or whose oldest unpaid invoice is over
// 180 days old. Sorted by debt.
opsControlRouter.get("/legacy-balances", async (_req, res) => res.json(await legacyBalances(pool, yerevanToday())));

opsControlRouter.put("/legacy-balances/:customerId", requireDecide, async (req, res) => {
  const customerId = Number(req.params.customerId);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const decision = req.body?.decision;
  const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : null;
  if (decision === null) {
    await pool.query("DELETE FROM debt_decisions WHERE customer_id = $1", [customerId]);
    return res.status(204).end();
  }
  if (!DEBT_DECISIONS.includes(decision)) return res.status(400).json({ error: `decision must be one of ${DEBT_DECISIONS.join(", ")}` });
  const { rowCount } = await pool.query("SELECT 1 FROM customers WHERE id = $1", [customerId]);
  if (!rowCount) return res.status(404).json({ error: "Customer not found" });
  await pool.query(
    `INSERT INTO debt_decisions (customer_id, decision, note, decided_by, decided_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (customer_id) DO UPDATE SET decision = EXCLUDED.decision, note = EXCLUDED.note, decided_by = EXCLUDED.decided_by, decided_at = now()`,
    [customerId, decision, note || null, req.user.id]
  );
  res.status(204).end();
});

// ---- Credit limits: customers without a limit (unlimited credit) ----
opsControlRouter.get("/credit-limits", async (req, res) => {
  // the count and the list share one rule (orders/creditLimitSuggest.js): Excel stopped, customers without an ERP code are in both
  const [counts, suggestions] = await Promise.all([creditLimitCounts(pool), creditLimitSuggestions(pool)]);
  res.json({ ...counts, suggestions, can_apply: canSetCreditTerms(req.user.role) });
});

// Applies chosen limits, only to customers that still have NONE (never overwrites a limit someone set).
opsControlRouter.post("/credit-limits/apply", async (req, res) => {
  if (!canSetCreditTerms(req.user.role)) return res.status(403).json({ error: "Only the accountant or a director can set credit limits" });
  const items = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!items || !items.length || items.length > 1000) return res.status(400).json({ error: "items must be a list of 1 to 1000 entries" });
  for (const it of items) {
    const limit = Number(it?.limit);
    if (!Number.isInteger(Number(it?.customer_id)) || !Number.isFinite(limit) || limit < 0 || limit >= 1e13) return res.status(400).json({ error: "Every item needs a customer_id and a non-negative limit" });
  }
  const client = await pool.connect();
  let applied = 0;
  try {
    await client.query("BEGIN");
    for (const it of items) {
      const { rowCount } = await client.query("UPDATE customers SET credit_limit_amd = $2 WHERE id = $1 AND credit_limit_amd IS NULL", [Number(it.customer_id), Math.round(Number(it.limit))]);
      if (rowCount) {
        applied++;
        await client.query("INSERT INTO customer_credit_limit_log (customer_id, old_limit, new_limit, changed_by) VALUES ($1, NULL, $2, $3)", [Number(it.customer_id), Math.round(Number(it.limit)), req.user.id]);
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  res.json({ applied, skipped: items.length - applied });
});

// ---- Margin: price realization + USD/AMD review ----

opsControlRouter.get("/margin", async (req, res) => {
  const days = [30, 90, 180].includes(Number(req.query.days)) ? Number(req.query.days) : 90;
  const [realization, fx] = await Promise.all([priceRealization(pool, days), fxStatus(pool)]);
  res.json({ realization, fx, can_set_fx: setsFxRate(req.user.role) });
});

opsControlRouter.post("/fx", async (req, res) => {
  if (!setsFxRate(req.user.role)) return res.status(403).json({ error: "Only the accountant, CEO, an operations director or an admin can set the rate" });
  const rate = Number(req.body?.rate);
  if (!Number.isFinite(rate) || rate < 100 || rate > 2000) return res.status(400).json({ error: "rate must be the AMD price of 1 USD (100 to 2000)" });
  const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 200) : null;
  res.json(await setFxRate(Math.round(rate * 100) / 100, req.user.id, note || null));
});

// "Prices were reviewed at this rate": resets the drift baseline and closes the review tasks.
opsControlRouter.post("/fx/review-done", async (req, res) => {
  const status = await fxReviewDone(req.user.id);
  if (!status) return res.status(409).json({ error: "Set the USD/AMD rate first" });
  res.json(status);
});

// ---- Stock: dead stock and what to do with it ----
opsControlRouter.get("/stock", async (req, res) => res.json({ ...(await deadStock(pool)), can_decide: decidesDeadStock(req.user.role) }));

opsControlRouter.put("/stock/:productId", async (req, res) => {
  if (!decidesDeadStock(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const productId = Number(req.params.productId);
  const { action, note, due_date: dueDate, assignee_id: assigneeId } = req.body ?? {};
  if (!Number.isInteger(productId)) return res.status(400).json({ error: "Invalid product id" });
  if (!STOCK_ACTIONS.includes(action)) return res.status(400).json({ error: `action must be one of ${STOCK_ACTIONS.join(", ")}` });
  if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return res.status(400).json({ error: "due_date must be YYYY-MM-DD" });
  const result = await setStockAction({ productId, action, note: typeof note === "string" ? note.trim().slice(0, 300) : null, dueDate: dueDate || null, assigneeId: Number.isInteger(Number(assigneeId)) ? Number(assigneeId) : null, userId: req.user.id });
  if (!result) return res.status(404).json({ error: "Product not found" });
  res.json(result);
});

// ---- Customers: win-back result ----
opsControlRouter.get("/customers", async (_req, res) => res.json(await winback(pool, 8)));

// ---- Flow: order step timing ----
opsControlRouter.get("/flow", async (req, res) =>
  res.json(await orderFlow(pool, [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30, { limit: Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 40)) }))
);

// ---- Data: scorecard + Excel upload ----
opsControlRouter.get("/data", async (_req, res) => res.json(await dataScorecard(pool)));
