// Customer volume potential (../volumePotential.js): the card's data, its save, its history, and the product-line catalogue.
// Access is the same rule as the prospect level on the same card (customers.js potentialAccess): management (canManagePotentialAll) any
// customer, a sales manager only his own customers (customerAccess.js ownsCustomerRow). The catalogue is read by everyone signed in and changed by management.
import express, { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { pool } from "../../db/pool.js";
import { canManagePotentialAll, canEditCustomerPotential, canRequestPotentialLine } from "../../shared/roles.js";
import { canAccessReport } from "../../reports/reports.js";
import { ownsCustomerRow } from "../customerAccess.js";
import { customerActuals, actualsWindow, walletOf, skuMappings, saveSkuMapping, saveSkuMappingsBulk, clearSkuMappings, kgLineIds } from "../volumeActuals.js";
import { buildOpportunities } from "../volumeOpportunities.js";
import { loadVolumePotential, saveVolumePotential, volumePotentialHistory, VolumePotentialError, SERVICES, VEHICLES } from "../volumePotential.js";
import { activeLines, saveLine, requestLine, approveLine, retireLine } from "../volumePotentialLines.js";

export const volumePotentialRouter = Router();
volumePotentialRouter.use(requireAuth);
volumePotentialRouter.use(express.json());

async function access(req, res) {
  const id = Number(req.params.id);
  const { rows: [c] } = Number.isInteger(id) && id > 0 ? await pool.query("SELECT id, assigned_manager_id, sales_channel, erp_customer_id FROM customers WHERE id = $1", [id]) : { rows: [] };
  if (!c) return res.status(404).json({ error: "Customer not found" }), null;
  if (canEditCustomerPotential(req.user, await ownsCustomerRow(req.user, c))) return c;
  return res.status(403).json({ error: "Not allowed" }), null;
}
const failed = (res, err) =>
  err instanceof VolumePotentialError ? res.status(err.status).json({ error: err.message, ...(err.needs_merge ? { needs_merge: true, customers: err.customers } : {}) }) : null;

// The catalogue and the option lists (one request for the sheet): the lines this person may pick (approved + the ones they added that still
// wait). ?all=1 (management, Settings) every line not deleted, the waiting ones first, with how many customers have litres on each.
// `brands: []`: the old sheet (a phone not yet updated) draws a chip per brand and needs the list to be there.
volumePotentialRouter.get("/lines", async (req, res) => {
  const all = req.query.all === "1" && canManagePotentialAll(req.user.role);
  res.json({
    lines: await activeLines(pool, { all, userId: req.user.id }),
    services: SERVICES,
    vehicles: VEHICLES,
    brands: [],
    can_edit_lines: canManagePotentialAll(req.user.role),
    can_add_lines: canRequestPotentialLine(req.user.role),
  });
});
const lineIdOf = (req, res) => {
  const id = Number(req.params.lineId);
  if (Number.isInteger(id) && id > 0) return id;
  res.status(400).json({ error: "Bad line" });
  return null;
};
const run = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (!failed(res, err)) throw err;
  }
};
const management = (req, res) => (canManagePotentialAll(req.user.role) ? true : (res.status(403).json({ error: "Not allowed" }), false));

volumePotentialRouter.post(
  "/lines",
  run(async (req, res) => {
    if (!management(req, res)) return;
    const r = await saveLine(null, req.body);
    clearSkuMappings();
    res.status(201).json(r);
  })
);
// POST /lines/request { name } -- a rep adds an oil type on the sheet: usable at once by them, waiting for management in Settings
volumePotentialRouter.post(
  "/lines/request",
  run(async (req, res) => {
    if (!canRequestPotentialLine(req.user.role)) return res.status(403).json({ error: "Not allowed" });
    const r = await requestLine(req.body?.name, req.user.id, { approve: canManagePotentialAll(req.user.role) });
    res.status(r.created ? 201 : 200).json(r);
  })
);
volumePotentialRouter.put(
  "/lines/:lineId",
  run(async (req, res) => {
    if (!management(req, res)) return;
    const id = lineIdOf(req, res);
    if (!id) return;
    const r = await saveLine(id, req.body);
    clearSkuMappings();
    res.json(r);
  })
);
volumePotentialRouter.post(
  "/lines/:lineId/approve",
  run(async (req, res) => {
    if (!management(req, res)) return;
    const id = lineIdOf(req, res);
    if (!id) return;
    res.json(await approveLine(id, req.user.id));
  })
);
// POST /lines/:id/retire { into, remove } -- switch off (remove false) or delete (true; also how a waiting line is turned down). With
// customers' litres on it, `into` is required: they move to that line (409 needs_merge without it).
volumePotentialRouter.post(
  "/lines/:lineId/retire",
  run(async (req, res) => {
    if (!management(req, res)) return;
    const id = lineIdOf(req, res);
    if (!id) return;
    const into = req.body?.into == null || req.body.into === "" ? null : Number(req.body.into);
    if (into !== null && !(Number.isInteger(into) && into > 0)) return res.status(400).json({ error: "Bad line" });
    const r = await retireLine(id, { into, remove: req.body?.remove === true, userId: req.user.id });
    clearSkuMappings();
    res.json(r);
  })
);

volumePotentialRouter.get("/customers/:id", async (req, res) => {
  const c = await access(req, res);
  if (!c) return;
  const data = await loadVolumePotential(c.id);
  // phase 2: what the customer really buys per line (the last 3 whole months, ERP), share of wallet and gap
  const window = actualsWindow();
  const act = (await customerActuals([c.id], pool, { window })).get(c.id) ?? { by_line: {}, total: 0, unmapped: 0 };
  res.json({ ...data, actuals: { ...act, window, has_erp: Boolean(c.erp_customer_id) }, wallet: walletOf(data, act, { kgLines: await kgLineIds(pool) }) });
});
volumePotentialRouter.put("/customers/:id", async (req, res) => {
  const c = await access(req, res);
  if (!c) return;
  try {
    res.json(await saveVolumePotential(c.id, req.user.id, req.body ?? {}));
  } catch (err) {
    if (!failed(res, err)) throw err;
  }
});
volumePotentialRouter.get("/customers/:id/history", async (req, res) => {
  const c = await access(req, res);
  if (!c) return;
  res.json(await volumePotentialHistory(c.id));
});

// ---- phase 2: products -> lines (management), the Opportunities report --------------------------------------------------------------
// GET /skus?status=unmapped|all : every product sold in the last 12 months with its line (or why it has none); the unmapped count
volumePotentialRouter.get("/skus", async (req, res) => {
  if (!canManagePotentialAll(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const all = await skuMappings(pool);
  const counts = { unmapped: 0, auto: 0, manual: 0, not_a_line: 0 };
  for (const m of all) counts[m.status] += 1;
  const rows = req.query.status === "all" ? all : all.filter((m) => m.status === "unmapped");
  rows.sort((a, b) => b.qty_12m - a.qty_12m || String(a.name).localeCompare(String(b.name)));
  res.json({ counts, skus: rows });
});
// POST /skus/bulk { keys: [...], line_id | not_a_line: true } -- several products to one line (management)
volumePotentialRouter.post("/skus/bulk", async (req, res) => {
  if (!canManagePotentialAll(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  try {
    const r = await saveSkuMappingsBulk(req.body?.keys, req.user.id, req.body ?? {});
    clearSkuMappings();
    res.json(r);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    throw err;
  }
});
// PUT /skus/:key { line_id | null, not_a_line, litres_per_unit | null } -- all empty = back to the rules
volumePotentialRouter.put("/skus/:key", async (req, res) => {
  if (!canManagePotentialAll(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  try {
    const r = await saveSkuMapping(req.params.key, req.user.id, req.body ?? {});
    clearSkuMappings();
    res.json(r);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    throw err;
  }
});
// GET /opportunities?region_sub&lines&reps&services (comma-separated)
volumePotentialRouter.get("/opportunities", async (req, res) => {
  if (!(await canAccessReport(req.user.role, "volume_opportunities"))) return res.status(403).json({ error: "Not allowed" });
  // a sales manager sees their own customers only; any other role the report is given to sees the company (like the litres report)
  const scopeUserId = req.user.role === "sales_manager" ? req.user.id : null;
  res.json(await buildOpportunities({ query: req.query, scopeUserId }));
});
