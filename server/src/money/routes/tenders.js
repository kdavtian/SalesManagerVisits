// /api/cashflow/tenders (mounted by routes/cashflow.js, behind its sign-in and canSeeCashflow): the tender deposits list and what is done with
// one. Reading: who sees Cashflow. Changing: who edits it. The rules and SQL are ../tenders.js.
import { Router } from "express";
import { pool } from "../../db/pool.js";
import { excelStopped } from "../../erp/excelStopped.js";
import { canEditCashflow, isCashflowManagement } from "../../shared/roles.js";
import { categoryNames } from "../cashCategoryNames.js";
import { changeRight, isPaymentRow, rowOf } from "../cashEntryStore.js";
import { afterLedgerChange } from "../ledgerIncome.js";
import { linkOfEntry } from "../purchaseCashLink.js";
import { TenderError, createTender, deleteTender, linkRow, listTenders, moveMoney, tenderOf, updateTender } from "../tenders.js";

export const tendersRouter = Router();
tendersRouter.use((req, res, next) => (req.method === "GET" || canEditCashflow(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

// work(client) in one transaction; answers with the tender it returns the id of
const change = (work) => async (req, res) => {
  const client = await pool.connect();
  let id;
  try {
    await client.query("BEGIN");
    id = await work(client, req);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    if (err instanceof TenderError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  } finally {
    client.release();
  }
  res.json({ tender: id ? await tenderOf(id) : null });
  afterLedgerChange();
};

tendersRouter.get("/", async (_req, res) => res.json(await listTenders()));
tendersRouter.get("/:id", async (req, res) => {
  const t = await tenderOf(Number(req.params.id) || 0);
  if (!t) return res.status(404).json({ error: "Not found" });
  res.json({ tender: t, category_names: await categoryNames() });
});
tendersRouter.post("/", change((db, req) => createTender(db, req.body ?? {}, req.user.id)));

// A row already in Cashflow that is a tender's deposit: { entry_id, tender_id } or { entry_id, code, holder, due_date } for a new tender.
tendersRouter.post("/link", change(async (db, req) => {
  const b = req.body ?? {};
  const row = await rowOf(db, Number(b.entry_id) || 0);
  if (!row) throw new TenderError("not_found", "Not found", 404);
  // a row of the Excel is replaced at its next refresh, so only once the Excel stopped, and by management; an app row as its edit rule says
  const may = row.origin === "excel" ? isCashflowManagement(req.user.role) && (await excelStopped(db)) : changeRight(req.user, row) === "now";
  if (!may || isPaymentRow(row) || (await linkOfEntry(db, row.id))) throw new TenderError("fixed_row", "This row cannot be moved to a tender", 409);
  const id = b.tender_id ? Number(b.tender_id) : await createTender(db, { code: b.code, holder: b.holder, due_date: b.due_date }, req.user.id);
  await linkRow(db, row.id, id, req.user.id);
  return id;
}));
tendersRouter.patch("/:id", change(async (db, req) => {
  await updateTender(db, req.params.id, req.body ?? {});
  return Number(req.params.id);
}));
tendersRouter.post("/:id/money", change((db, req) => moveMoney(db, req.params.id, req.body ?? {}, req.user.id)));
tendersRouter.delete("/:id", change(async (db, req) => {
  await deleteTender(db, req.params.id);
  return null;
}));
