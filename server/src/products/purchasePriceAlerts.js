// Supplier price-change alert (owner, 2026-12-10: "implement 2, alert all changes, both up and down"; recipients "admin, CEO and
// accountant"). A purchase invoice saved in the app (purchases.js savePurchase), or a NEW invoice brought by the Excel Purchase_IN copy
// (purchases.js applyExcelPurchases), is checked line by line: the USD price per piece against the last price paid for that product before
// this invoice (app + Excel purchases, an invoice in both counted once, as productHistory reads them). Every change, up or down, is a row
// of purchase_price_alerts (migration 245) with the new landing cost (landingCalc.js), the margin at the Silver price before and after, and
// the Silver price that keeps the old margin %. ONE notification per invoice; the Purchases screen lists the open rows and applies the
// suggested Silver price (canManageProducts) or keeps the price.
// Never twice: a row is one product at one new price on one invoice, so saving the invoice again re-checks only the lines whose price
// changed; a row whose line no longer has that price (a typo fixed, a line removed) goes away while nobody acted on it yet.
// The first purchase of a product (no earlier price) is not a change.
import { pool } from "../db/pool.js";
import { notifyUser } from "../shared/notifications.js";
import { getsPurchasePriceAlerts, rolesWhere } from "../shared/roles.js";
import { calculatedLandingAmd, getLandingSettings } from "./landingCalc.js";
import { packWeightProblem } from "../../../client/public/js/shared/packWeight.js";
import { excelLockedBody, excelLockedChanges, excelLockedFields, getExcelSwitches } from "../erp/excelSwitches.js";

// how far back an invoice may be dated and still alert: an older one is history (an old paper typed in late, a wider Excel sync window, an
// old invoice fixed), not a purchase anybody needs to react to
export const ALERT_DAYS = 60;
const PRICE_EPS = 0.00005; // cost_usd is numeric(12, 4): a smaller difference is no change

// the invoice key the Excel copy is matched by (purchases.js keyOf): number, case and extra spaces ignored, and the date
export const invoiceKey = (invoiceNo, date) => `${String(invoiceNo ?? "").trim().toLowerCase().replace(/\s+/g, " ")}|${String(date).slice(0, 10)}`;
const SQL_KEY = (col) => `lower(regexp_replace(trim(${col}), '\\s+', ' ', 'g'))`;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/**
 * The last USD price per piece paid for each product on or before `date`, leaving out the invoice itself (its app id and its number|date key,
 * so its own Excel copy does not count either). Map product_id -> { cost_usd, day, supplier }.
 */
export async function lastPricesBefore(productIds, { date, excludeId = null, excludeKey = null }, db = pool) {
  const ids = [...new Set(productIds.filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `WITH hist AS (
       SELECT l.product_id AS pid, i.invoice_date AS day, l.cost_usd, s.name AS supplier, 1 AS src, i.id AS ord
         FROM purchase_lines l JOIN purchase_invoices i ON i.id = l.invoice_id JOIN suppliers s ON s.id = i.supplier_id
        WHERE l.product_id = ANY($1) AND i.status = 'arrived' AND i.invoice_date <= $2::date AND i.id <> $3
          AND NOT ($4::text IS NOT NULL AND i.invoice_no IS NOT NULL AND ${SQL_KEY("i.invoice_no")} || '|' || to_char(i.invoice_date, 'YYYY-MM-DD') = $4)
       UNION ALL
       SELECT p.id, e.invoice_date, e.cost_usd, e.supplier, 0, e.excel_row
         FROM erp_purchase_lines e JOIN products p ON p.erp_product_id = e.erp_product_id
        WHERE p.id = ANY($1) AND e.qty > 0 AND e.cost_usd > 0 AND e.invoice_date <= $2::date
          AND NOT EXISTS (SELECT 1 FROM purchase_invoices x WHERE x.invoice_date = e.invoice_date AND ${SQL_KEY("x.invoice_no")} = ${SQL_KEY("e.invoice_no")})
          AND NOT ($4::text IS NOT NULL AND ${SQL_KEY("e.invoice_no")} || '|' || to_char(e.invoice_date, 'YYYY-MM-DD') = $4)
     )
     SELECT DISTINCT ON (pid) pid, cost_usd::float8 AS cost_usd, to_char(day, 'YYYY-MM-DD') AS day, supplier
       FROM hist WHERE cost_usd > 0 ORDER BY pid, day DESC, src DESC, ord DESC`,
    [ids, date, excludeId ?? 0, excludeKey]
  );
  return new Map(rows.map((r) => [r.pid, r]));
}

/**
 * The numbers of one change (pure; tested alone). product: { brand, size_l, items_per_pack, pack_netto_kg, landing_cost_amd,
 * silver_price_amd }. Landing cost: the app's cost model at the configured rate with the pack cost = USD per piece x pieces per pack, at the
 * old and at the new price; without full pack data the product's current landing cost scaled by new / old. Margin = (Silver - landing) /
 * Silver. The suggested Silver price keeps the old margin %, rounded to 100 AMD (50 below 2,000; owner, 2026-12-28). None when the product
 * was sold at or below its cost already, or when the rounded price would not cover the new one: a person types the price then (below_cost).
 */
export const roundPrice = (n) => { const step = n < 2000 ? 50 : 100; return Math.round(n / step) * step; };
export function priceChangeFigures(product, oldCost, newCost, landing = { rate: null, rates: null }) {
  const items = positive(product.items_per_pack);
  const calc = (cost) => (items && landing.enabled !== false ? calculatedLandingAmd({ ...product, pack_cost_usd: cost * items }, landing.rate, landing.rates) : null);
  let landingOld = calc(oldCost);
  let landingNew = calc(newCost);
  if (!landingOld || !landingNew) {
    const current = positive(product.landing_cost_amd);
    landingOld = current;
    landingNew = current && oldCost > 0 ? current * (newCost / oldCost) : null;
  }
  const silver = positive(product.silver_price_amd);
  const marginOld = silver && landingOld ? (silver - landingOld) / silver : null;
  const marginNew = silver && landingNew ? (silver - landingNew) / silver : null;
  const keeping = marginOld !== null && marginOld > 0 && marginOld < 1 && landingNew ? roundPrice(landingNew / (1 - marginOld)) : null;
  // rounding never turns a rise into a lower price (or a fall into a higher one): too small a change suggests nothing
  const sameWay = keeping && (landingNew > landingOld ? keeping > silver : keeping < silver);
  const suggested = sameWay && keeping > landingNew ? keeping : null;
  return {
    landing_old_amd: landingOld ? round2(landingOld) : null,
    landing_new_amd: landingNew ? round2(landingNew) : null,
    silver_amd: silver,
    margin_old: marginOld,
    margin_new: marginNew,
    suggested_silver_amd: suggested,
    below_cost: Boolean(silver && landingNew && (silver <= landingNew || marginOld <= 0)),
  };
}

// a box weight that cannot be right makes the cost wrong, so no price is suggested from it until it is corrected or confirmed (packWeights.js)
const weightWrong = (p) => !p.cost_inputs_checked_at && Boolean(packWeightProblem(p));

// lines: [{ product_id, cost_usd }] of one invoice -> the rows to alert (not yet alerted for this invoice)
async function findChanges(db, lines, { date, excludeId, excludeKey, seen }) {
  const byProduct = new Map();
  for (const l of lines) {
    const pid = Number(l.product_id);
    const cost = Number(l.cost_usd);
    if (!Number.isInteger(pid) || pid <= 0 || !(cost > 0)) continue; // a free line ($0, a sample) is no price
    if (!byProduct.has(pid)) byProduct.set(pid, new Set());
    byProduct.get(pid).add(Math.round(cost * 10000) / 10000);
  }
  if (!byProduct.size) return [];
  const last = await lastPricesBefore([...byProduct.keys()], { date, excludeId, excludeKey }, db);
  const candidates = [];
  for (const [pid, costs] of byProduct) {
    const prev = last.get(pid);
    if (!prev) continue; // the first purchase of this product: nothing to compare with
    for (const cost of costs) {
      if (Math.abs(cost - prev.cost_usd) < PRICE_EPS) continue;
      if (seen.has(`${pid}|${cost.toFixed(4)}`)) continue;
      candidates.push({ pid, cost, prev });
    }
  }
  if (!candidates.length) return [];
  const { rows: products } = await db.query(
    `SELECT id, name, family, brand, unit, size_l::float8 AS size_l, items_per_pack::float8 AS items_per_pack, pack_netto_kg::float8 AS pack_netto_kg,
            landing_cost_amd::float8 AS landing_cost_amd, silver_price_amd::float8 AS silver_price_amd, cost_inputs_checked_at
       FROM products WHERE id = ANY($1)`,
    [candidates.map((c) => c.pid)]
  );
  const productOf = new Map(products.map((p) => [p.id, p]));
  const settings = await getLandingSettings(db);
  // the cost model only while it is on in App configuration (else the product's own landing cost, scaled)
  const landing = { rate: settings.rate, rates: settings.rates, enabled: settings.enabled };
  return candidates
    .filter((c) => productOf.has(c.pid))
    .map((c) => {
      const p = productOf.get(c.pid);
      return { product: p, old_cost_usd: c.prev.cost_usd, new_cost_usd: c.cost, old_day: c.prev.day, old_supplier: c.prev.supplier, weight_wrong: weightWrong(p), ...priceChangeFigures(p, c.prev.cost_usd, c.cost, landing) };
    });
}

async function insertAlerts(db, head, changes) {
  const made = [];
  for (const c of changes) {
    // "Castrol Magnatec 5W-30 4L": the brand only when the name does not start with it already, the unit only when not in the name
    const base = String(c.product.name ?? "").trim();
    const brand = c.product.brand && !base.toLowerCase().startsWith(String(c.product.brand).toLowerCase()) ? c.product.brand : null;
    const unit = c.product.unit && !base.toLowerCase().replace(/\s+/g, "").includes(String(c.product.unit).toLowerCase().replace(/\s+/g, "")) ? c.product.unit : null;
    const name = [brand, base, unit].filter(Boolean).join(" ").slice(0, 200);
    const { rows } = await db.query(
      `INSERT INTO purchase_price_alerts (invoice_id, invoice_key, source, invoice_no, invoice_date, supplier, product_id, product_name, old_cost_usd, new_cost_usd,
                                          old_day, old_supplier, landing_old_amd, landing_new_amd, silver_amd, suggested_silver_amd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT DO NOTHING RETURNING id`,
      [head.invoiceId, head.key, head.source, head.invoiceNo, head.date, head.supplier, c.product.id, name, c.old_cost_usd, c.new_cost_usd,
        c.old_day, c.old_supplier, c.landing_old_amd, c.landing_new_amd, c.silver_amd, c.suggested_silver_amd]
    );
    if (rows[0]) made.push({ ...c, id: rows[0].id, name });
  }
  return made;
}

// ---- the notification: one per invoice, short bullet lines, Armenian (owner's taste "• label: value") ------------------------------------
const amd = (n) => `${Math.round(Number(n)).toLocaleString("en-US")} դր`;
const usdText = (n) => `$${Number(n).toFixed(2)}`;
const pct = (m) => `${Math.round(m * 1000) / 10} %`;
export function alertBody(changes) {
  const shown = changes.slice(0, 6);
  const lines = shown.map((c) => {
    const change = c.old_cost_usd > 0 ? ((c.new_cost_usd - c.old_cost_usd) / c.old_cost_usd) * 100 : 0;
    const out = [`• ${c.name}: ${usdText(c.old_cost_usd)} → ${usdText(c.new_cost_usd)} (${change > 0 ? "+" : ""}${Math.round(change * 10) / 10} %)`];
    if (c.landing_new_amd) out.push(`  Ինքնարժեք: ${amd(c.landing_new_amd)}`);
    if (c.margin_old !== null && c.margin_new !== null) out.push(`  Silver մարժա: ${pct(c.margin_old)} → ${pct(c.margin_new)}`);
    if (c.weight_wrong) out.push("  Նախ ուղղեք տուփի քաշը");
    else if (c.suggested_silver_amd) out.push(`  Առաջարկվող Silver: ${amd(c.suggested_silver_amd)}`);
    return out.join("\n");
  });
  if (changes.length > shown.length) lines.push(`• +${changes.length - shown.length} ապրանք`);
  return lines.join("\n");
}

async function notify(db, head, changes) {
  const ups = changes.filter((c) => c.new_cost_usd > c.old_cost_usd).length;
  const arrow = ups === changes.length ? "↑" : ups === 0 ? "↓" : "↕";
  const title = `${arrow} Գնման գինը փոխվել է՝ ${head.supplier ?? ""}${head.invoiceNo ? ` № ${head.invoiceNo}` : ""}`.slice(0, 120);
  const body = alertBody(changes);
  const url = head.invoiceId ? `/#/purchases?prices=${head.invoiceId}` : "/#/purchases?prices=open";
  const { rows: people } = await db.query("SELECT id FROM users WHERE role = ANY($1) AND status = 'active' ORDER BY id", [rolesWhere(getsPurchasePriceAlerts)]);
  for (const u of people) {
    await notifyUser(u.id, "purchase_price_change", { title, body, url, push: { title, body: changes.length === 1 ? body.split("\n")[0] : `${changes.length} ապրանք`, url } });
  }
}

/**
 * Checks one app invoice after it was saved (never throws: a failed check must not fail the save). Returns the new alerts.
 * `before`: the invoice's lines before an edit ([{ product_id, cost_usd }]); only a line whose price is new on the invoice is checked, so
 * fixing the number, the rate or the status of an invoice saved before this feature does not alert on its old prices. An invoice dated
 * more than ALERT_DAYS ago never alerts.
 */
export async function checkInvoicePriceChanges(invoiceId, db = pool, before = null) {
  try {
    const { rows: [inv] } = await db.query(
      `SELECT i.id, i.invoice_no, to_char(i.invoice_date, 'YYYY-MM-DD') AS invoice_date, s.name AS supplier,
              i.invoice_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date - $2::int AS recent
         FROM purchase_invoices i JOIN suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [invoiceId, ALERT_DAYS]
    );
    if (!inv) return [];
    const key = inv.invoice_no ? invoiceKey(inv.invoice_no, inv.invoice_date) : `app:${inv.id}`;
    const { rows: lines } = await db.query("SELECT product_id, cost_usd::float8 AS cost_usd FROM purchase_lines WHERE invoice_id = $1 AND product_id IS NOT NULL", [invoiceId]);
    const client = await db.connect();
    let made = [];
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`purchase-price:${invoiceId}`]);
      // the invoice's number, date or supplier may have changed: its alerts follow it
      await client.query("UPDATE purchase_price_alerts SET invoice_key = $2, invoice_no = $3, invoice_date = $4, supplier = $5 WHERE invoice_id = $1", [invoiceId, key, inv.invoice_no, inv.invoice_date, inv.supplier]);
      // a price nobody acted on that the invoice no longer has (a typo fixed, the line removed): the alert goes
      const now = new Set(lines.map((l) => `${l.product_id}|${(Math.round(l.cost_usd * 10000) / 10000).toFixed(4)}`));
      const { rows: mine } = await client.query("SELECT id, product_id, new_cost_usd::float8 AS cost, resolved FROM purchase_price_alerts WHERE invoice_id = $1", [invoiceId]);
      const gone = mine.filter((a) => !a.resolved && !now.has(`${a.product_id}|${a.cost.toFixed(4)}`)).map((a) => a.id);
      if (gone.length) await client.query("DELETE FROM purchase_price_alerts WHERE id = ANY($1)", [gone]);
      // already alerted: this invoice's own rows, and the rows its Excel copy made before it was typed in the app
      const { rows: seenRows } = await client.query(
        "SELECT product_id, new_cost_usd::float8 AS cost FROM purchase_price_alerts WHERE invoice_id = $1 OR (invoice_id IS NULL AND invoice_key = $2)",
        [invoiceId, key]
      );
      const seen = new Set(seenRows.map((r) => `${r.product_id}|${r.cost.toFixed(4)}`));
      const priceKey = (l) => `${l.product_id}|${(Math.round(Number(l.cost_usd) * 10000) / 10000).toFixed(4)}`;
      const had = new Set((before ?? []).map(priceKey));
      const fresh = inv.recent ? lines.filter((l) => !had.has(priceKey(l))) : [];
      const changes = await findChanges(client, fresh, { date: inv.invoice_date, excludeId: invoiceId, excludeKey: inv.invoice_no ? key : null, seen });
      const head = { invoiceId, key, source: "app", invoiceNo: inv.invoice_no, date: inv.invoice_date, supplier: inv.supplier };
      made = await insertAlerts(client, head, changes);
      await client.query("COMMIT");
      if (made.length) await notify(db, head, made);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return made;
  } catch (err) {
    console.error(`Purchase price check failed for invoice ${invoiceId}:`, err);
    return [];
  }
}

/**
 * Checks the invoices the Excel copy brought for the first time (keys = number|date not in the previous copy). Skipped when the previous copy
 * was empty (the first copy is history, not news), for an invoice older than ALERT_DAYS, and for one the app already has (its save
 * alerted). Never throws. Returns the number of new alerts.
 */
export async function checkExcelPriceChanges(newKeys, db = pool) {
  if (!newKeys?.length) return 0;
  try {
    const { rows } = await db.query(
      `SELECT e.invoice_no, to_char(e.invoice_date, 'YYYY-MM-DD') AS invoice_date, e.supplier, p.id AS product_id, e.cost_usd::float8 AS cost_usd,
              ${SQL_KEY("e.invoice_no")} || '|' || to_char(e.invoice_date, 'YYYY-MM-DD') AS key
         FROM erp_purchase_lines e JOIN products p ON p.erp_product_id = e.erp_product_id
        WHERE ${SQL_KEY("e.invoice_no")} || '|' || to_char(e.invoice_date, 'YYYY-MM-DD') = ANY($1)
          AND e.qty > 0 AND e.cost_usd > 0
          AND e.invoice_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date - $2::int
          AND NOT EXISTS (SELECT 1 FROM purchase_invoices x WHERE x.invoice_date = e.invoice_date AND ${SQL_KEY("x.invoice_no")} = ${SQL_KEY("e.invoice_no")})
        ORDER BY e.excel_row`,
      [newKeys, ALERT_DAYS]
    );
    const byKey = new Map();
    for (const r of rows) {
      if (!byKey.has(r.key)) byKey.set(r.key, { head: r, lines: [] });
      byKey.get(r.key).lines.push(r);
    }
    let count = 0;
    for (const [key, { head: h, lines }] of byKey) {
      // one invoice failing never costs the others their check (the copy is stored: they are not "new" at the next sync)
      try {
        const client = await db.connect();
        let made = [];
        const head = { invoiceId: null, key, source: "excel", invoiceNo: h.invoice_no, date: h.invoice_date, supplier: h.supplier };
        try {
          await client.query("BEGIN");
          const { rows: seenRows } = await client.query("SELECT product_id, new_cost_usd::float8 AS cost FROM purchase_price_alerts WHERE invoice_key = $1", [key]);
          const seen = new Set(seenRows.map((r) => `${r.product_id}|${r.cost.toFixed(4)}`));
          const changes = await findChanges(client, lines, { date: h.invoice_date, excludeId: null, excludeKey: key, seen });
          made = await insertAlerts(client, head, changes);
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          client.release();
        }
        if (made.length) await notify(db, head, made);
        count += made.length;
      } catch (err) {
        console.error(`Purchase price check of Excel invoice ${key} failed:`, err);
      }
    }
    return count;
  } catch (err) {
    console.error("Purchase price check of the Excel copy failed:", err);
    return 0;
  }
}

// ---- the Purchases screen ---------------------------------------------------------------------------------------------------------------
const ALERT_COLUMNS = `a.id, a.invoice_id, a.invoice_key, a.source, a.invoice_no, to_char(a.invoice_date, 'YYYY-MM-DD') AS invoice_date, a.supplier,
  a.product_id, a.product_name, a.old_cost_usd::float8 AS old_cost_usd, a.new_cost_usd::float8 AS new_cost_usd, to_char(a.old_day, 'YYYY-MM-DD') AS old_day,
  a.old_supplier, a.landing_old_amd::float8 AS landing_old_amd, a.landing_new_amd::float8 AS landing_new_amd, a.silver_amd::float8 AS silver_amd,
  a.suggested_silver_amd::float8 AS suggested_silver_amd, a.created_at, a.resolved, a.resolved_at, a.applied_price_amd::float8 AS applied_price_amd,
  u.name AS resolved_by_name, round(p.silver_price_amd, 2)::float8 AS silver_now_amd, p.bronze_price_amd::float8 AS bronze_now_amd,
  json_build_object('name', p.name, 'family', p.family, 'brand', p.brand, 'size_l', p.size_l, 'items_per_pack', p.items_per_pack, 'pack_netto_kg', p.pack_netto_kg, 'landing_cost_amd', p.landing_cost_amd,
                    'cost_inputs_checked_at', p.cost_inputs_checked_at) AS product`;

// An open alert shows today's cost (a weight or a rate corrected since counts at once); a handled one what it was then. The margin to keep
// is always the one at the Silver price of the alert's moment: from a price raised since, it would ask for a second raise.
// Without full pack data the cost of that moment counts too: today's may already hold the new price, and would be raised by it again.
const figuresNow = (a, product, s) => priceChangeFigures({ ...product, silver_price_amd: a.silver_amd, landing_cost_amd: a.landing_old_amd }, Number(a.old_cost_usd), Number(a.new_cost_usd), { rate: s.rate, rates: s.rates, enabled: s.enabled });
async function withFigures(rows, db) {
  if (!rows.length) return rows;
  const s = await getLandingSettings(db);
  return rows.map(({ product, ...a }) => (a.resolved ? a : { ...a, weight_wrong: weightWrong(product), ...figuresNow(a, product, s) }));
}

/** The alerts still open (newest first, at most 200), or every alert of one app invoice / one Excel invoice key. */
// (an app invoice also shows the alerts its Excel copy made before it was typed in the app)
export async function listPriceAlerts({ invoiceId = null, invoiceKey: key = null } = {}, db = pool) {
  const one = invoiceId || key;
  const { rows } = await db.query(
    `SELECT ${ALERT_COLUMNS} FROM purchase_price_alerts a JOIN products p ON p.id = a.product_id LEFT JOIN users u ON u.id = a.resolved_by
      WHERE ${one ? `(a.invoice_id = $1 OR (a.invoice_id IS NULL AND a.invoice_key = COALESCE($2::text, (SELECT ${SQL_KEY("x.invoice_no")} || '|' || to_char(x.invoice_date, 'YYYY-MM-DD') FROM purchase_invoices x WHERE x.id = $1 AND x.invoice_no IS NOT NULL))))` : "a.resolved IS NULL"}
      ORDER BY a.created_at DESC, a.id LIMIT 200`,
    one ? [invoiceId ?? 0, key] : []
  );
  return withFigures(rows, db);
}

/** Open alerts per app invoice id and per Excel invoice key: the badge of a row in the list. */
export async function openAlertCounts(db = pool) {
  const { rows } = await db.query("SELECT invoice_id, invoice_key, count(*)::int AS n FROM purchase_price_alerts WHERE resolved IS NULL GROUP BY invoice_id, invoice_key");
  const byId = new Map();
  const byKey = new Map();
  for (const r of rows) {
    if (r.invoice_id) byId.set(r.invoice_id, (byId.get(r.invoice_id) ?? 0) + r.n);
    else byKey.set(r.invoice_key, (byKey.get(r.invoice_key) ?? 0) + r.n);
  }
  return { byId, byKey };
}

export class PriceAlertError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

/**
 * Resolves one alert. action "kept": the price stays. action "applied": the product's Silver price becomes the suggested one, written as a
 * hand edit (product_price_history 'silver', the user). Refused (409) when the
 * Silver price changed since the alert (the suggestion was made from the old one). A second tap of the same thing answers the same.
 */
export async function resolvePriceAlert(id, action, user, db = pool, { expected = null, price: typed = null } = {}) {
  if (action !== "applied" && action !== "kept") throw new PriceAlertError("action must be applied or kept");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: [a] } = await client.query("SELECT * FROM purchase_price_alerts WHERE id = $1 FOR UPDATE", [id]);
    if (!a) throw new PriceAlertError("Alert not found", 404);
    if (a.resolved) {
      await client.query("ROLLBACK");
      if (a.resolved === action) return listPriceAlertById(id, db);
      throw new PriceAlertError("This price change is already handled", 409, { code: "resolved" });
    }
    if (action === "applied") {
      const { rows: [p] } = await client.query("SELECT * FROM products WHERE id = $1 FOR UPDATE", [a.product_id]);
      if (!p) throw new PriceAlertError("Product not found", 404);
      if (weightWrong(p)) throw new PriceAlertError("Correct the box weight first", 409, { code: "weight_wrong" });
      const s = await getLandingSettings(client);
      const f = figuresNow(a, p, s);
      // compared at the alert's precision (numeric(14, 2)): a Silver price of 6363.6364 is stored as 6363.64 in the alert
      const cents = (v) => (v === null ? null : Math.round(Number(v) * 100) / 100);
      const now = cents(p.silver_price_amd);
      const price = typed === null ? f.suggested_silver_amd : Math.round(Number(typed));
      if (now !== cents(a.silver_amd)) throw new PriceAlertError("The Silver price changed after this alert", 409, { code: "silver_changed", silver_now_amd: now });
      if (typed === null) {
        if (!(price > 0)) throw new PriceAlertError("No suggested price for this product");
      } else if (!(price > 0) || price > 1e8) throw new PriceAlertError("Enter the price");
      else if (f.landing_new_amd && price <= f.landing_new_amd) throw new PriceAlertError("This price is below the cost", 400, { code: "below_cost" });
      // The "from Excel" lock (erp/excelSwitches.js): while the Excel sync is in charge of this product's Silver price the next sync
      // would bring Excel's price back, so the suggestion cannot be applied (the alert stays open; "Keep" still works).
      const switches = await getExcelSwitches(client);
      const lockedFields = excelLockedChanges("product", p, { silver_price_amd: price }, switches);
      if (lockedFields.length) {
        const body = excelLockedBody(lockedFields);
        throw new PriceAlertError(body.error, 409, { code: body.code, fields: body.fields });
      }
      // applied only as it was shown: the cost or the weight may have changed while the sheet was open (an older app sends no price: the stored one)
      if (typed === null && price !== (expected === null ? Math.round(Number(a.suggested_silver_amd)) : Number(expected))) throw new PriceAlertError("The figures changed: open it again", 409, { code: "figures_changed" });
      // locked but no locked change (the suggestion is Excel's price rounded): the alert is handled, the price is left exactly as Excel
      // has it and no price-history row is written
      const keepExcelPrice = excelLockedFields("product", p, switches).includes("silver_price_amd");
      // no manually_edited_at: it would freeze the name / brand / unit against the Excel sync and protects no tier price (the sync writes
      // Silver every time); the price history row records the hand change (review 2026-12-10)
      if (!keepExcelPrice) {
        await client.query("UPDATE products SET silver_price_amd = $2, updated_at = now() WHERE id = $1", [p.id, price]);
        await client.query(
          `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note) VALUES ($1, 'silver', $2, $3, $4, $5)`,
          [p.id, now, price, user.id, `Purchase price change${a.invoice_no ? ` № ${a.invoice_no}` : ""}`.slice(0, 200)]
        );
      }
      await client.query("UPDATE purchase_price_alerts SET resolved = 'applied', resolved_at = now(), resolved_by = $2, applied_price_amd = $3, landing_old_amd = $4, landing_new_amd = $5, silver_amd = $6, suggested_silver_amd = $7 WHERE id = $1", [id, user.id, price, f.landing_old_amd, f.landing_new_amd, now, f.suggested_silver_amd]);
    } else {
      // with the figures the person saw (a weight or a rate corrected since the alert), as when a price is applied
      const { rows: [p] } = await client.query("SELECT * FROM products WHERE id = $1", [a.product_id]);
      const f = figuresNow(a, p, await getLandingSettings(client));
      await client.query("UPDATE purchase_price_alerts SET resolved = 'kept', resolved_at = now(), resolved_by = $2, landing_old_amd = $3, landing_new_amd = $4, suggested_silver_amd = $5 WHERE id = $1", [id, user.id, f.landing_old_amd, f.landing_new_amd, f.suggested_silver_amd]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return listPriceAlertById(id, db);
}

async function listPriceAlertById(id, db) {
  const { rows } = await db.query(
    `SELECT ${ALERT_COLUMNS} FROM purchase_price_alerts a JOIN products p ON p.id = a.product_id LEFT JOIN users u ON u.id = a.resolved_by WHERE a.id = $1`,
    [id]
  );
  return (await withFigures(rows, db))[0] ?? null;
}
