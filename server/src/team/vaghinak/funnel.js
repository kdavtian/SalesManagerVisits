// Vaghinak - Sales Expert, step 1 (owner, 2026-11-15): the sales funnel. Every open customer stands on one of four stages:
//   1 Potential   - a potential customer, moved through the potential levels No / Low / Real / High (customers.potential_level 1-4);
//   2 Customer    - buys from us and has a tier (Bronze / Silver / Gold);
//   3 Assortment  - buys enough product GROUPS from us (engine oil, transmission, brake fluid, hydraulic, antifreeze, grease, EV fluids) in the
//                   last N days for its tier (settings: Bronze 2, Silver 4, Gold 6 by default);
//   4 Our share   - (and stage 3) our litres per month over the same window reach X % of the customer's whole monthly need, the "expected
//                   volume" the rep writes on the customer (setting, 60 % by default). No expected volume = stage 4 cannot be measured yet.
// Sales come from the Excel order lines (the trusted truth) -- and, once the Excel stopped (plan X5c), also the app's delivered sales
// (funnelAppLines.js: reports/appSaleLines.js, the delivered basis). Competitors and closed customers are not on the funnel.
// Each customer also gets its progress towards the NEXT stage (0-100 %), and the funnel remembers every move up or down (funnel job).
import { pool } from "../../db/pool.js";
import { getVaghinakSettings, DEFAULTS as VAGHINAK_DEFAULTS } from "./settings.js";
import { LITRE_RULE_VERSION } from "../../../../client/public/js/shared/liters.js";
import { funnelAppLines, appLinesSql, NO_APP_LINES } from "./funnelAppLines.js";

// Product group of a catalog product, from its workbook family -- the same rule as the app's catalog (client productBrowse.js productCategory):
// the named non-engine families are their own group, Castrol ON is EV fluids, "Transmission oils" is Transmission, every other family is engine oil.
// Merch and Other are not oil groups and never count.
export const PRODUCT_GROUPS = ["Engine oil", "Transmission", "Brake fluid", "Hydraulic", "Antifreeze", "Grease", "EV fluids"];
export const PRODUCT_GROUP_SQL = (family) => `(CASE
  WHEN lower(trim(coalesce(${family}, ''))) = 'on' THEN 'EV fluids'
  WHEN lower(trim(coalesce(${family}, ''))) IN ('transmission', 'transmission oils') THEN 'Transmission'
  WHEN lower(trim(coalesce(${family}, ''))) = 'brake fluid' THEN 'Brake fluid'
  WHEN lower(trim(coalesce(${family}, ''))) = 'hydraulic' THEN 'Hydraulic'
  WHEN lower(trim(coalesce(${family}, ''))) = 'antifreeze' THEN 'Antifreeze'
  WHEN lower(trim(coalesce(${family}, ''))) = 'grease' THEN 'Grease'
  WHEN lower(trim(coalesce(${family}, ''))) = 'ev fluids' THEN 'EV fluids'
  WHEN lower(trim(coalesce(${family}, ''))) IN ('merch', 'other') THEN NULL
  ELSE 'Engine oil' END)`;

// "4L" / "4" / "0.5L" -> litres; anything else 0 (the same rule as Ask KAD's sales tool).
// an ERP line's litres: the one rule of migration 255 (line_liters; costModel.js lineLiters)
const SIZE_SQL = (col) => `line_liters(${col})`;

// (the numbers live with Vaghinak's other settings, editable on his page)
export const FUNNEL_DEFAULTS = Object.fromEntries(Object.entries(VAGHINAK_DEFAULTS).filter(([k]) => k.startsWith("funnel")));

export function funnelSettingsOf(settings = {}) {
  const pick = (k) => (Number.isFinite(Number(settings[k])) && Number(settings[k]) > 0 ? Number(settings[k]) : FUNNEL_DEFAULTS[k]);
  return {
    groupsTarget: { bronze: pick("funnelGroupsBronze"), silver: pick("funnelGroupsSilver"), gold: pick("funnelGroupsGold") },
    sharePct: Math.min(pick("funnelSharePct"), 100),
    windowDays: Math.min(pick("funnelWindowDays"), 365),
  };
}

const clampPct = (n) => Math.max(0, Math.min(100, Math.round(n)));

// Where one customer stands. Pure: the numbers in, the stage and the progress out (unit-tested).
//   c: { tier, potential_level, groups, litres_month, expected_volume_l }
export function stageOf(c, cfg) {
  if (c.tier === "potential") {
    const level = Number(c.potential_level) || 0; // 0 = not assessed yet
    return { stage: 1, progress: clampPct((level / 4) * 100), next: "first_order" };
  }
  const target = cfg.groupsTarget[c.tier] ?? cfg.groupsTarget.bronze;
  const groups = Number(c.groups) || 0;
  if (groups < target) return { stage: 2, progress: clampPct((groups / target) * 100), next: "more_groups" };
  const expected = Number(c.expected_volume_l) || 0;
  if (!(expected > 0)) return { stage: 3, progress: null, next: "expected_volume_missing" };
  const share = ((Number(c.litres_month) || 0) / expected) * 100;
  if (share < cfg.sharePct) return { stage: 3, progress: clampPct((share / cfg.sharePct) * 100), share: Math.round(share), next: "more_share" };
  return { stage: 4, progress: 100, share: Math.round(share), next: "keep" };
}

// Every open, non-competitor customer with its stage. app_sales: true when the app's delivered sales counted (the Excel is stopped).
// Each Excel line goes to every customer with its Customer ID (as before); an app line to its own customer (also one without an ID).
export async function computeFunnel({ db = pool, settings } = {}) {
  const cfg = funnelSettingsOf(settings ?? (await getVaghinakSettings(db)));
  const app = await funnelAppLines(db, cfg.windowDays);
  const { rows } = await db.query(
    `WITH lines AS (
       SELECT lc.id AS customer_id,
              -- only lines of a catalog product, bought (not returned), say which group they are
              CASE WHEN p.id IS NOT NULL AND l.qty > 0 THEN ${PRODUCT_GROUP_SQL("p.family")} END AS grp,
              l.qty * ${SIZE_SQL("l.size_l")} AS litres
       FROM erp_order_lines l
       JOIN customers lc ON lc.erp_customer_id = l.erp_customer_id
       LEFT JOIN products p ON p.erp_product_id = l.product_id
       WHERE l.order_date > (now() AT TIME ZONE 'Asia/Yerevan')::date - $1::int
       UNION ALL
       SELECT a.customer_id, CASE WHEN a.product_id IS NOT NULL THEN ${PRODUCT_GROUP_SQL("a.family")} END, a.liters::numeric
       FROM ${appLinesSql(2)}
     ), sales AS (
       SELECT customer_id, COUNT(DISTINCT grp) AS groups, COALESCE(SUM(litres), 0) AS litres FROM lines GROUP BY customer_id
     )
     SELECT c.id, c.name, c.erp_customer_id, c.customer_tier AS tier, c.potential_level, c.expected_volume_l, c.region, c.subregion,
            c.assigned_manager_id AS rep_id, u.name AS rep_name,
            COALESCE(s.groups, 0)::int AS groups, COALESCE(s.litres, 0)::float8 AS litres
     FROM customers c
     LEFT JOIN users u ON u.id = c.assigned_manager_id
     LEFT JOIN sales s ON s.customer_id = c.id
     WHERE c.closed_at IS NULL AND c.customer_tier IS DISTINCT FROM 'competitor'
     ORDER BY c.name`,
    [cfg.windowDays, ...(app ?? NO_APP_LINES)]
  );
  const months = cfg.windowDays / 30;
  return {
    cfg,
    app_sales: Boolean(app),
    customers: rows.map((r) => {
      const litresMonth = Math.round((r.litres / months) * 10) / 10;
      return { ...r, litres_month: litresMonth, ...stageOf({ ...r, litres_month: litresMonth }, cfg) };
    }),
  };
}

// The one-off repair of the moves the Excel stop faked (owner, 2026-12-27: "delete wrong moves"). From the last Excel day on, the job counted
// no app sale, so every 3 hours customers fell a stage as their Excel lines left the window, and each fall reset their "since". With the
// fixed count (`stages`: customer id -> stage now) a downward move logged from REPAIR_FROM_DAY on is
//   - deleted when the customer stands at or above its `from` stage now (the fixed count would not have moved it);
//   - shortened to the stage now when that lies between `to` and `from` (4 -> 2 but 3 now: the fall was 4 -> 3);
//   - kept otherwise (a real fall: a tier change, an expected volume raised ...).
// A customer whose stored stage is below the fixed one gets the fixed stage back with the `since` it had before the first deleted move: the
// newest move still logged before it, else (no move before) when the funnel first recorded it (stage 1: the customer's creation; later
// stages: FUNNEL_START_DAY, the funnel's first run, or the creation when later). Up moves are never touched. Idempotent: a second run finds
// nothing to delete or shorten and every stored stage already the fixed one. Runs inside the caller's transaction.
export const REPAIR_FROM_DAY = "2026-12-10";
export const FUNNEL_START_DAY = "2026-11-15";
export async function repairFalseDownMoves(db, stages, { fromDay = REPAIR_FROM_DAY } = {}) {
  const { rows: moves } = await db.query(
    `SELECT m.id, m.customer_id, m.from_stage, m.to_stage, m.moved_at,
            m.from_stage > m.to_stage AND m.moved_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan') AS candidate
       FROM customer_funnel_moves m
      WHERE m.customer_id IN (SELECT customer_id FROM customer_funnel_moves
                               WHERE from_stage > to_stage AND moved_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan'))
      ORDER BY m.customer_id, m.moved_at, m.id`,
    [fromDay]
  );
  const byCustomer = new Map();
  for (const m of moves) byCustomer.set(m.customer_id, [...(byCustomer.get(m.customer_id) ?? []), m]);
  const del = [];
  const shorten = []; // [move id, new to_stage]
  const restore = []; // [customer id, stage, since or null]
  for (const [customerId, list] of byCustomer) {
    const now = stages.get(customerId);
    if (!now) continue; // not on the funnel any more
    const gone = new Set();
    let lastShortened = null;
    for (const m of list) {
      if (!m.candidate) continue;
      if (now >= m.from_stage) gone.add(m.id);
      else if (now > m.to_stage) {
        shorten.push([m.id, now]);
        lastShortened = m;
      }
    }
    if (!gone.size && !lastShortened) continue;
    del.push(...gone);
    const firstGone = list.find((m) => gone.has(m.id));
    const before = firstGone ? list.filter((m) => !gone.has(m.id) && m.moved_at < firstGone.moved_at).at(-1) : lastShortened;
    restore.push([customerId, now, before ? before.moved_at : null]);
  }
  if (del.length) await db.query("DELETE FROM customer_funnel_moves WHERE id = ANY($1::int[])", [del]);
  if (shorten.length) {
    await db.query(
      "UPDATE customer_funnel_moves m SET to_stage = x.to_stage FROM unnest($1::int[], $2::smallint[]) AS x(id, to_stage) WHERE m.id = x.id",
      [shorten.map((x) => x[0]), shorten.map((x) => x[1])]
    );
  }
  let restored = 0;
  if (restore.length) {
    ({ rowCount: restored } = await db.query(
      `UPDATE customer_funnel_stage s
          SET stage = x.stage,
              since = COALESCE(x.since, CASE WHEN x.stage = 1 THEN LEAST(COALESCE(c.created_at, now()), now())
                                             ELSE LEAST(GREATEST(COALESCE(c.created_at, $4::date::timestamptz), ($4::date::timestamp AT TIME ZONE 'Asia/Yerevan')), now()) END)
         FROM unnest($1::int[], $2::smallint[], $3::timestamptz[]) AS x(customer_id, stage, since)
         JOIN customers c ON c.id = x.customer_id
        WHERE s.customer_id = x.customer_id AND s.stage < x.stage`,
      [restore.map((x) => x[0]), restore.map((x) => x[1]), restore.map((x) => x[2]), FUNNEL_START_DAY]
    ));
  }
  return { deleted: del.length, shortened: shorten.length, restored };
}

// The job: remember the stage of every customer and log each move (up or down) so the screen can show this month's movement and how long a
// customer has been stuck. One transaction, set-based. The first run only records where everybody stands (no moves); a run right after the
// rules themselves changed (management edited the numbers) re-records without logging moves, so a rule change never shows as customers
// falling; a customer that left the funnel (closed, competitor) is forgotten.
export async function recordFunnelMoves({ db = pool } = {}) {
  const { cfg, customers, app_sales: appSales } = await computeFunnel({ db });
  const ids = customers.map((c) => c.id);
  const stages = customers.map((c) => c.stage);
  // the litre rule is part of the rules: litres decide the stage, so the first run after the rule changes (plan step B4) re-records the
  // stages without logging moves, like a change of the numbers
  // the app's sales counting (Excel stopped, plan X5c) is a rule too: the first run that counts them re-records without logging moves
  const rules = JSON.stringify({ ...cfg, litre_rule: LITRE_RULE_VERSION, ...(appSales ? { sales: "excel+app" } : {}) });
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // compared as JSON by the database (jsonb stores its keys in its own order, so the text would never match)
    const { rows: [meta] } = await client.query("SELECT rules = $1::jsonb AS same, rules ? 'sales' AS had_app FROM customer_funnel_meta WHERE id = 1 FOR UPDATE", [rules]);
    const rulesChanged = Boolean(meta) && !meta.same;
    // the first run that counts the app's sales (the deploy of plan X5c, once): the false falls logged since the Excel stopped go first
    let repaired = null;
    if (meta && appSales && !meta.had_app) repaired = await repairFalseDownMoves(client, new Map(customers.map((c) => [c.id, c.stage])));
    await client.query("DELETE FROM customer_funnel_stage WHERE customer_id <> ALL($1::int[])", [ids]);
    const { rows: moved } = await client.query(
      `WITH next AS (SELECT * FROM unnest($1::int[], $2::smallint[]) AS t(customer_id, stage)),
            prev AS (SELECT s.customer_id, s.stage FROM customer_funnel_stage s JOIN next n USING (customer_id) WHERE s.stage <> n.stage),
            up AS (
              -- first time seen: a potential customer has been one since it was created (so "stuck" works from day one); other stages from now
              INSERT INTO customer_funnel_stage (customer_id, stage, since)
              SELECT n.customer_id, n.stage, CASE WHEN n.stage = 1 THEN LEAST(COALESCE(c.created_at, now()), now()) ELSE now() END
              -- JOIN, not LEFT JOIN: a customer deleted between the read above and this write is skipped (it failed the whole run on
              -- the foreign key; seen on CI 2026-11-30, possible on the server too)
              FROM next n JOIN customers c ON c.id = n.customer_id
              ON CONFLICT (customer_id) DO UPDATE SET stage = EXCLUDED.stage,
                since = CASE WHEN $3::boolean THEN customer_funnel_stage.since ELSE now() END
              WHERE customer_funnel_stage.stage <> EXCLUDED.stage
              RETURNING customer_id, stage)
       SELECT p.customer_id, p.stage AS from_stage, u.stage AS to_stage FROM up u JOIN prev p USING (customer_id)`,
      [ids, stages, Boolean(rulesChanged)]
    );
    if (!rulesChanged && moved.length) {
      await client.query(
        "INSERT INTO customer_funnel_moves (customer_id, from_stage, to_stage) SELECT * FROM unnest($1::int[], $2::smallint[], $3::smallint[])",
        [moved.map((m) => m.customer_id), moved.map((m) => m.from_stage), moved.map((m) => m.to_stage)]
      );
    }
    await client.query(
      `INSERT INTO customer_funnel_meta (id, rules) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET rules = EXCLUDED.rules`,
      [rules]
    );
    await client.query("COMMIT");
    return { customers: customers.length, moves: rulesChanged ? 0 : moved.length, ...(repaired ? { repaired } : {}) };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
