// The Sales funnel screen (Vaghinak - Sales Expert, step 1): every open customer with its stage (team/vaghinak/funnel.js), how long it has stood
// there, and this month's moves between stages. Management only for now (the people who see all performance); the reps get their own
// customers' next steps in step 2.
import express, { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { seesAllPerformance, editsVaghinakSettings } from "../../shared/roles.js";
import { pool, runLongWork } from "../../db/pool.js";
import { computeFunnel } from "../vaghinak/funnel.js";
import { computeNextSteps, runWeeklyPicks } from "../vaghinak/nextSteps.js";
import { getVaghinakSettings } from "../vaghinak/settings.js";
import { mondayOf } from "../vaghinak/digest.js";
import { latestStrategy, generateStrategy, claimStrategyRun, isStrategistConfigured } from "../vaghinak/strategist.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

export const funnelRouter = Router();
funnelRouter.use(requireAuth);
funnelRouter.use((req, res, next) => (seesAllPerformance(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

funnelRouter.get("/", async (_req, res) => {
  const settings = await getVaghinakSettings();
  const funnel = await computeFunnel({ settings });
  const { cfg, customers } = funnel;
  const [{ rows: since }, { rows: moves }, steps, { rows: picks }] = await Promise.all([
    pool.query("SELECT customer_id, since FROM customer_funnel_stage"),
    // this calendar month's moves, per customer (the screen counts only the customers its filters show)
    pool.query(
      `SELECT customer_id, from_stage, to_stage FROM customer_funnel_moves
       WHERE moved_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Yerevan') AT TIME ZONE 'Asia/Yerevan')`
    ),
    computeNextSteps({ funnel }),
    // this week's picks (the latest Monday that has any)
    pool.query(
      `SELECT p.customer_id, p.rep_id, p.kind, p.params, p.value, p.week_start::text AS week_start, p.task_id, t.status AS task_status
       FROM sales_step_picks p LEFT JOIN tasks t ON t.id = p.task_id
       WHERE p.week_start = (SELECT MAX(week_start) FROM sales_step_picks) ORDER BY p.rep_id, p.value DESC`
    ),
  ]);
  const stepOf = new Map(steps.map((s) => [s.customer.id, { kind: s.kind, params: s.params, value: s.value }]));
  const sinceOf = new Map(since.map((r) => [r.customer_id, r.since]));
  res.json({
    settings: cfg,
    app_sales: Boolean(funnel.app_sales), // Excel stopped (plan X5c): the app's delivered sales count too
    steps_mode: settings.salesStepsMode,
    week: mondayOf(yerevanToday()),
    picks,
    moves,
    customers: customers.map((c) => ({
      id: c.id,
      name: c.name,
      rep_id: c.rep_id,
      rep_name: c.rep_name,
      region: c.region,
      tier: c.tier,
      potential_level: c.potential_level,
      stage: c.stage,
      progress: c.progress,
      next: c.next,
      groups: c.groups,
      litres_month: c.litres_month,
      expected_volume_l: c.expected_volume_l === null ? null : Number(c.expected_volume_l),
      share: c.share ?? null,
      since: sinceOf.get(c.id) ?? null,
      step: stepOf.get(c.id) ?? null,
    })),
  });
});

// The customer's whole monthly need in litres (stage 4 measures our share of it). Until now only a potential customer's sheet wrote it, so a
// tiered customer had no way to get one (review 2026-11-15): management writes it here. 0 / empty clears it.
funnelRouter.put("/customers/:id/expected-volume", express.json(), async (req, res) => {
  const id = Number(req.params.id);
  const raw = req.body?.expected_volume_l;
  const value = raw === null || raw === "" || raw === undefined ? null : Number(raw);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid customer" });
  if (value !== null && !(value >= 0 && value <= 1e6)) return res.status(400).json({ error: "Litres per month: 0 to 1,000,000" });
  const { rowCount } = await pool.query("UPDATE customers SET expected_volume_l = $2, expected_volume_at = now(), expected_volume_by = $3 WHERE id = $1", [id, value || null, req.user.id]);
  if (!rowCount) return res.status(404).json({ error: "Customer not found" });
  res.json({ id, expected_volume_l: value || null });
});

// Management can make this week's picks now (the first week, or after changing the rules) instead of waiting for Monday; once a week.
funnelRouter.post("/picks/run", async (req, res) => {
  if (!editsVaghinakSettings(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json(await runLongWork(() => runWeeklyPicks(new Date(), pool, { force: true })));
});

// The weekly AI market strategy (strategist.js): management reads it; the people who edit Vaghinak's settings can generate it now. The run is
// claimed here (409 while one runs, 429 within an hour of the last one, 409 when switched off) and written in the background: it can take a
// minute or two, longer than the proxy waits, so the screen polls GET until the run is done.
funnelRouter.get("/strategy", async (_req, res) => {
  const settings = await getVaghinakSettings();
  const { report, run } = await latestStrategy();
  res.json({ configured: isStrategistConfigured(), mode: settings.mode === "off" ? "off" : settings.strategistMode, report, run });
});
funnelRouter.post("/strategy/run", async (req, res) => {
  if (!editsVaghinakSettings(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  if (!isStrategistConfigured()) return res.status(503).json({ error: "The OpenAI key is not set on the server", code: "not_configured" });
  const settings = await getVaghinakSettings();
  if (settings.mode === "off" || settings.strategistMode === "off") return res.status(409).json({ error: "The weekly strategy is switched off", code: "off" });
  let runId;
  try {
    runId = await claimStrategyRun({ userId: req.user.id, manual: true });
  } catch (err) {
    return res.status(err.status ?? 500).json({ error: err.message, code: err.code });
  }
  generateStrategy({ userId: req.user.id, runId }).catch((err) => console.error("Sales strategy failed:", err.message));
  res.status(202).json({ run: { id: runId, status: "running" } });
});
