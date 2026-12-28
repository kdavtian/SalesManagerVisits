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
import { appSaleLines } from "../../reports/appSaleLines.js";
import { repOfCustomerSql } from "../../customers/owner.js";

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
  const params = [cfg.windowDays, ...(app ?? NO_APP_LINES)];
  const rep = await repOfCustomerSql("c", params, { db }); // each customer's rep today (plan D1c2: by channel once the switch is on)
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
            ${rep.idExpr} AS rep_id, u.name AS rep_name,
            COALESCE(s.groups, 0)::int AS groups, COALESCE(s.litres, 0)::float8 AS litres
     FROM customers c
     ${rep.join}
     LEFT JOIN users u ON u.id = ${rep.idExpr}
     LEFT JOIN sales s ON s.customer_id = c.id
     WHERE c.closed_at IS NULL AND c.customer_tier IS DISTINCT FROM 'competitor'
     ORDER BY c.name`,
    params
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
// no app sale, so every 3 hours customers fell a stage as their Excel lines left the window, and each fall reset their "since".
// The repair judges every move by the fixed count AS IT WAS THEN (stagesAsOf: the same rules, the window ending on the move's day, the
// Excel's lines and the app's sales delivered by that day), never by today's stage: a customer who really fell on 12 Dec and climbed back
// with a delivery on 24 Dec keeps both moves (Codex on #850).
//   - A customer is repaired when one of its downward moves logged from REPAIR_FROM_DAY (Yerevan) up to `before` (the first run that
//     counts the app's sales; later moves are the fixed count's own) fell further than the fixed count then says (fixed stage > to).
//   - Its moves of that window are rebuilt as the transitions of the fixed stage at each of their times, starting from the stage it held
//     before the first one (that move's `from`): a false fall disappears with the climb that undid it, a fall that went too far keeps
//     only its true part (4 -> 2 at 3 then -> 4 -> 3), a real climb past a false fall starts from the stage really held (3 -> 4).
//   - Its stage becomes today's fixed stage and its `since` its newest move left; with no move left, when the funnel first recorded it
//     (stage 1: the customer's creation; later stages: FUNNEL_START_DAY, the funnel's first run, or the creation when later).
// Customers with no false fall are not touched. Idempotent: the rebuilt moves are the fixed count's own, so a second run repairs nobody.
// Runs inside the caller's transaction; the job runs it once (recordFunnelMoves: the marker x5c_repaired_at kept in the rules for good).
export const REPAIR_FROM_DAY = "2026-12-10";
export const FUNNEL_START_DAY = "2026-11-15";

const shiftDay = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * The fixed count's stage of each (customer, day): the funnel's rules on the window ending that day (Yerevan), the Excel's order lines and
 * the app's delivered sales (reports/appSaleLines.js) of that window. `funnel`: computeFunnel's answer (its cfg and each customer's tier,
 * potential and expected volume, as now). Map("customerId|day" -> stage). One read of each source for all the pairs.
 */
export async function stagesAsOf(db, funnel, pairs) {
  const out = new Map();
  if (!pairs.length) return out;
  const { cfg } = funnel;
  const facts = new Map(funnel.customers.map((c) => [c.id, c]));
  const ids = [...new Set(pairs.map((p) => p.customer_id))];
  const days = pairs.map((p) => p.day).sort();
  const from = shiftDay(days[0], -cfg.windowDays + 1);
  const to = days.at(-1);
  const wanted = new Set(ids);
  const app = ((await appSaleLines({ from, to }, db, { basis: "delivered" }))?.lines ?? []).filter((l) => l.qty > 0 && wanted.has(l.customer_id));
  const { rows } = await db.query(
    `SELECT lc.id AS customer_id, to_char(l.order_date, 'YYYY-MM-DD') AS day,
            CASE WHEN p.id IS NOT NULL AND l.qty > 0 THEN ${PRODUCT_GROUP_SQL("p.family")} END AS grp, (l.qty * ${SIZE_SQL("l.size_l")})::float8 AS litres
       FROM erp_order_lines l
       JOIN customers lc ON lc.erp_customer_id = l.erp_customer_id
       LEFT JOIN products p ON p.erp_product_id = l.product_id
      WHERE lc.id = ANY($1::int[]) AND l.order_date BETWEEN $2::date AND $3::date
     UNION ALL
     SELECT a.customer_id, a.day, CASE WHEN a.product_id IS NOT NULL THEN ${PRODUCT_GROUP_SQL("a.family")} END, a.liters
       FROM unnest($4::int[], $5::int[], $6::text[], $7::float8[], $8::text[]) AS a(customer_id, product_id, family, liters, day)`,
    [ids, from, to, app.map((l) => l.customer_id), app.map((l) => l.product_id), app.map((l) => l.family), app.map((l) => l.liters), app.map((l) => l.date)]
  );
  const linesOf = new Map();
  for (const r of rows) linesOf.set(r.customer_id, [...(linesOf.get(r.customer_id) ?? []), r]);
  const months = cfg.windowDays / 30;
  for (const { customer_id: id, day } of pairs) {
    const key = `${id}|${day}`;
    const c = facts.get(id);
    if (out.has(key) || !c) continue;
    const first = shiftDay(day, -cfg.windowDays + 1);
    const mine = (linesOf.get(id) ?? []).filter((l) => l.day >= first && l.day <= day);
    const groups = new Set(mine.map((l) => l.grp).filter(Boolean)).size;
    const litres = mine.reduce((n, l) => n + (Number(l.litres) || 0), 0);
    const litresMonth = Math.round((litres / months) * 10) / 10;
    out.set(key, stageOf({ ...c, groups, litres_month: litresMonth }, cfg).stage);
  }
  return out;
}

/** The repair (see above). `funnel`: computeFunnel's answer with the app's sales counted. */
export async function repairFalseDownMoves(db, funnel, { fromDay = REPAIR_FROM_DAY, before = new Date() } = {}) {
  const WINDOW = "m.moved_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan') AND m.moved_at < $2::timestamptz";
  const { rows: moves } = await db.query(
    `SELECT m.id, m.customer_id, m.from_stage, m.to_stage, m.moved_at, (${WINDOW}) AS in_window,
            to_char(m.moved_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS day
       FROM customer_funnel_moves m
      WHERE m.customer_id IN (SELECT m.customer_id FROM customer_funnel_moves m WHERE m.from_stage > m.to_stage AND ${WINDOW})
      ORDER BY m.customer_id, m.moved_at, m.id`,
    [fromDay, before]
  );
  const today = new Map(funnel.customers.map((c) => [c.id, c.stage]));
  const inWindow = moves.filter((m) => m.in_window && today.has(m.customer_id));
  const fixed = await stagesAsOf(db, funnel, inWindow.map((m) => ({ customer_id: m.customer_id, day: m.day })));
  const stageAt = (m) => fixed.get(`${m.customer_id}|${m.day}`);
  const byCustomer = new Map();
  for (const m of moves) byCustomer.set(m.customer_id, [...(byCustomer.get(m.customer_id) ?? []), m]);
  const del = [];
  const add = []; // [customer id, from, to, moved_at]
  const restore = []; // [customer id, stage, since or null]
  for (const [customerId, list] of byCustomer) {
    if (!today.has(customerId)) continue; // not on the funnel any more
    const win = list.filter((m) => m.in_window);
    if (!win.some((m) => m.from_stage > m.to_stage && stageAt(m) > m.to_stage)) continue; // no false fall: untouched
    let held = win[0].from_stage;
    const rebuilt = [];
    for (const m of win) {
      const st = stageAt(m);
      if (st !== held) rebuilt.push([customerId, held, st, m.moved_at]);
      held = st;
    }
    del.push(...win.map((m) => m.id));
    add.push(...rebuilt);
    const times = [...list.filter((m) => !m.in_window).map((m) => m.moved_at), ...rebuilt.map((r) => r[3])];
    const newest = times.length ? times.reduce((a, t) => (t > a ? t : a)) : null;
    restore.push([customerId, today.get(customerId), newest]);
  }
  if (del.length) await db.query("DELETE FROM customer_funnel_moves WHERE id = ANY($1::int[])", [del]);
  if (add.length) {
    await db.query(
      "INSERT INTO customer_funnel_moves (customer_id, from_stage, to_stage, moved_at) SELECT * FROM unnest($1::int[], $2::smallint[], $3::smallint[], $4::timestamptz[])",
      [add.map((x) => x[0]), add.map((x) => x[1]), add.map((x) => x[2]), add.map((x) => x[3])]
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
        WHERE s.customer_id = x.customer_id`,
      [restore.map((x) => x[0]), restore.map((x) => x[1]), restore.map((x) => x[2]), FUNNEL_START_DAY]
    ));
  }
  return { repaired: restore.length, deleted: del.length, added: add.length, restored };
}

// The job: remember the stage of every customer and log each move (up or down) so the screen can show this month's movement and how long a
// customer has been stuck. One transaction, set-based. The first run only records where everybody stands (no moves); a run right after the
// rules themselves changed (management edited the numbers) re-records without logging moves, so a rule change never shows as customers
// falling; a customer that left the funnel (closed, competitor) is forgotten.
export async function recordFunnelMoves({ db = pool } = {}) {
  const funnel = await computeFunnel({ db });
  const { cfg, customers, app_sales: appSales } = funnel;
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
    // (the repair's marker x5c_repaired_at is not a rule: compared without it)
    const { rows: [meta] } = await client.query(
      "SELECT (rules - 'x5c_repaired_at') = $1::jsonb AS same, rules ->> 'x5c_repaired_at' AS repaired_at, now() AS run_at FROM customer_funnel_meta WHERE id = 1 FOR UPDATE",
      [rules]
    );
    const rulesChanged = Boolean(meta) && !meta.same;
    // the first run that counts the app's sales (the deploy of plan X5c): the false falls logged since the Excel stopped go first. Once
    // only, for good: the marker (this run's time) is kept in the rules by every later run, Excel live or stopped, so a restart and a new
    // stop never repair again (it would delete real falls); the repair itself only reads moves logged before this run.
    let repaired = null;
    let repairedAt = meta?.repaired_at ?? null;
    if (meta && appSales && !repairedAt) {
      repaired = await repairFalseDownMoves(client, funnel, { before: meta.run_at });
      repairedAt = meta.run_at.toISOString();
    }
    const storedRules = repairedAt ? JSON.stringify({ ...JSON.parse(rules), x5c_repaired_at: repairedAt }) : rules;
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
      [storedRules]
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
