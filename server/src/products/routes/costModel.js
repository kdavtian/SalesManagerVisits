// The company cost model (docs/data-simplification-plan.md step B1): the one set of rates behind every landing cost, net cost and margin.
// Rules, storage and history: ../costModelStore.js. Read by the roles that see product costs (roles.js seesProductCosts: the same people
// who can open the calculator); changed by admin, CEO and accountant (roles.js canEditCostModel).
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canEditCostModel, seesProductCosts } from "../../shared/roles.js";
import { CostModelError, getCostModelInfo, listCostModelHistory, setCostModel } from "../costModelStore.js";

export const costModelRouter = Router();
costModelRouter.use(requireAuth);

const requireCostReader = (req, res, next) => (seesProductCosts(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const requireCostEditor = (req, res, next) => (canEditCostModel(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));

// { model, defaults, version, can_edit, changed_at, changed_by_name }
costModelRouter.get("/", requireCostReader, async (req, res) => {
  res.json({ ...(await getCostModelInfo()), can_edit: canEditCostModel(req.user.role) });
});

// { patch: { key: value | null, ... }, version? }: only the values that change (null = back to the built-in value); `version` = the one
// the person was looking at, so a save over somebody else's newer change is refused (409) instead of silently undoing it.
costModelRouter.put("/", requireCostEditor, async (req, res) => {
  const { patch, version } = req.body ?? {};
  if (version !== undefined && version !== null && !Number.isInteger(version)) return res.status(400).json({ error: "version must be a whole number" });
  try {
    const saved = await setCostModel(patch, { userId: req.user.id, expectedVersion: version ?? null });
    res.json({ ...(await getCostModelInfo()), can_edit: true, changes: saved.changes, recalculated: saved.recalculated });
  } catch (err) {
    if (err instanceof CostModelError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  }
});

// Who changed which value, when, from what to what (newest first).
costModelRouter.get("/history", requireCostEditor, async (_req, res) => res.json({ history: await listCostModelHistory() }));
