// /api/purchases/:id/costs and /api/purchases/:id/landed-preview -- the extra costs of a purchase and the landed cost per unit they give
// (plan step C1, owner 2026-12-20). Mounted inside the purchases router (routes/purchases.js), so only who sees the purchases gets here;
// reading also needs seesProductCosts (the purchase costs are product costs), typing needs canEditPurchaseCosts (accountant, operations
// director, CEO, admin). The rules and SQL: products/purchaseCosts.js and shared/purchaseCostAllocation.js.
import { Router } from "express";
import { canEditPurchaseCosts, seesProductCosts } from "../../shared/roles.js";
import { addPurchaseCost, deletePurchaseCost, landedPreview, listPurchaseCosts, PurchaseCostError, purchaseExists, updatePurchaseCost } from "../purchaseCosts.js";
import { purchaseLedger } from "../costLayers.js";

export const purchaseCostsRouter = Router();
// requireAuth already ran in the purchases router this one is mounted in (running it twice would read the user twice on every purchase
// request); mounted anywhere without it, nothing here answers
purchaseCostsRouter.use((req, res, next) => (req.user ? next() : res.status(401).json({ error: "Not authenticated" })));

const MAX_INT = 2147483647;
const idOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= MAX_INT ? n : null;
};
const canRead = (req, res) => {
  if (seesProductCosts(req.user.role)) return true;
  res.status(403).json({ error: "Not allowed" });
  return false;
};
const canWrite = (req, res) => {
  if (canEditPurchaseCosts(req.user.role)) return true;
  res.status(403).json({ error: "Not allowed" });
  return false;
};
const fail = (res, err) => {
  if (!(err instanceof PurchaseCostError)) throw err;
  res.status(err.status).json({ error: err.message, ...(err.field ? { field: err.field } : {}), ...(err.code ? { code: err.code } : {}) });
};

purchaseCostsRouter.get("/:id/costs", async (req, res) => {
  if (!canRead(req, res)) return;
  const id = idOf(req.params.id);
  if (!id || !(await purchaseExists(id))) return res.status(404).json({ error: "Purchase not found" });
  res.json({ costs: await listPurchaseCosts(id) });
});

purchaseCostsRouter.get("/:id/landed-preview", async (req, res) => {
  if (!canRead(req, res)) return;
  const id = idOf(req.params.id);
  const preview = id ? await landedPreview(id) : null;
  if (!preview) return res.status(404).json({ error: "Purchase not found" });
  // the cost ledger (plan step C2): the purchase's state and, per line, the average before -> after (or "would be" while it is shadow)
  res.json({ ...preview, ledger: await purchaseLedger(id) });
});

purchaseCostsRouter.post("/:id/costs", async (req, res) => {
  if (!canWrite(req, res)) return;
  const id = idOf(req.params.id);
  if (!id) return res.status(404).json({ error: "Purchase not found" });
  try {
    const { cost, created } = await addPurchaseCost(id, req.body, req.user);
    res.status(created ? 201 : 200).json(cost);
  } catch (err) {
    fail(res, err);
  }
});

purchaseCostsRouter.patch("/:id/costs/:costId", async (req, res) => {
  if (!canWrite(req, res)) return;
  const id = idOf(req.params.id);
  const costId = idOf(req.params.costId);
  if (!id || !costId) return res.status(404).json({ error: "Cost not found" });
  try {
    res.json(await updatePurchaseCost(id, costId, req.body, req.user));
  } catch (err) {
    fail(res, err);
  }
});

purchaseCostsRouter.delete("/:id/costs/:costId", async (req, res) => {
  if (!canWrite(req, res)) return;
  const id = idOf(req.params.id);
  const costId = idOf(req.params.costId);
  if (!id || !costId) return res.status(404).json({ error: "Cost not found" });
  try {
    await deletePurchaseCost(id, costId, req.user);
    res.status(204).end();
  } catch (err) {
    fail(res, err);
  }
});
