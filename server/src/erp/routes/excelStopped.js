// "Excel stopped" (plan step X1, owner 2026-12-24; rules: ../excelStopped.js, the review: ../../orders/excelStopReview.js).
//   GET  /api/excel-stopped                   the setting: { excel_stopped, last_sync_at }       admin, CEO (roles.js canSetExcelStopped)
//   PUT  /api/excel-stopped  { stopped }      stop (true) or restart (false) Excel              admin, CEO
//                                              (restart refused, 409, once an opening stock count is applied: plan X4)
//   GET  /api/excel-stopped/review            the deliveries to review once                     accountant, CEO, admin (canRecordOrders)
//   POST /api/excel-stopped/review/:orderId  { decision: 'in_excel' | 'not_in_excel' }          accountant, CEO, admin
//   POST /api/excel-stopped/review/return/:returnId  { decision }  a return of the same review     accountant, CEO, admin
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canRecordOrders, canSetExcelStopped } from "../../shared/roles.js";
import { pool } from "../../db/pool.js";
import { excelStoppedStatus, presentExcelStopped, setExcelStopped } from "../excelStopped.js";
import { restartExcelUnlessApplied } from "../../orders/stockBaseline.js";
import { decideExcelStopReturn, decideExcelStopReview, excelStopReviewList } from "../../orders/excelStopReview.js";

export const excelStoppedRouter = Router();
excelStoppedRouter.use(requireAuth);

const onlySetters = (req, res, next) => (canSetExcelStopped(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const onlyReviewers = (req, res, next) => (canRecordOrders(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));

excelStoppedRouter.get("/", onlySetters, async (_req, res) => res.json(await excelStoppedStatus(pool)));

excelStoppedRouter.put("/", onlySetters, async (req, res) => {
  const stopped = req.body?.stopped;
  if (typeof stopped !== "boolean") return res.status(400).json({ error: "stopped must be true or false" });
  // plan X4: once an opening count is the stock, a live Excel would ignore those baselines (its stock would overwrite them); the check and
  // the restart in one transaction (orders/stockBaseline.js)
  if (!stopped) {
    const r = await restartExcelUnlessApplied(pool, req.user.id);
    if (r.refused) return res.status(409).json({ error: "The opening stock count is already applied to the stock; making the Excel live again would ignore it", code: "opening_applied" });
    return res.json({ excel_stopped: null });
  }
  const now = await setExcelStopped(pool, { stopped, userId: req.user.id });
  res.json({ excel_stopped: presentExcelStopped(now) });
});

excelStoppedRouter.get("/review", onlyReviewers, async (_req, res) => {
  res.json(await excelStopReviewList(pool));
});

excelStoppedRouter.post("/review/return/:returnId", onlyReviewers, async (req, res) => {
  const returnId = Number(req.params.returnId);
  if (!Number.isInteger(returnId) || returnId <= 0 || returnId > 2147483647) return res.status(400).json({ error: "Bad return id" });
  const result = await decideExcelStopReturn(returnId, req.body?.decision, req.user.id, pool);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result);
});

excelStoppedRouter.post("/review/:orderId", onlyReviewers, async (req, res) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0 || orderId > 2147483647) return res.status(400).json({ error: "Bad order id" });
  const result = await decideExcelStopReview(orderId, req.body?.decision, req.user.id, pool);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result);
});
