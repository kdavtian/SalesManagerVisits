// The shop's shelf page (../shelfPage.js; owner, 2026-12-13).
//   GET /:customerId              the latest shelf check, the earlier ones and the latest shelf photos
//   GET /:customerId?checkin=ID   the same page showing one of the earlier checks
// Whoever reaches the customer (customers/customerAccess.js, the card's own rule): a rep his own customers only; someone else's answers 404.
// Shelf data belongs to the shop (owner, 2026-12-13): a rep given a shop sees EVERY shelf check and shelf photo of it, named, the previous rep's included.
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { customerAccess } from "../../customers/customerAccess.js";
import { loadShelfPage } from "../shelfPage.js";

export const shelfRouter = Router();
shelfRouter.use(requireAuth);

const MAX_ID = 2147483647;
const idOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= MAX_ID ? n : null;
};

shelfRouter.get("/:customerId", async (req, res) => {
  const customerId = idOf(req.params.customerId);
  if (!customerId || (await customerAccess(req.user, customerId)) !== "ok") return res.status(404).json({ error: "Customer not found" });
  const checkinId = req.query.checkin == null ? null : idOf(req.query.checkin);
  if (req.query.checkin != null && !checkinId) return res.status(404).json({ error: "Shelf check not found" });
  const page = await loadShelfPage(req.user, customerId, checkinId);
  if (!page) return res.status(404).json({ error: "Shelf check not found" });
  res.json(page);
});
