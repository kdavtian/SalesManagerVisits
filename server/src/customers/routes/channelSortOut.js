// The "To sort out" list of plan D1a (owner decisions 2026-12-22; server/src/customers/channelSortOut.js):
//   GET  /api/channel-sort-out                               admin, CEO, sales director: the four groups with their counts
//   POST /api/channel-sort-out/customers/:id/take-excel      "take Excel's": the customer's channel becomes Excel's from today (the same
//                                                            right as changing the customer's channel on its card)
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { inTransaction } from "../../db/pool.js";
import { canSortOutChannels, canEditOwnSalesChannel } from "../../shared/roles.js";
import { sortOutLists, customerForExcelTake, takeExcelChannel } from "../channelSortOut.js";

export const channelSortOutRouter = Router();
channelSortOutRouter.use(requireAuth);

channelSortOutRouter.get("/", async (req, res) => {
  if (!canSortOutChannels(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json(await sortOutLists());
});

const TAKE_ERRORS = {
  not_found: [404, "Customer not found"],
  forbidden: [403, "Not allowed to change this customer's sales channel"],
  no_excel_channel: [400, "Excel names no sales channel for this customer"],
  unknown_sales_channel: [400, "Excel's sales channel is not an active channel of the app"],
  bad_date: [400, "Bad date"],
  future_date: [400, "Bad date"],
};

channelSortOutRouter.post("/customers/:id/take-excel", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: TAKE_ERRORS.not_found[1], code: "not_found" });
  const out = await inTransaction(async (db) => {
    const customer = await customerForExcelTake(db, id);
    if (customer && !canEditOwnSalesChannel(req.user.role, customer.created_by, req.user.id)) return { error: "forbidden" };
    return takeExcelChannel(db, customer, req.user);
  });
  if (out.error) return res.status(TAKE_ERRORS[out.error][0]).json({ error: TAKE_ERRORS[out.error][1], code: out.error });
  res.json({ ok: true, changed: out.changed, sales_channel: out.channel });
});
