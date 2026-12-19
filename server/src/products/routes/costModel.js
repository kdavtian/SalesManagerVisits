// The company cost model (docs/data-simplification-plan.md step B1): the one set of rates behind every landing cost, net cost and margin.
// Rules, storage and history: ../costModelStore.js. Read by the roles that see product costs (roles.js seesProductCosts: the same people
// who can open the calculator); changed by admin, CEO and accountant (roles.js canEditCostModel).
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canEditCostModel, seesProductCosts } from "../../shared/roles.js";
import { CostModelError, getCostModelInfo, listCostModelHistory, setCostModel } from "../costModelStore.js";
import { OverheadError, isMapped, overheadRules, setItemFrozen } from "../overheadState.js";
import { confirmProposal, overheadStatus, rejectProposal, runOverheadMeasurement } from "../overheadFromLedger.js";

export const costModelRouter = Router();
costModelRouter.use(requireAuth);

const requireCostReader = (req, res, next) => (seesProductCosts(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const requireCostEditor = (req, res, next) => (canEditCostModel(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));

// Which overhead items the ledger measures and which are frozen (plan step B5): for the editors only (the others see values only).
async function ledgerFlags() {
  const rules = await overheadRules();
  const list = [...rules.values()];
  return { measured: list.filter(isMapped).map((r) => r.item_id), frozen: list.filter((r) => isMapped(r) && r.frozen).map((r) => r.item_id) };
}
async function infoFor(role) {
  const canEdit = canEditCostModel(role);
  return { ...(await getCostModelInfo()), can_edit: canEdit, ...(canEdit ? { ledger: await ledgerFlags() } : {}) };
}

// { model, defaults, version, can_edit, changed_at, changed_by_name, changed_source, ledger? }
costModelRouter.get("/", requireCostReader, async (req, res) => {
  res.json(await infoFor(req.user.role));
});

// { patch: { key: value | null, ... }, version? }: only the values that change (null = back to the built-in value); `version` = the one
// the person was looking at, so a save over somebody else's newer change is refused (409) instead of silently undoing it.
costModelRouter.put("/", requireCostEditor, async (req, res) => {
  const { patch, version } = req.body ?? {};
  if (version !== undefined && version !== null && !Number.isInteger(version)) return res.status(400).json({ error: "version must be a whole number" });
  try {
    const saved = await setCostModel(patch, { userId: req.user.id, expectedVersion: version ?? null });
    // frozen: the measured overhead items this edit froze (a value typed by hand is kept by the monthly ledger run)
    res.json({ ...(await infoFor(req.user.role)), changes: saved.changes, recalculated: saved.recalculated, frozen: saved.frozen });
  } catch (err) {
    if (err instanceof CostModelError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  }
});

// Who changed which value, when, from what to what (newest first).
costModelRouter.get("/history", requireCostEditor, async (_req, res) => res.json({ history: await listCostModelHistory() }));

// ---- overhead items measured from the cash ledger every month (plan step B5; rules: ../overheadFromLedger.js) ----------------------------
// Editors only (admin, CEO, accountant): the breakdown holds the company's 12-month spend per category.
const sendOverheadError = (res, err) => {
  if (err instanceof OverheadError || err instanceof CostModelError) return res.status(err.status).json({ error: err.message, code: err.code });
  throw err;
};

// { rules, last_run, pending, change_limit_pct, next_window }
costModelRouter.get("/overhead", requireCostEditor, async (_req, res) => res.json(await overheadStatus()));

// "Recalculate now": the same run as the 1st of the month (25 % rule, frozen items kept), by this person.
costModelRouter.post("/overhead/recalculate", requireCostEditor, async (req, res) => {
  try {
    const run = await runOverheadMeasurement({ trigger: "manual", userId: req.user.id });
    res.json({ run: { id: run.run_id, status: run.status, applied: run.applied, pending: run.pending }, ...(await overheadStatus()) });
  } catch (err) {
    sendOverheadError(res, err);
  }
});

// { frozen: true | false }
costModelRouter.put("/overhead/items/:itemId/freeze", requireCostEditor, async (req, res) => {
  try {
    await setItemFrozen(req.params.itemId, req.body?.frozen, { userId: req.user.id });
    res.json(await overheadStatus());
  } catch (err) {
    sendOverheadError(res, err);
  }
});

costModelRouter.post("/overhead/proposals/:id/confirm", requireCostEditor, async (req, res) => {
  try {
    await confirmProposal(req.params.id, { userId: req.user.id });
    res.json(await overheadStatus());
  } catch (err) {
    sendOverheadError(res, err);
  }
});

costModelRouter.post("/overhead/proposals/:id/reject", requireCostEditor, async (req, res) => {
  try {
    await rejectProposal(req.params.id, { userId: req.user.id });
    res.json(await overheadStatus());
  } catch (err) {
    sendOverheadError(res, err);
  }
});
