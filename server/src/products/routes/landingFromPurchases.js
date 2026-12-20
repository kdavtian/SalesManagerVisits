// /api/settings/landing-from-purchases -- the company switch "Landed cost from purchases" (plan step C2, owner 2026-12-20): off = the cost
// ledger computes the moving averages in the shadow; on = they become the products' landing cost. Settings > Finance, beside the Cost
// model, and the same people change it: admin, CEO and accountant (roles.js canEditCostModel; owner decision 2). Rules: ../costLayers.js.
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canEditCostModel } from "../../shared/roles.js";
import { ledgerStatus, setLandingFromPurchases } from "../costLayers.js";

export const landingFromPurchasesRouter = Router();
landingFromPurchasesRouter.use(requireAuth);
landingFromPurchasesRouter.use((req, res, next) => (canEditCostModel(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

// { on, since, ledger_from, changed_at, changed_by_name, products_with_layers, layers, differ, products: [{ id, name, landing_now, average_amd,
//   excel_amd, layers, would_change }] }
landingFromPurchasesRouter.get("/", async (_req, res) => {
  res.json(await ledgerStatus());
});

// { on: true | false } -> the status as above, + changed (how many products' landing cost moved)
landingFromPurchasesRouter.put("/", async (req, res) => {
  if (typeof req.body?.on !== "boolean") return res.status(400).json({ error: "on must be true or false" });
  const { changed } = await setLandingFromPurchases(req.body.on, req.user);
  res.json({ ...(await ledgerStatus()), changed });
});
