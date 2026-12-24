// Settings > Excel sync (owner, 2026-12-17): the switches that decide, per kind of data, whether the Excel sync writes it.
// Rules: ../excelSwitches.js. Admin and CEO only (the roles that may pause the sync, roles.js canPauseErpSync).
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canPauseErpSync } from "../../shared/roles.js";
import { isExcelSwitchKey, listExcelSwitches, needsRiskConfirm, setExcelSwitch } from "../excelSwitches.js";
import { MAX_PAGE, canTakeExcelValues, handBackToExcel, isComparableKey, listExcelDifferences, takeExcelValues } from "../excelDifferences.js";
import { mirrorProductsToPlatform } from "../platformMirror.js";
import { excelStopped } from "../excelStopped.js";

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
  // Excel stopped (plan Phase X): turning a switch ON applies Excel's stored values, which stopped on the stop day -- the stock would go
  // back to that old figure and become a new baseline (appStock.js afterStockBaselineSql). Undo "Excel stopped" first if Excel is back.
  if (on && (await excelStopped())) {
    return res.status(409).json({ error: "Excel is marked stopped: its values are old. Undo \"Excel stopped\" in Settings first if Excel is back.", code: "excel_stopped" });
  }
  const result = await setExcelSwitch(key, on, { userId: req.user.id });
  // products changed by Excel's values: the website mirrors the catalogue (one push at a time, ../platformMirror.js)
  if (result.changed > 0 && result.keys.some((k) => k.startsWith("product_"))) mirrorProductsToPlatform();
  // keys = every switch this change set (the five linked books switch together, excelSwitches.js LINKED_BOOKS)
  res.json({ key, on: result.on, changed: result.changed, keys: result.keys });
});

// The differences screen (plan step A3, ../excelDifferences.js): the records where the app and Excel differ for one switch, Excel's value
// next to the app's. Only the switches with something to compare; any other key is 404.
const wholeNumber = (value, fallback) => (/^\d{1,9}$/.test(String(value ?? "")) ? Number(value) : fallback);
excelSwitchesRouter.get("/:key/differences", async (req, res) => {
  const { key } = req.params;
  if (!isComparableKey(key)) return res.status(404).json({ error: "Nothing to compare for this Excel sync switch", code: "not_comparable" });
  const limit = Math.min(Math.max(wholeNumber(req.query.limit, MAX_PAGE), 1), MAX_PAGE);
  res.json(await listExcelDifferences(key, { limit, offset: wholeNumber(req.query.offset, 0) }));
});

// { ids: [record id, ...] } (1 to 200 whole numbers): Excel's stored value for these records only. Works with the switch on or off and
// never changes it. The stock is refused: it follows Excel only as a whole (its switch).
// Excel stopped (plan X1, second review L4): Excel's stored values are old -- neither taken per record nor handed back to (same 409 as the switch)
const EXCEL_OLD = { error: "Excel is marked stopped: its values are old. Undo \"Excel stopped\" in Settings first if Excel is back.", code: "excel_stopped" };

excelSwitchesRouter.post("/:key/take-excel", async (req, res) => {
  const { key } = req.params;
  if (!isComparableKey(key)) return res.status(404).json({ error: "Nothing to compare for this Excel sync switch", code: "not_comparable" });
  if (await excelStopped()) return res.status(409).json(EXCEL_OLD);
  if (!canTakeExcelValues(key)) {
    return res.status(409).json({ error: "The stock follows Excel only as a whole: turn its Excel sync switch on (Settings > Excel sync).", code: "stock_take_not_allowed" });
  }
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_PAGE || !ids.every((id) => Number.isInteger(id) && id > 0 && id <= 2147483647)) {
    return res.status(400).json({ error: `ids must be 1 to ${MAX_PAGE} record ids (whole numbers)`, code: "bad_ids" });
  }
  const result = await takeExcelValues(key, [...new Set(ids)], { userId: req.user.id });
  if (result.changed > 0 && key.startsWith("product_")) mirrorProductsToPlatform();
  res.json({ key, changed: result.changed, ids: result.ids });
});

// { ids: [product id, ...] } (1 to 200): products whose prices are set in the app (an approved price proposal, plan step B6) follow Excel's
// price sync again; where the company switch is on, Excel's stored prices are taken now (../excelDifferences.js handBackToExcel).
excelSwitchesRouter.post("/product_prices/hand-back", async (req, res) => {
  if (await excelStopped()) return res.status(409).json(EXCEL_OLD);
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_PAGE || !ids.every((id) => Number.isInteger(id) && id > 0 && id <= 2147483647)) {
    return res.status(400).json({ error: `ids must be 1 to ${MAX_PAGE} product ids (whole numbers)`, code: "bad_ids" });
  }
  const result = await handBackToExcel([...new Set(ids)], { userId: req.user.id });
  if (result.changed > 0) mirrorProductsToPlatform();
  res.json({ changed: result.changed, ids: result.ids });
});
