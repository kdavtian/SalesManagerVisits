// Cashflow module (owner, 2026-10-23): read the ledger (accounts, categories, entries, summary) and refresh it from an Excel workbook.
// The bot's own push is POST /api/erp-sync/cashflow-ledger (routes/erpSync.js); both land in ../cashflow.js applyCashLedger.
import { categoryNames } from "../cashCategoryNames.js";
import { exactIdOrAmountSql } from "../../shared/searchQuery.js";
import { syncExcelBalance } from "../excelBalanceHandoffs.js";
import { Router } from "express";
import { notifyApproversOf, notifyDecisionOf } from "../../system/requests/notify.js";
import { cleanReason } from "../../system/requests/rules.js";
import multer from "multer";
import { pool, runLongWork } from "../../db/pool.js";
import { excelStopped, refuseWhileExcelStopped } from "../../erp/excelStopped.js";
import { requireAuth } from "../../middleware/auth.js";
import { canSeeCashflow, canEditCashflow, isCashflowManagement, canManageCashCategories, CASH_EDIT_WINDOW_DAYS } from "../../shared/roles.js";
import { readCashWorkbook, applyCashLedger, cleanEntry } from "../cashflow.js";
import { refreshBooksTrack } from "../payments2/books.js";
import { afterLedgerIncome, afterLedgerChange } from "../ledgerIncome.js";
import { refuseWhenSwitchedOff } from "../../erp/excelSwitches.js";
import { bankRouter } from "./bankStatements.js";
import { tendersRouter } from "./tenders.js";
import { listTenders } from "../tenders.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { excelTwins, excelHasSame, markTwinChecked, paymentTwinOf, paymentTwinRefusal } from "../cashTwins.js";
import { changeRight, insertEntry, logEntry, rowOf, isPaymentRow, FROM_PAYMENT_REFUSAL, CashRowRefused } from "../cashEntryStore.js";
// plan step C6: a Goods & import expense linked to the purchase cost it paid (rules: purchaseCashLinkRules.js, SQL: purchaseCashLink.js)
import { addCashWithCost, categoryChangeRefusal, changeCash, changeCashIn, linkMeta, linkOfEntry, purchasesToLink, runLinkTx } from "../purchaseCashLink.js";
import { mayLink } from "../purchaseCashLinkRules.js";
import { paymentChecks, decidePaymentCheck, PaymentCheckError } from "../paymentCashRow.js";
import { PurchaseCostError } from "../../products/purchaseCosts.js";

export const cashflowRouter = Router();
cashflowRouter.use(requireAuth);
cashflowRouter.use((req, res, next) => (canSeeCashflow(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Bank statements (phase 3): upload, reconcile with the ledger.
cashflowRouter.use("/bank", bankRouter);
cashflowRouter.use("/tenders", tendersRouter);

// Accounts with their balance (as of `asOf`, default today) in their own currencies, the categories, and the last refresh.
cashflowRouter.get("/meta", async (req, res) => {
  const asOf = DATE.test(String(req.query.as_of ?? "")) ? req.query.as_of : yerevanToday();
  const [{ rows: accounts }, { rows: categories }, { rows: [sync] }, { rows: [range] }, { rows: [rate] }, { rows: noRate }, twins] = await Promise.all([
    pool.query(
      `SELECT a.id, a.name, a.kind, a.active, a.sort_order,
              COALESCE(json_agg(json_build_object('currency', b.currency, 'balance', b.balance, 'amd', b.amd) ORDER BY b.currency) FILTER (WHERE b.currency IS NOT NULL), '[]') AS balances
       FROM cash_accounts a
       LEFT JOIN (SELECT account_id, currency, SUM(amount)::float8 AS balance, SUM(amount_amd)::float8 AS amd FROM cash_entries WHERE entry_date <= $1 GROUP BY account_id, currency) b ON b.account_id = a.id
       GROUP BY a.id ORDER BY a.sort_order, a.name`,
      [asOf]
    ),
    pool.query(
      `SELECT c.id, c.name, c.name_hy, c.kind, c.sort_order, c.parent_id, c.is_group, c.direction, c.section, c.note, c.active,
              (SELECT count(*)::int FROM cash_entries e WHERE e.category_id = c.id) AS n
         FROM cash_categories c ORDER BY c.sort_order, c.name`
    ),
    pool.query("SELECT at, via, rows_in, rows_skipped, rows_rate_filled, rows_no_rate, file_name FROM cash_syncs ORDER BY at DESC LIMIT 1"),
    pool.query("SELECT MIN(entry_date)::text AS first, MAX(entry_date)::text AS last, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE origin = 'excel')::int AS excel_rows FROM cash_entries"),
    pool.query("SELECT fx_rate::float8 AS rate FROM cash_entries WHERE currency = 'USD' AND fx_rate IS NOT NULL AND NOT fx_estimated ORDER BY entry_date DESC, id DESC LIMIT 1"),
    // dollar rows of the Excel sheet with no rate anywhere (plan 0.9): counted as 0 AMD until the accountant types the rate; the Excel row numbers
    pool.query("SELECT excel_row, COUNT(*) OVER ()::int AS total FROM cash_entries WHERE fx_missing ORDER BY excel_row NULLS LAST, id LIMIT 10"),
    excelTwins(),
  ]);
  const management = isCashflowManagement(req.user.role);
  const { rows: [pending] } = await pool.query("SELECT COUNT(*)::int AS n FROM cash_entry_requests WHERE status = 'pending'" + (management ? "" : " AND requested_by = $1"), management ? [] : [req.user.id]);
  // "For purchase" (C6): the categories that pay purchase costs, the kind each starts with, and whether this person may link at all
  const purchaseLink = { ...(await linkMeta()), can_link: mayLink(req.user.role) };
  res.json({
    as_of: asOf, accounts, categories, category_names: await categoryNames(), last_sync: sync ?? null, range, usd_rate: rate?.rate ?? null,
    excel_twins: twins,
    no_rate: { n: noRate[0]?.total ?? 0, excel_rows: noRate.map((r) => r.excel_row).filter((x) => x != null) }, can_edit: canEditCashflow(req.user.role), excel_stopped: Boolean(await excelStopped(pool)),
    is_management: management, edit_window_days: CASH_EDIT_WINDOW_DAYS, pending_requests: pending.n, can_manage_categories: canManageCashCategories(req.user.role),
    purchase_link: purchaseLink,
    // the tender deposits still to get back (tenders.js)
    tenders: await listTenders().then((x) => ({ n: x.tenders.length, open: x.tenders.filter((v) => v.owed_amd > 0).length, owed_amd: x.owed_amd })),
  });
});

// Shared filters for the list and the summary.
function filters(q, params) {
  const where = [];
  if (DATE.test(String(q.from ?? ""))) where.push(`e.entry_date >= $${params.push(q.from)}`);
  if (DATE.test(String(q.to ?? ""))) where.push(`e.entry_date <= $${params.push(q.to)}`);
  if (q.account) where.push(`e.account_id = $${params.push(Number(q.account))}`);
  // a group stands for itself and its subcategories
  if (q.category) {
    const p = params.push(Number(q.category));
    where.push(`(e.category_id = $${p} OR c.parent_id = $${p})`);
  }
  const cats = String(q.categories ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (cats.length) where.push(`e.category_id = ANY($${params.push(cats)}::int[])`);
  // In / Out cards: money that really came in or went out -- moves between our own accounts are not counted (same rule as the totals).
  if (q.real === "1") where.push("COALESCE(c.kind, '') <> 'internal'");
  if (["income", "expense", "owner", "internal"].includes(q.kind)) where.push(`c.kind = $${params.push(q.kind)}`);
  if (q.dir === "in") where.push("e.amount > 0");
  if (q.dir === "out") where.push("e.amount < 0");
  // one sales direction of the customer payments ("" = the rows with no direction)
  if (q.channel !== undefined) where.push(`lower(trim(COALESCE(e.sales_rep, ''))) = lower(trim($${params.push(String(q.channel))}))`);
  if (q.customer) where.push(`e.erp_customer_id = $${params.push(String(q.customer))}`);
  const text = String(q.q ?? "").trim();
  // a 5-digit search is a customer's ERP ID or the amount in AMD, exactly (shared/searchQuery.js, owner 2026-12-13): not every ref, note
  // or bigger amount that contains the digits
  const idOrAmount = exactIdOrAmountSql(text, params, { erpIdSql: "e.erp_customer_id = ?ID", amountSql: "e.amount_amd" });
  if (idOrAmount) where.push(idOrAmount);
  else if (text) {
    const p = params.push(`%${text.replace(/[%_]/g, "\\$&")}%`);
    where.push(`(e.info ILIKE $${p} OR e.ref ILIKE $${p} OR e.erp_customer_id ILIKE $${p} OR cu.name ILIKE $${p} OR cx.name ILIKE $${p} OR e.sales_rep ILIKE $${p})`);
  }
  return where.length ? `WHERE ${where.join(" AND ") || "TRUE"}` : "";
}

const FROM = `FROM cash_entries e
  LEFT JOIN cash_categories c ON c.id = e.category_id
  LEFT JOIN cash_accounts a ON a.id = e.account_id
  LEFT JOIN customers cu ON cu.erp_customer_id = e.erp_customer_id
  LEFT JOIN customers cx ON cx.id = e.customer_id AND e.erp_customer_id IS NULL`; // cx: a customer without an ERP id (plan X2: payment rows)

cashflowRouter.get("/entries", async (req, res) => {
  const params = [];
  const where = filters(req.query, params);
  // The In / Out / Net cards show the totals of everything else that is filtered, whichever of the three is tapped.
  const totParams = [];
  const totWhere = filters({ ...req.query, dir: undefined, real: undefined }, totParams);
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
  const [{ rows }, { rows: [tot] }, { rows: [sums] }] = await Promise.all([
    pool.query(
      `SELECT e.id, e.entry_date::text AS date, e.amount::float8 AS amount, e.currency, e.fx_rate::float8 AS fx_rate, e.amount_amd::float8 AS amount_amd,
              e.account_id, e.category_id, c.name AS category, c.kind AS category_kind, a.name AS account, e.erp_customer_id, COALESCE(cu.name, cx.name) AS customer_name, e.ref, e.info, e.sales_rep, e.origin,
              (SELECT min(pl.payment_id) FROM payment_cash_links pl WHERE pl.cash_entry_id = e.id) AS payment_id, e.created_at, e.updated_at,
              EXISTS (SELECT 1 FROM bank_statement_lines b WHERE b.account_id = e.account_id AND b.amount = e.amount AND b.currency = e.currency AND b.line_date BETWEEN e.entry_date - 3 AND e.entry_date + 3) AS bank_ok,
              pc.invoice_id AS purchase_id, pc.kind AS purchase_kind, pi.invoice_no AS purchase_no
       ${FROM} LEFT JOIN purchase_costs pc ON pc.cash_entry_id = e.id LEFT JOIN purchase_invoices pi ON pi.id = pc.invoice_id
       ${where} ORDER BY e.entry_date DESC, e.id DESC LIMIT ${limit} OFFSET ${offset}`,
      params
    ),
    pool.query(`SELECT COUNT(*)::int AS n ${FROM} ${where}`, params),
    pool.query(
      `SELECT COALESCE(SUM(e.amount_amd) FILTER (WHERE e.amount > 0 AND COALESCE(c.kind, '') <> 'internal'), 0)::float8 AS in_amd,
              COALESCE(-SUM(e.amount_amd) FILTER (WHERE e.amount < 0 AND COALESCE(c.kind, '') <> 'internal'), 0)::float8 AS out_amd,
              COUNT(*) FILTER (WHERE e.amount > 0 AND COALESCE(c.kind, '') <> 'internal')::int AS n_in,
              COUNT(*) FILTER (WHERE e.amount < 0 AND COALESCE(c.kind, '') <> 'internal')::int AS n_out
       ${FROM} ${totWhere}`,
      totParams
    ),
  ]);
  res.json({ category_names: await categoryNames(), entries: rows, total: tot.n, in_amd: sums.in_amd, out_amd: sums.out_amd, n_in: sums.n_in, n_out: sums.n_out, has_more: offset + rows.length < tot.n });
});

// Totals for a period: money in / out (internal moves between our own accounts are NOT counted), per category, per month.
cashflowRouter.get("/summary", async (req, res) => {
  const params = [];
  const where = filters({ from: req.query.from, to: req.query.to, account: req.query.account }, params);
  const [{ rows: byCategory }, { rows: byMonth }, { rows: byChannel }] = await Promise.all([
    pool.query(
      `SELECT c.id, c.name, c.kind, c.parent_id, pc.name AS parent, c.section,
              COALESCE(SUM(e.amount_amd) FILTER (WHERE e.amount > 0), 0)::float8 AS in_amd,
              COALESCE(-SUM(e.amount_amd) FILTER (WHERE e.amount < 0), 0)::float8 AS out_amd,
              COUNT(*)::int AS n
       ${FROM} LEFT JOIN cash_categories pc ON pc.id = c.parent_id ${where} GROUP BY c.id, c.name, c.kind, c.parent_id, pc.name, c.section ORDER BY c.kind, SUM(ABS(e.amount_amd)) DESC`,
      params
    ),
    pool.query(
      `SELECT to_char(date_trunc('month', e.entry_date), 'YYYY-MM') AS month,
              COALESCE(SUM(e.amount_amd) FILTER (WHERE e.amount > 0 AND COALESCE(c.kind, '') <> 'internal'), 0)::float8 AS in_amd,
              COALESCE(-SUM(e.amount_amd) FILTER (WHERE e.amount < 0 AND COALESCE(c.kind, '') <> 'internal'), 0)::float8 AS out_amd
       ${FROM} ${where} GROUP BY 1 ORDER BY 1`,
      params
    ),
    // the customer payments ("Oil order") by sales direction (owner, 2026-12-06): what each direction collected in the period
    pool.query(
      `SELECT max(trim(COALESCE(e.sales_rep, ''))) AS channel,
              COALESCE(SUM(e.amount_amd) FILTER (WHERE e.amount > 0), 0)::float8 AS in_amd,
              COALESCE(-SUM(e.amount_amd) FILTER (WHERE e.amount < 0), 0)::float8 AS out_amd,
              COUNT(*)::int AS n
       ${FROM} ${where ? `${where} AND` : "WHERE"} lower(c.name) = 'oil order'
       GROUP BY lower(trim(COALESCE(e.sales_rep, ''))) ORDER BY SUM(e.amount_amd) DESC, 1`,
      params
    ),
  ]);
  const real = byCategory.filter((r) => r.kind !== "internal");
  res.json({
    in_amd: real.reduce((s, r) => s + r.in_amd, 0),
    out_amd: real.reduce((s, r) => s + r.out_amd, 0),
    by_category: byCategory,
    category_names: await categoryNames(),
    by_month: byMonth,
    oil_by_channel: byChannel,
  });
});

// A workbook uploaded in the app (while Excel is still the source): replaces the ledger rows that came from Excel.
cashflowRouter.post("/import", (req, res, next) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  next();
  // the Excel sync switch "cash_ledger" (erp/excelSwitches.js): while it is off the Excel rows of the ledger are not replaced, by the bot or by hand
}, refuseWhileExcelStopped, refuseWhenSwitchedOff("cash_ledger"), (req, res, next) => { // Excel stopped (plan X1): 423, nothing replaced
  upload.single("file")(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));
}, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose the Excel workbook (.xlsx)" });
  let rows;
  try {
    rows = await readCashWorkbook(req.file.buffer);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    // the same whole-ledger rewrite as the Excel sync: the database's long limits, not the 30 s web limit (db/pool.js)
    res.json(await runLongWork(() => applyCashLedger(rows, { via: "upload", userId: req.user.id, fileName: req.file.originalname })));
    // the Balance rows of the new sheet are the cash handovers the Excel recorded (excelBalanceHandoffs.js)
    if (process.env.NODE_ENV !== "test") runLongWork(() => syncExcelBalance()).catch((e) => console.error("Excel Balance sync failed:", e.message));
    // the books track reads this table: re-run it now, not in up to 10 minutes (plan 1.6)
    if (process.env.NODE_ENV !== "test") refreshBooksTrack().catch((e) => console.error("Books track run failed:", e.message));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- add / edit / delete an entry in the app (phase 2) ---------------------------------------------------------------------------------
// Rows that came from Excel are read-only while Excel is the source (the next refresh would replace them); rows made here (origin manual / bank) are
// never touched by a refresh. The form sends a direction (in / out) and a positive amount; the ledger stores the signed amount.
// a row an app payment made or adopted (plan X2, paymentCashRow.js): it changes through the payment only
// (the same words as cashEntryStore.js changeIn)
const FROM_EXPENSE = { error: "This row records a cash expense: take the expense out of Cashflow first", code: "from_expense" };
const FROM_HANDOVER = { error: "This row moves cash between desks after a hand-over: correct the hand-over", code: "from_handover" };
const fromPayment = (res) => res.status(409).json({ error: FROM_PAYMENT_REFUSAL, code: "from_payment" });
// one of the two rows of a tender deposit that is not coming back: undone on the tender, both together (tenders.js)
const ofTender = (res) => res.status(409).json({ error: "This row belongs to a tender: undo it there", code: "tender_kept" });
const tooOld = (res) =>
  res.status(409).json({ error: `Rows older than ${CASH_EDIT_WINDOW_DAYS} days change only through a request to management`, needs_request: true });

// a refusal of the purchase-cost link (purchaseCashLink.js): its status, message and code; anything else is a real error
const linkFail = (res, err) => {
  // refused under the row lock (plan X2): a payment linked the row meanwhile, or the edit makes it a payment's money
  if (err instanceof CashRowRefused) return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
  if (!(err instanceof PurchaseCostError)) throw err;
  res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}), ...(err.code === "needs_request" ? { needs_request: true } : {}) });
};
// "For purchase" sent with a row: { invoice_id, kind, distribution, client_ref }; anything else = none
const purchaseOf = (body) => (body?.purchase && typeof body.purchase === "object" && body.purchase.invoice_id ? body.purchase : null);

cashflowRouter.post("/entries", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const purchase = purchaseOf(req.body);
  if (purchase && !mayLink(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const c = await cleanEntry(req.body ?? {});
  if (c.error) return res.status(400).json({ error: c.error });
  // Excel already holds this movement: saved only when the person says it is a second, real one (then it is not listed as a possible duplicate)
  const twin = await excelHasSame(c.value);
  if (twin && req.body?.confirm_twin !== true) return res.status(409).json({ error: "Excel already has this movement (same day, amount and customer)", code: "excel_twin" });
  // plan X2: an app payment already holds this money in Cashflow -- saved only when she says it is a second, real payment
  const paidTwin = req.body?.confirm_twin === true ? null : await paymentTwinOf(c.value);
  if (paidTwin) return res.status(409).json(paymentTwinRefusal(paidTwin));
  if (purchase) {
    // the row and the purchase's cost, linked, in one transaction; a retry with the same client_ref returns the pair it made (C6)
    try {
      const out = await addCashWithCost(c.value, purchase, req.user, { twin });
      res.status(out.created ? 201 : 200).json({ id: out.id, cost_id: out.cost_id });
    } catch (err) {
      return linkFail(res, err);
    }
    afterLedgerChange();
    return;
  }
  let created = null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    created = await insertEntry(client, c.value, req.user.id);
    if (twin) await markTwinChecked(client, created, req.user.id);
    await client.query("COMMIT");
    res.status(201).json({ id: created });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  // a customer payment typed here lowers the live debt: close the debt task, run the books track (ledgerIncome.js); never awaited, the
  // transaction's connection is already back in the pool
  void afterLedgerIncome(created, req.user.id);
});

async function inTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query(result === false || result?.rollback ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}


// One row in full: the row, its history (with date and time), a waiting request, and what this user may do with it.
cashflowRouter.get("/entries/:id", async (req, res) => {
  const id = Number(req.params.id);
  const { rows: [row] } = await pool.query(
    `SELECT e.id, e.entry_date::text AS date, e.amount::float8 AS amount, e.currency, e.fx_rate::float8 AS fx_rate, e.amount_amd::float8 AS amount_amd,
            e.account_id, e.category_id, c.name AS category, c.kind AS category_kind, a.name AS account, e.erp_customer_id, COALESCE(cu.id, cx.id) AS customer_id, COALESCE(cu.name, cx.name) AS customer_name,
            e.ref, e.info, e.sales_rep, e.origin, e.transaction_id, (SELECT m.id FROM cash_desk_moves m WHERE m.out_entry_id = e.id OR m.in_entry_id = e.id LIMIT 1) AS desk_move_id, (SELECT x.id FROM cash_expenses x WHERE x.cash_entry_id = e.id) AS expense_id, (SELECT min(pl.payment_id) FROM payment_cash_links pl WHERE pl.cash_entry_id = e.id) AS payment_id, e.created_at, e.updated_at, u.name AS created_by_name
     ${FROM} LEFT JOIN users u ON u.id = e.created_by WHERE e.id = $1`,
    [id]
  );
  const [{ rows: log }, { rows: [pending] }] = await Promise.all([
    pool.query(
      `SELECT l.action, l.at, l.note, u.name AS user_name, l.before, l.after FROM cash_entry_log l LEFT JOIN users u ON u.id = l.user_id WHERE l.entry_id = $1 ORDER BY l.at, l.id`,
      [id]
    ),
    pool.query(
      `SELECT r.id, r.action, r.reason, r.requested_at, u.name AS requested_by_name FROM cash_entry_requests r LEFT JOIN users u ON u.id = r.requested_by
       WHERE r.entry_id = $1 AND r.status = 'pending'`,
      [id]
    ),
  ]);
  if (!row) return log.length ? res.json({ entry: null, log, right: "none" }) : res.status(404).json({ error: "Not found" });
  const { rows: [tender] } = await pool.query("SELECT t.id, t.code FROM cash_entries e JOIN tenders t ON t.id = e.tender_id WHERE e.id = $1", [id]);
  // the purchase cost this row paid (C6): "Purchase <no> · <kind>" opens the purchase
  const link = await linkOfEntry(pool, id);
  res.json({ entry: row, log, pending_request: pending ?? null, right: changeRight(req.user, row), is_management: isCashflowManagement(req.user.role), purchase_link: link, tender: tender ?? null });
});

cashflowRouter.put("/entries/:id", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const row = await rowOf(pool, id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (row.origin === "excel") return res.status(409).json({ error: "This row comes from Excel and changes there" });
  if (isPaymentRow(row)) return fromPayment(res);
  if (row.expense_id) return res.status(409).json(FROM_EXPENSE);
  if (row.desk_move_id) return res.status(409).json(FROM_HANDOVER);
  if (row.tender_kept) return ofTender(res);
  if (changeRight(req.user, row) !== "now") return tooOld(res);
  const c = await cleanEntry(req.body ?? {}, { tenderId: row.tender_id });
  if (c.error) return res.status(400).json({ error: c.error });
  // asked only when the money itself changes (customer, amount, day or category), not on an edit of the note or the account
  const moneyChanged = String(c.value.erp_customer_id ?? "").trim() !== String(row.erp_customer_id ?? "").trim()
    || Math.round(Number(c.value.amount_amd)) !== Math.round(Number(row.amount_amd)) || String(c.value.entry_date) !== String(row.date)
    || Number(c.value.category_id) !== Number(row.category_id); // "Office" made "Oil order" is new customer money too
  const paidTwin = req.body?.confirm_twin === true || !moneyChanged ? null : await paymentTwinOf(c.value, id);
  if (paidTwin) return res.status(409).json(paymentTwinRefusal(paidTwin));
  try {
    // a row that paid a purchase cost changes the cost with it; "For purchase" on an unlinked row links it (C6)
    await changeCash(id, "update", c.value, req.user, { purchase: purchaseOf(req.body), guardTwin: req.body?.confirm_twin !== true && moneyChanged });
  } catch (err) {
    return linkFail(res, err);
  }
  res.json({ ok: true });
  afterLedgerChange();
});

cashflowRouter.delete("/entries/:id", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const row = await rowOf(pool, id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (row.origin === "excel") return res.status(409).json({ error: "This row comes from Excel and changes there" });
  if (isPaymentRow(row)) return fromPayment(res);
  if (row.expense_id) return res.status(409).json(FROM_EXPENSE);
  if (row.desk_move_id) return res.status(409).json(FROM_HANDOVER);
  if (row.tender_kept) return ofTender(res);
  if (changeRight(req.user, row) !== "now") return tooOld(res);
  try {
    // ?partner=delete removes the purchase cost it paid too; anything else (an older app sends nothing) leaves the cost, unpaid (C6)
    await changeCash(id, "delete", null, req.user, { partner: req.query.partner });
  } catch (err) {
    return linkFail(res, err);
  }
  res.json({ ok: true });
  afterLedgerChange();
});

// "Both are right": a row listed as possibly entered twice is a second, real movement. Logged; the row is not listed again.
cashflowRouter.post("/entries/:id/twin-ok", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const done = await inTransaction(async (client) => {
    if (!(await markTwinChecked(client, id, req.user.id))) return false;
    await logEntry(client, id, "twin_ok", req.user.id);
    return true;
  });
  if (!done) return res.status(404).json({ error: "Not found" });
  res.json({ ok: true });
});

// A change of an older row: the accountant asks, management decides.
cashflowRouter.post("/entries/:id/requests", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const row = await rowOf(pool, id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (row.origin === "excel") return res.status(409).json({ error: "This row comes from Excel and changes there" });
  if (isPaymentRow(row)) return fromPayment(res);
  if (row.expense_id) return res.status(409).json(FROM_EXPENSE);
  if (row.desk_move_id) return res.status(409).json(FROM_HANDOVER);
  if (row.tender_kept) return ofTender(res);
  const action = req.body?.action === "delete" ? "delete" : "update";
  // a row that paid a purchase cost: only who may change the cost asks (C6); a delete keeps the screen's choice for its cost
  const linked = await linkOfEntry(pool, id);
  if (linked && !mayLink(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  let payload = null;
  if (action === "update") {
    const c = await cleanEntry(req.body?.data ?? {}, { tenderId: row.tender_id });
    if (c.error) return res.status(400).json({ error: c.error });
    payload = c.value;
  } else if (linked) payload = { partner: req.body?.partner === "delete" ? "delete" : "unlink" };
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 300) || null : null;
  try {
    const { rows } = await pool.query(
      "INSERT INTO cash_entry_requests (entry_id, action, payload, reason, requested_by) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [id, action, payload ? JSON.stringify(payload) : null, reason, req.user.id]
    );
    await logEntry(pool, id, "request", req.user.id, { before: row, after: payload, note: [action, reason].filter(Boolean).join(": ") });
    res.status(201).json({ id: rows[0].id });
    // every person who may decide it gets a push that opens the request card (owner, 2026-11-08)
    notifyApproversOf("cashflow", rows[0].id);
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "A request for this row is already waiting" });
    throw err;
  }
});

cashflowRouter.get("/requests", async (req, res) => {
  const management = isCashflowManagement(req.user.role);
  const { rows } = await pool.query(
    `SELECT r.id, r.entry_id, r.action, r.payload, r.reason, r.requested_at, u.name AS requested_by_name,
            e.entry_date::text AS date, e.amount::float8 AS amount, e.currency, c.name AS category, a.name AS account, e.info
     FROM cash_entry_requests r LEFT JOIN users u ON u.id = r.requested_by
     LEFT JOIN cash_entries e ON e.id = r.entry_id LEFT JOIN cash_categories c ON c.id = e.category_id LEFT JOIN cash_accounts a ON a.id = e.account_id
     WHERE r.status = 'pending' ${management ? "" : "AND r.requested_by = $1"} ORDER BY r.requested_at`,
    management ? [] : [req.user.id]
  );
  res.json({ requests: rows, can_decide: management });
});

cashflowRouter.post("/requests/:id/:decision", async (req, res) => {
  if (!isCashflowManagement(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const decision = req.params.decision;
  if (!["approve", "reject"].includes(decision)) return res.status(404).json({ error: "Not found" });
  // a denial always says why: the person who asked reads it in their push (owner, 2026-11-08)
  const reason = decision === "reject" ? cleanReason(req.body?.reason) : "";
  if (decision === "reject" && !reason) return res.status(400).json({ error: "Write why it is rejected" });
  // The decision, the change and both log lines commit together: a change that fails leaves the request waiting, not "approved" with nothing done.
  // runLinkTx (C6): a deadlock with a purchase writer, or the row's link changing meanwhile, runs the whole decision once more
  const outcome = await runLinkTx(() => inTransaction(async (client) => {
    const { rows: [r] } = await client.query(
      "UPDATE cash_entry_requests SET status = $2, decided_by = $3, decided_at = now(), decision_reason = $4 WHERE id = $1 AND status = 'pending' RETURNING *",
      [Number(req.params.id), decision === "approve" ? "approved" : "rejected", req.user.id, reason || null]
    );
    if (!r) {
      const { rowCount } = await client.query("SELECT 1 FROM cash_entry_requests WHERE id = $1", [Number(req.params.id)]);
      return rowCount ? { status: 409, error: "This request was already decided" } : { status: 404, error: "Request not found" };
    }
    if (decision === "reject") {
      await logEntry(client, r.entry_id, "reject", req.user.id, { note: `#${r.id}` });
      return { ok: true };
    }
    // The row was changed after the request was made: approving would silently undo that newer change.
    const { rows: [cur] } = await client.query("SELECT updated_at > $2 AS newer FROM cash_entries WHERE id = $1", [r.entry_id, r.requested_at]);
    if (!cur) return { status: 404, error: "The row no longer exists", rollback: true };
    // asked for before the row was linked to an app payment (plan X2): it now changes through the payment only
    if (isPaymentRow(await rowOf(client, r.entry_id))) return { status: 409, error: FROM_PAYMENT_REFUSAL, code: "from_payment", rollback: true };
    if (cur.newer && r.action === "update") return { status: 409, error: "The row was changed after this request was made; reject it and ask again", rollback: true };
    // a row that paid a purchase cost changes the cost only now, on approval, through the same path as a direct change (C6)
    await changeCashIn(client, r.entry_id, r.action, r.action === "delete" ? null : r.payload, req.user, { partner: r.payload?.partner ?? null, note: `approved request #${r.id}` });
    await logEntry(client, r.entry_id, "approve", req.user.id, { note: `#${r.id}` });
    return { ok: true };
  })).catch((err) => {
    if (err instanceof PurchaseCostError || err instanceof CashRowRefused) return { status: err.status, error: err.message, code: err.code };
    throw err;
  });
  if (outcome.error) return res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
  res.json({ ok: true });
  if (decision === "approve") afterLedgerChange();
  notifyDecisionOf("cashflow", Number(req.params.id), { deciderId: req.user.id, approved: decision === "approve", reason });
});

// "For purchase" (C6): the purchases to link a Goods & import expense to, newest first, by number or supplier
cashflowRouter.get("/purchase-link/purchases", async (req, res) => {
  if (!mayLink(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json({ purchases: await purchasesToLink(req.query.q) });
});

// Customers for the "Customer ID" field of the Add sheet: ERP id, name and the channel of the rep the customer is assigned to.
// "Check with Cashflow" (plan X2, paymentCashRow.js): approved payments the app could not record without guessing, with her candidate rows.
cashflowRouter.get("/payment-checks", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json({ checks: await paymentChecks(pool) });
});
// her answer: { decision: 'in_cashflow', row_ids: [...] } (these rows hold it) or { decision: 'add_row' } (the app makes its row)
cashflowRouter.post("/payment-checks/:paymentId", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const paymentId = Number(req.params.paymentId);
  if (!Number.isInteger(paymentId) || paymentId <= 0 || paymentId > 2147483647) return res.status(400).json({ error: "Bad payment id" });
  try {
    const out = await inTransaction((client) => decidePaymentCheck(client, paymentId, req.user.id, { decision: req.body?.decision, rowIds: req.body?.row_ids }));
    res.json(out);
  } catch (err) {
    if (!(err instanceof PaymentCheckError)) throw err;
    return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  afterLedgerChange();
});

cashflowRouter.get("/customers", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT d.erp_customer_id, COALESCE(c.name, d.customer_name) AS name, COALESCE(d.assigned_sales_rep, c.sales_channel) AS channel
     FROM erp_customer_data d LEFT JOIN customers c ON c.erp_customer_id = d.erp_customer_id
     UNION ALL
     SELECT c.erp_customer_id, c.name, c.sales_channel FROM customers c
     WHERE c.erp_customer_id IS NOT NULL AND c.erp_customer_id <> '' AND NOT EXISTS (SELECT 1 FROM erp_customer_data d WHERE d.erp_customer_id = c.erp_customer_id)
     ORDER BY 1`
  );
  res.json({ customers: rows });
});

// A new account (Source) or category (For) when the list has no fitting one.
cashflowRouter.post("/accounts", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const name = String(req.body?.name ?? "").trim().slice(0, 60);
  const kind = ["cash", "bank", "credit", "other"].includes(req.body?.kind) ? req.body.kind : "bank";
  if (!name) return res.status(400).json({ error: "Enter the name" });
  try {
    const { rows } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, $2) RETURNING id", [name, kind]);
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "This account already exists" });
    throw err;
  }
});
const DIRECTIONS = ["in", "out", "both", "transfer"];
const SECTIONS = ["operating", "investing", "financing", "owner", "internal"];
// a group's direction decides what a new subcategory under it is
// names the app itself reads (payroll: "Salary"; customer payments, commission, last payment: "Oil order"): they can be moved and noted,
// not renamed or removed
// "Goods & import": the purchase costs are found under it by name (money/purchaseCashLink.js)
const SYSTEM_CATEGORIES = new Set(["oil order", "salary", "goods & import", "tender deposits", "bank guarantee fee", "lost tender deposit", "transfer"]);
// "Transfer" holds the moves of cash between desks (money/deskMoves.js): it, or its group, never becomes income or expense
const holdsTransfer = async (cat) =>
  cat.name.toLowerCase() === "transfer" || (cat.is_group && (await pool.query("SELECT 1 FROM cash_categories WHERE parent_id = $1 AND lower(name) = 'transfer'", [cat.id])).rows.length > 0);
const TRANSFER_STAYS = { error: "Cash moved between desks is in \"Transfer\": it stays an internal category", code: "system_category" };
const hyName = (v) => String(v ?? "").trim().slice(0, 60) || null;
const kindFor = (direction, section) => (section === "internal" || direction === "transfer" ? "internal" : section === "owner" ? "owner" : direction === "in" ? "income" : "expense");

// New category: a group (admin / CEO) or a subcategory under a group (anyone who adds cash rows, from the Add form).
cashflowRouter.post("/categories", async (req, res) => {
  if (!canEditCashflow(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const nameHy = hyName(req.body?.name_hy);
  const name = String(req.body?.name ?? "").trim().slice(0, 60) || nameHy; // one name is enough: it then serves both languages
  if (!name) return res.status(400).json({ error: "Enter the name" });
  const parentId = req.body?.parent_id ? Number(req.body.parent_id) : null;
  let parent = null;
  if (parentId) {
    parent = (await pool.query("SELECT * FROM cash_categories WHERE id = $1 AND is_group", [parentId])).rows[0];
    if (!parent) return res.status(400).json({ error: "Choose the category it belongs to" });
  } else if (req.body?.is_group) {
    if (!canManageCashCategories(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  }
  const direction = parent?.direction ?? (DIRECTIONS.includes(req.body?.direction) ? req.body.direction : null);
  const section = parent?.section ?? (SECTIONS.includes(req.body?.section) ? req.body.section : null);
  const kind = ["income", "expense", "owner", "internal"].includes(req.body?.kind) && !parent ? req.body.kind : kindFor(direction ?? "out", section ?? "operating");
  if (!parent && !direction && !["income", "expense", "owner", "internal"].includes(req.body?.kind)) return res.status(400).json({ error: "Choose what kind of category it is" });
  try {
    const { rows } = await pool.query(
      `INSERT INTO cash_categories (name, kind, parent_id, is_group, direction, section, note, name_hy)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [name, kind, parent?.id ?? null, Boolean(req.body?.is_group) && !parent, direction ?? (kind === "income" ? "in" : kind === "expense" ? "out" : kind === "internal" ? "transfer" : "both"), section ?? (kind === "internal" ? "internal" : kind === "owner" ? "owner" : "operating"), req.body?.note ? String(req.body.note).slice(0, 500) : null, nameHy]
    );
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "This category already exists" });
    throw err;
  }
});

// Rename, note, move under another group, direction / section of a group, on / off (admin / CEO).
cashflowRouter.patch("/categories/:id", async (req, res) => {
  if (!canManageCashCategories(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const { rows: [cat] } = await pool.query("SELECT * FROM cash_categories WHERE id = $1", [id]);
  if (!cat) return res.status(404).json({ error: "Category not found" });
  const b = req.body ?? {};
  const next = { name: cat.name, note: cat.note, parent_id: cat.parent_id, direction: cat.direction, section: cat.section, active: cat.active, kind: cat.kind, name_hy: cat.name_hy };
  if (b.name !== undefined && String(b.name).trim().toLowerCase() !== cat.name.toLowerCase() && SYSTEM_CATEGORIES.has(cat.name.toLowerCase())) {
    return res.status(409).json({ error: "This category is used by the app: it keeps its English name", code: "system_category" });
  }
  if (b.name !== undefined) {
    next.name = String(b.name).trim().slice(0, 60);
    if (!next.name) return res.status(400).json({ error: "Enter the name" });
  }
  if (b.name_hy !== undefined) next.name_hy = hyName(b.name_hy);
  if (b.note !== undefined) next.note = b.note ? String(b.note).slice(0, 500) : null;
  if (b.active !== undefined) next.active = Boolean(b.active);
  if (b.parent_id !== undefined && !cat.is_group) {
    const parent = b.parent_id ? (await pool.query("SELECT * FROM cash_categories WHERE id = $1 AND is_group", [Number(b.parent_id)])).rows[0] : null;
    if (b.parent_id && !parent) return res.status(400).json({ error: "Choose the category it belongs to" });
    next.parent_id = parent?.id ?? null;
    if (parent) Object.assign(next, { direction: parent.direction, section: parent.section, kind: kindFor(parent.direction, parent.section) });
  }
  // rows that pay purchase costs (C6) stay under Goods & import: the leaf is not moved out, the group keeps its name
  const linkedOut = await categoryChangeRefusal(pool, cat, { parentId: next.parent_id, name: next.name });
  if (linkedOut) return res.status(linkedOut.status).json(linkedOut);
  if (cat.is_group && (b.direction !== undefined || b.section !== undefined)) {
    if (b.direction !== undefined && !DIRECTIONS.includes(b.direction)) return res.status(400).json({ error: "Unknown direction" });
    if (b.section !== undefined && !SECTIONS.includes(b.section)) return res.status(400).json({ error: "Unknown section" });
    next.direction = b.direction ?? next.direction;
    next.section = b.section ?? next.section;
    next.kind = kindFor(next.direction, next.section);
  }
  if (next.kind !== "internal" && cat.kind === "internal" && (await holdsTransfer(cat))) return res.status(409).json(TRANSFER_STAYS);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE cash_categories SET name = $2, note = $3, parent_id = $4, direction = $5, section = $6, active = $7, kind = $8, name_hy = $9 WHERE id = $1", [id, next.name, next.note, next.parent_id, next.direction, next.section, next.active, next.kind, next.name_hy]);
    // a group's direction / section go down to its subcategories
    if (cat.is_group) await client.query("UPDATE cash_categories SET direction = $2, section = $3, kind = $4 WHERE parent_id = $1", [id, next.direction, next.section, next.kind]);
    // the old name keeps working for the Excel rows that still carry it
    if (next.name.toLowerCase() !== cat.name.toLowerCase()) {
      await client.query("INSERT INTO cash_category_aliases (name, category_id) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET category_id = EXCLUDED.category_id", [cat.name.toLowerCase(), id]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") return res.status(409).json({ error: "This category already exists" });
    throw err;
  } finally {
    client.release();
  }
  res.json({ ok: true });
});

// Remove a category (admin / CEO). Its rows -- and, for a group, its subcategories -- go to `move_to` first; the removed name stays as an
// alias of `move_to`, so an Excel row that still says it lands there. A category with nothing in it is simply removed.
cashflowRouter.delete("/categories/:id", async (req, res) => {
  if (!canManageCashCategories(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  const moveTo = req.body?.move_to ? Number(req.body.move_to) : req.query.move_to ? Number(req.query.move_to) : null;
  const { rows: [cat] } = await pool.query("SELECT * FROM cash_categories WHERE id = $1", [id]);
  if (!cat) return res.status(404).json({ error: "Category not found" });
  if (SYSTEM_CATEGORIES.has(cat.name.toLowerCase())) return res.status(409).json({ error: "This category is used by the app: it stays", code: "system_category" });
  const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE category_id = $1", [id]);
  const { rows: children } = await pool.query("SELECT id FROM cash_categories WHERE parent_id = $1", [id]);
  if ((n || children.length) && !moveTo) return res.status(400).json({ error: "Choose where its rows go", code: "move_to_required", rows: n, subcategories: children.length });
  let target = null;
  if (moveTo) {
    if (moveTo === id) return res.status(400).json({ error: "Choose another category" });
    target = (await pool.query("SELECT * FROM cash_categories WHERE id = $1", [moveTo])).rows[0];
    if (!target) return res.status(400).json({ error: "Choose where its rows go" });
    if (target.kind !== "internal" && (await holdsTransfer(cat))) return res.status(409).json(TRANSFER_STAYS);
    if (target.name.toLowerCase() === "tender deposits") return res.status(400).json({ error: "Tender deposits need their tender: choose another category" });
    if (children.length && !target.is_group) return res.status(400).json({ error: "The subcategories need a category to move to", code: "group_required" });
    if (!cat.is_group && target.parent_id === id) return res.status(400).json({ error: "Choose another category" });
  }
  // rows that pay purchase costs (C6) move only to another leaf of Goods & import
  const linkedOut = await categoryChangeRefusal(pool, cat, { remove: true, moveTo: target });
  if (linkedOut) return res.status(linkedOut.status).json(linkedOut);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (target) {
      await client.query("UPDATE cash_entries SET category_id = $2 WHERE category_id = $1", [id, target.id]);
      await client.query("UPDATE cash_categories SET parent_id = $2, direction = $3, section = $4, kind = $5 WHERE parent_id = $1", [id, target.id, target.direction, target.section, kindFor(target.direction, target.section)]);
      await client.query("UPDATE cash_category_aliases SET category_id = $2 WHERE category_id = $1", [id, target.id]);
      await client.query("INSERT INTO cash_category_aliases (name, category_id) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET category_id = EXCLUDED.category_id", [cat.name.toLowerCase(), target.id]);
    }
    await client.query("DELETE FROM cash_categories WHERE id = $1", [id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  res.json({ ok: true, moved: n });
});
