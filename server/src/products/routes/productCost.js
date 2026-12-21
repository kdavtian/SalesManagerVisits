// The product page's "Cost" card (docs/data-simplification-plan.md step B3). Rules and history: ../productCost.js, ../productCostLog.js.
// Read by the roles that see product costs (roles.js seesProductCosts), exactly like the cost fields of GET /api/products/:id; the live
// preview of an edit by the people who may edit the product (canManageProducts, the gate of PATCH /api/products/:id, which does the save:
// one writer, the "from Excel" lock and the landing recalculation stay there). Mounted on /api/products before productsRouter.
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canEditCostModel, canManageProducts, seesProductCosts } from "../../shared/roles.js";
import { CostInputError, previewProductCost, productCostBreakdown } from "../productCost.js";
import { productCostHistory } from "../costHistory.js";
import { CostOpeningError, correctOpening } from "../costOpening.js";

export const productCostRouter = Router();
// (the login is checked per route, not router.use: this router sits in front of every /api/products request and must not add a session
// lookup to the catalog's own requests)

const isId = (v) => /^\d{1,9}$/.test(String(v));
/** Who may change a product's cost inputs from the card: the product's editors who see its costs. */
export const editsProductCost = (role) => canManageProducts(role) && seesProductCosts(role);
const requireCostReader = (req, res, next) => (seesProductCosts(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const requireCostEditor = (req, res, next) => (editsProductCost(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));

// { source, landing_amd, breakdown, comparison, stale, net, inputs, excel_locked, history (newest 50), can_edit, ... }
productCostRouter.get("/:id/cost", requireAuth, requireCostReader, async (req, res, next) => {
  if (!isId(req.params.id)) return next();
  const card = await productCostBreakdown(Number(req.params.id));
  // an inactive product is for the product managers only, as on the product page itself
  if (!card || (!card.active && !canManageProducts(req.user.role))) return res.status(404).json({ error: "Product not found" });
  res.json({ ...card, can_edit: editsProductCost(req.user.role) });
});

// "How this cost was built" (plan step C3): the opening, every receipt of the cost ledger in chain order, the average's changes. The same
// readers as the card. { on, used, landing_amd, average_amd, workbook_amd, excel_beside_amd, opening, layers, changes, ... } (../costHistory.js)
productCostRouter.get("/:id/cost-history", requireAuth, requireCostReader, async (req, res, next) => {
  if (!isId(req.params.id)) return next();
  const h = await productCostHistory(Number(req.params.id));
  if (!h || (!h.active && !canManageProducts(req.user.role))) return res.status(404).json({ error: "Product not found" });
  res.json({ ...h, can_edit_opening: canEditCostModel(req.user.role) });
});

// Correct (or set) the product's opening (plan step C4, owner decision C-2): admin, CEO and accountant (roles.js canEditCostModel), others 403.
// { avg_amd: whole AMD > 0, note: required, seen_avg: the value the person saw (null = none) } -> the sheet again (as GET cost-history).
// 400 bad_amount / note_required, 404, 409 opening_changed (someone changed it since), 409 busy (the ledger's lock wait; app.js).
productCostRouter.put("/:id/cost-opening", requireAuth, (req, res, next) => (canEditCostModel(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })), async (req, res, next) => {
  if (!isId(req.params.id)) return next();
  try {
    await correctOpening(Number(req.params.id), req.body ?? {}, req.user);
  } catch (err) {
    if (err instanceof CostOpeningError) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    throw err;
  }
  const h = await productCostHistory(Number(req.params.id));
  res.json({ ...h, can_edit_opening: true });
});

// { pack_cost_usd?, items_per_pack?, pack_netto_kg?, size_l? } (null = empty) -> the card as it would be after saving them. Saves nothing.
productCostRouter.post("/:id/cost/preview", requireAuth, requireCostEditor, async (req, res, next) => {
  if (!isId(req.params.id)) return next();
  try {
    const card = await previewProductCost(Number(req.params.id), req.body ?? {});
    if (!card) return res.status(404).json({ error: "Product not found" });
    res.json(card);
  } catch (err) {
    if (err instanceof CostInputError) return res.status(400).json({ error: err.message });
    throw err;
  }
});
