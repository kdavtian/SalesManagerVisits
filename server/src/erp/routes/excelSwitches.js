// Settings > Excel sync (owner, 2026-12-17): the switches that decide, per kind of data, whether the Excel sync writes it.
// Rules: ../excelSwitches.js. Admin and CEO only (the roles that may pause the sync, roles.js canPauseErpSync).
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canPauseErpSync } from "../../shared/roles.js";
import { isExcelSwitchKey, listExcelSwitches, needsRiskConfirm, setExcelSwitch } from "../excelSwitches.js";
import { syncProductsAndWholesaleCustomersToPlatform } from "../platformSync.js";

export const excelSwitchesRouter = Router();
excelSwitchesRouter.use(requireAuth);
excelSwitchesRouter.use((req, res, next) => (canPauseErpSync(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

excelSwitchesRouter.get("/", async (_req, res) => res.json(await listExcelSwitches()));

// { on: true | false, confirm_risk?: true }. Turning off a raw-data switch or the stock switch needs confirm_risk: the app cannot yet
// replace that data, and the screen says so before it sends the confirmation. One of the five linked books switches all five.
excelSwitchesRouter.put("/:key", async (req, res) => {
  const { key } = req.params;
  if (!isExcelSwitchKey(key)) return res.status(404).json({ error: "Unknown Excel sync switch" });
  const on = req.body?.on;
  if (typeof on !== "boolean") return res.status(400).json({ error: "on must be true or false" });
  if (!on && needsRiskConfirm(key) && req.body?.confirm_risk !== true) return res.status(400).json({ error: "confirm_risk_required" });
  const result = await setExcelSwitch(key, on, { userId: req.user.id });
  // products changed by "take Excel's": the website mirrors the catalogue (as after an upload); best effort, never blocks the answer
  if (result.changed > 0 && result.keys.some((k) => k.startsWith("product_")) && process.env.NODE_ENV !== "test") {
    syncProductsAndWholesaleCustomersToPlatform().catch((err) => console.error("Platform sync failed:", err.message));
  }
  // keys = every switch this change set (the five linked books switch together, excelSwitches.js LINKED_BOOKS)
  res.json({ key, on: result.on, changed: result.changed, keys: result.keys });
});
