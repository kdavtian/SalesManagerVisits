// /api/purchases/:id/costs and /api/purchases/:id/landed-preview -- the extra costs of a purchase and the landed cost per unit they give
// (plan step C1, owner 2026-12-20). C6 (owner 2026-12-21): a cost carries the Cashflow row that paid it ("paid" on add / edit, ?partner on
// delete; paying or linking also needs the Cashflow right: purchaseCashLinkRules.js mayLink). Mounted inside the purchases router (routes/purchases.js), so only who sees the purchases gets here;
// reading also needs seesProductCosts (the purchase costs are product costs), typing needs canEditPurchaseCosts (accountant, operations
// director, CEO, admin). The rules and SQL: products/purchaseCosts.js and shared/purchaseCostAllocation.js.
import { categoryNames } from "../../money/cashCategoryNames.js";
import { Router } from "express";
import { canEditPurchaseCosts, seesProductCosts } from "../../shared/roles.js";
import { addPurchaseCost, landedPreview, listPurchaseCosts, PurchaseCostError, purchaseExists } from "../purchaseCosts.js";
import { purchaseLedger } from "../costLayers.js";
// plan step C6: a cost paid from a Cashflow row (money/purchaseCashLink.js); the Cashflow screen's after-change hook runs after a cash write
import { addCostPaid, cashCandidates, deleteCostPaid, updateCostPaid } from "../../money/purchaseCashLink.js";
import { costForReader, mayLink } from "../../money/purchaseCashLinkRules.js";
import { afterLedgerChange } from "../../money/ledgerIncome.js";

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
// how a cost was paid (its Cashflow row, account, date) is read only by who sees Cashflow (C6 review N6)
const shown = (req, cost) => costForReader(req.user.role, cost);
const fail = (res, err) => {
  if (!(err instanceof PurchaseCostError)) throw err;
  res.status(err.status).json({ error: err.message, ...(err.field ? { field: err.field } : {}), ...(err.code ? { code: err.code } : {}) });
};

purchaseCostsRouter.get("/:id/costs", async (req, res) => {
  if (!canRead(req, res)) return;
  const id = idOf(req.params.id);
  if (!id || !(await purchaseExists(id))) return res.status(404).json({ error: "Purchase not found" });
  res.json({ costs: (await listPurchaseCosts(id)).map((c) => shown(req, c)) });
});

purchaseCostsRouter.get("/:id/landed-preview", async (req, res) => {
  if (!canRead(req, res)) return;
  const id = idOf(req.params.id);
  const preview = id ? await landedPreview(id) : null;
  if (!preview) return res.status(404).json({ error: "Purchase not found" });
  // the cost ledger (plan step C2): the purchase's state and, per line, the average before -> after (or "would be" while it is shadow)
  res.json({ ...preview, costs: preview.costs.map((c) => shown(req, c)), ledger: await purchaseLedger(id) });
});

// "Link a Cashflow row": the unlinked app rows of Goods & import around the purchase's date, closest amount first (?amount_amd=)
purchaseCostsRouter.get("/:id/costs/cash-candidates", async (req, res) => {
  if (!canWrite(req, res)) return;
  if (!mayLink(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = idOf(req.params.id);
  const rows = id ? await cashCandidates(id, { amountAmd: req.query.amount_amd }) : null;
  if (!rows) return res.status(404).json({ error: "Purchase not found" });
  res.json({ entries: rows, category_names: await categoryNames() });
});

const PAY_MODES = ["now", "link"];
purchaseCostsRouter.post("/:id/costs", async (req, res) => {
  if (!canWrite(req, res)) return;
  const id = idOf(req.params.id);
  if (!id) return res.status(404).json({ error: "Purchase not found" });
  try {
    // "Paid now from" / "Link a Cashflow row" (C6); without `paid` (and from an older app) the cost is "Not paid yet", as before
    if (PAY_MODES.includes(req.body?.paid?.mode)) {
      const { cost, created, cashChanged } = await addCostPaid(id, req.body, req.user);
      res.status(created ? 201 : 200).json(shown(req, cost));
      if (cashChanged) afterLedgerChange();
      return;
    }
    const { cost, created } = await addPurchaseCost(id, req.body, req.user);
    res.status(created ? 201 : 200).json(shown(req, cost));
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
    // a linked cost keeps its Cashflow row equal; `paid` pays, links or unlinks (C6)
    const { cost, cashChanged } = await updateCostPaid(id, costId, req.body, req.user);
    res.json(shown(req, cost));
    if (cashChanged) afterLedgerChange();
  } catch (err) {
    fail(res, err);
  }
});

// ?partner=delete removes the Cashflow row that paid it too; anything else (an older app sends nothing) leaves the row, unlinked (C6)
purchaseCostsRouter.delete("/:id/costs/:costId", async (req, res) => {
  if (!canWrite(req, res)) return;
  const id = idOf(req.params.id);
  const costId = idOf(req.params.costId);
  if (!id || !costId) return res.status(404).json({ error: "Cost not found" });
  try {
    const { cashChanged } = await deleteCostPaid(id, costId, req.user, req.query.partner);
    res.status(204).end();
    if (cashChanged) afterLedgerChange();
  } catch (err) {
    fail(res, err);
  }
});
