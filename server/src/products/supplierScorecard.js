// Supplier scorecard (owner, 2026-12-10, idea 6): the facts to pick suppliers by and to set the purchase lead time right. Replaces the
// 12-month card of 2026-11-26 (purchaseFollowUp.js) with a chosen period and more facts. Per REAL supplier: a transporter's invoices count
// for the company the goods come from (suppliers.goods_from; Sole Trans brings Castrol), as the smart purchase suggestions group them.
//
// Over the last `months` months (3..36, default 12):
//  - DELIVERY: the purchases received in the app that went through Ordered / On the way (received later than they were entered; one entered
//    as already arrived has no lead time). Lead days = received day - the day the purchase was entered: median, worst, average.
//    On time = received on or before the FIRST promised date (the expected date as first typed: a date moved later after the supplier was
//    late does not make the delivery "on time"); average / worst days late over the late ones.
//  - RECEIVING: the counted lines of received purchases: short (fewer pieces than the invoice) and over, as % of the lines and of the pieces.
//  - PRICE: per product bought on at least two days, (last day's USD per piece - first day's) / first day's, a day's price being the average
//    of its lines weighted by the pieces; the supplier's change = the products weighted by the pieces; the main products = the 3 bought most.
//    App purchases received and the Excel Purchase_IN (an Excel invoice the app holds received is counted once).
//  - VOLUME: invoices, pieces, litres, USD of the bought invoices (Ordered / On the way are not bought yet), and how many of the invoices on
//    both sides match the Excel Purchase_IN (the Purchases list's match / differs).
//  - LEAD ADVICE: when at least 3 deliveries have a lead time and their median is 3+ days (and 10 %+) away from Settings' lead time.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { SQL_SUPPLIER_KEY, listPurchases, supplierKey } from "./purchases.js";
import { getDemandSettings } from "./demandSettings.js";

export const SCORECARD_MONTHS = { min: 3, max: 36, default: 12 };
const ADVICE_MIN_DELIVERIES = 3;
const MAIN_PRODUCTS = 3;

const pct = (part, whole) => (whole ? Math.round((part / whole) * 100) : null);
const pct1 = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const round = (n) => (n == null ? null : Math.round(Number(n)));
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;

/** The first day of the period: `months` calendar months before today (Yerevan). */
export function scorecardFrom(months, today = yerevanToday()) {
  const [y, m, d] = today.split("-").map(Number);
  const back = new Date(Date.UTC(y, m - 1 - months, 1));
  const last = new Date(Date.UTC(back.getUTCFullYear(), back.getUTCMonth() + 1, 0)).getUTCDate(); // 31 March - 1 month = 28/29 February
  back.setUTCDate(Math.min(d, last));
  return back.toISOString().slice(0, 10);
}

export function cleanMonths(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= SCORECARD_MONTHS.min && n <= SCORECARD_MONTHS.max ? n : SCORECARD_MONTHS.default;
}

/** The lead advice of one supplier, or null: Settings says `setting` days, the supplier's median is `median` over `n` deliveries. */
export function leadAdvice(setting, median, n) {
  if (median == null || !setting || n < ADVICE_MIN_DELIVERIES) return null;
  const gap = median - setting;
  if (Math.abs(gap) < Math.max(3, Math.round(setting * 0.1))) return null;
  return { setting_days: setting, median_days: median, deliveries: n, direction: gap > 0 ? "longer" : "shorter" };
}

// every supplier with the company its goods come from: rk = the real supplier's key, rname = its name
const SUP_CTE = `sup AS (
  SELECT s.id, ${SQL_SUPPLIER_KEY("s.name")} AS own_key,
         ${SQL_SUPPLIER_KEY("COALESCE(NULLIF(btrim(s.goods_from), ''), s.name)")} AS rk,
         btrim(COALESCE(NULLIF(btrim(s.goods_from), ''), s.name)) AS rname
    FROM suppliers s)`;

export async function buildSupplierScorecard({ months = SCORECARD_MONTHS.default, today = yerevanToday() } = {}, db = pool) {
  months = cleanMonths(months);
  const from = scorecardFrom(months, today);
  const [{ rows: delivery }, { rows: receiving }, { rows: prices }, { rows: transporters }, invoices, settings] = await Promise.all([
    db.query(
      `WITH ${SUP_CTE}, d AS (
         SELECT sup.rk, sup.rname,
                (i.arrived_at AT TIME ZONE 'Asia/Yerevan')::date - (i.created_at AT TIME ZONE 'Asia/Yerevan')::date AS lead,
                (i.arrived_at AT TIME ZONE 'Asia/Yerevan')::date - COALESCE(fp.first_promise, i.expected_date) AS late_by
           FROM purchase_invoices i JOIN sup ON sup.id = i.supplier_id
           -- the expected date as first typed: the "before" of the first edit that changed it (purchase_log), else the date it has
           LEFT JOIN LATERAL (
             SELECT (g.details #>> '{fields,expected_date,0}')::date AS first_promise FROM purchase_log g
              WHERE g.invoice_id = i.id AND g.action = 'update' AND g.details #>> '{fields,expected_date,0}' ~ '^\\d{4}-\\d{2}-\\d{2}$'
              ORDER BY g.at, g.id LIMIT 1) fp ON true
          WHERE i.status = 'arrived' AND i.arrived_at > i.created_at AND (i.arrived_at AT TIME ZONE 'Asia/Yerevan')::date >= $1::date)
       SELECT rk, min(rname) AS name, count(*)::int AS deliveries,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY lead)::float8 AS median_lead, max(lead)::int AS worst_lead, avg(lead)::float8 AS avg_lead,
              count(late_by)::int AS tracked, count(*) FILTER (WHERE late_by <= 0)::int AS on_time, count(*) FILTER (WHERE late_by > 0)::int AS late,
              avg(late_by) FILTER (WHERE late_by > 0)::float8 AS avg_late, max(late_by) FILTER (WHERE late_by > 0)::int AS worst_late
         FROM d GROUP BY rk`,
      [from]
    ),
    db.query(
      `WITH ${SUP_CTE}
       SELECT sup.rk, min(sup.rname) AS name,
              count(DISTINCT i.id)::int AS received,
              count(DISTINCT i.id) FILTER (WHERE abs(l.received_qty - l.qty) > 0.0005)::int AS differing,
              count(*)::int AS lines, count(*) FILTER (WHERE l.received_qty < l.qty - 0.0005)::int AS short_lines,
              count(*) FILTER (WHERE l.received_qty > l.qty + 0.0005)::int AS over_lines,
              sum(l.qty)::float8 AS pcs,
              COALESCE(sum(l.qty - l.received_qty) FILTER (WHERE l.received_qty < l.qty - 0.0005), 0)::float8 AS short_pcs,
              COALESCE(sum(l.received_qty - l.qty) FILTER (WHERE l.received_qty > l.qty + 0.0005), 0)::float8 AS over_pcs
         FROM purchase_invoices i JOIN sup ON sup.id = i.supplier_id JOIN purchase_lines l ON l.invoice_id = i.id
        WHERE i.status = 'arrived' AND i.arrived_at IS NOT NULL AND (i.arrived_at AT TIME ZONE 'Asia/Yerevan')::date >= $1::date
          AND l.received_qty IS NOT NULL
        GROUP BY sup.rk`,
      [from]
    ),
    db.query(
      `WITH ${SUP_CTE}, names AS (SELECT DISTINCT ON (own_key) own_key, rk, rname FROM sup ORDER BY own_key, id),
       lines AS (
         SELECT sup.rk, sup.rname, l.product_id::text AS pk, COALESCE(p.name, l.product_name) AS pname, i.invoice_date AS d, l.cost_usd::float8 AS c, l.qty::float8 AS q
           FROM purchase_lines l JOIN purchase_invoices i ON i.id = l.invoice_id JOIN sup ON sup.id = i.supplier_id LEFT JOIN products p ON p.id = l.product_id
          WHERE i.status = 'arrived' AND l.product_id IS NOT NULL AND l.cost_usd > 0 AND l.qty > 0 AND i.invoice_date >= $1::date
         UNION ALL
         SELECT COALESCE(n.rk, ${SQL_SUPPLIER_KEY("e.supplier")}), COALESCE(n.rname, btrim(e.supplier)), COALESCE(p.id::text, 'erp:' || e.erp_product_id),
                COALESCE(p.name, e.product_name), e.invoice_date, e.cost_usd::float8, e.qty::float8
           FROM erp_purchase_lines e LEFT JOIN products p ON p.erp_product_id = e.erp_product_id
           LEFT JOIN names n ON n.own_key = ${SQL_SUPPLIER_KEY("e.supplier")}
          WHERE e.erp_product_id IS NOT NULL AND e.cost_usd > 0 AND e.qty > 0 AND e.invoice_date >= $1::date
            AND NOT EXISTS (SELECT 1 FROM purchase_invoices x WHERE x.status = 'arrived' AND x.invoice_date = e.invoice_date
                             AND lower(regexp_replace(trim(x.invoice_no), '\\s+', ' ', 'g')) = lower(regexp_replace(trim(e.invoice_no), '\\s+', ' ', 'g')))
       ), daily AS (
         -- one price a day per product: the average of that day's lines, weighted by the pieces
         SELECT rk, pk, d, min(rname) AS rname, min(pname) AS pname, sum(c * q) / sum(q) AS c, sum(q) AS q FROM lines GROUP BY rk, pk, d
       ), per AS (
         SELECT rk, pk, min(rname) AS name, min(pname) AS pname, (array_agg(c ORDER BY d))[1] AS first_c, (array_agg(c ORDER BY d DESC))[1] AS last_c,
                to_char(min(d), 'YYYY-MM-DD') AS first_d, to_char(max(d), 'YYYY-MM-DD') AS last_d, sum(q) AS q, count(*)::int AS days
           FROM daily GROUP BY rk, pk
       )
       SELECT rk, name, pk, pname, first_c::float8, last_c::float8, first_d, last_d, q::float8, days
         FROM per WHERE days >= 2 AND first_c > 0`,
      [from]
    ),
    db.query("SELECT name, goods_from FROM suppliers WHERE goods_from IS NOT NULL AND btrim(goods_from) <> '' ORDER BY name"),
    listPurchases({ from }, db),
    getDemandSettings(db),
  ]);

  const out = {};
  // every section keyed the same way in JavaScript (the real supplier's name; Postgres lower() may differ from it for Armenian
  // capitals under some database locales -- review 2026-12-10)
  const card = (rk, name) =>
    (out[rk] ??= {
      key: rk,
      name: name ?? rk,
      via: [],
      deliveries: 0, median_lead_days: null, worst_lead_days: null, avg_lead_days: null,
      tracked: 0, on_time: 0, on_time_pct: null, late: 0, avg_late_days: null, worst_late_days: null,
      received: 0, diff_pct: null, lines_counted: 0, short_lines: 0, over_lines: 0, short_lines_pct: null, over_lines_pct: null,
      pcs_counted: 0, short_pcs: 0, over_pcs: 0, short_pcs_pct: null, over_pcs_pct: null,
      price_change_pct: null, price_products: 0, main_products: [],
      invoices: 0, pcs: 0, liters: 0, usd: 0, excel: { match: 0, diff: 0, app_only: 0, excel_only: 0, match_pct: null },
      lead_advice: null,
    });

  for (const r of delivery) {
    const c = card(supplierKey(r.name), r.name);
    Object.assign(c, {
      deliveries: r.deliveries,
      median_lead_days: round(r.median_lead),
      worst_lead_days: r.worst_lead,
      avg_lead_days: round(r.avg_lead),
      tracked: r.tracked,
      on_time: r.on_time,
      on_time_pct: pct(r.on_time, r.tracked),
      late: r.late,
      avg_late_days: r.avg_late == null ? null : Math.round(r.avg_late * 10) / 10,
      worst_late_days: r.worst_late,
    });
  }
  for (const r of receiving) {
    const c = card(supplierKey(r.name), r.name);
    Object.assign(c, {
      received: r.received,
      diff_pct: pct(r.differing, r.received),
      lines_counted: r.lines,
      short_lines: r.short_lines,
      over_lines: r.over_lines,
      short_lines_pct: pct1(r.short_lines, r.lines),
      over_lines_pct: pct1(r.over_lines, r.lines),
      pcs_counted: round2(r.pcs),
      short_pcs: round2(r.short_pcs),
      over_pcs: round2(r.over_pcs),
      short_pcs_pct: pct1(r.short_pcs, r.pcs),
      over_pcs_pct: pct1(r.over_pcs, r.pcs),
    });
  }
  const perSupplier = new Map();
  for (const r of prices) {
    const k = supplierKey(r.name);
    if (!perSupplier.has(k)) perSupplier.set(k, { name: r.name, list: [] });
    perSupplier.get(k).list.push(r);
  }
  for (const [rk, { name, list }] of perSupplier) {
    const c = card(rk, name);
    const q = list.reduce((a, r) => a + r.q, 0);
    c.price_change_pct = q ? Math.round((list.reduce((a, r) => a + (r.q * (r.last_c - r.first_c)) / r.first_c, 0) / q) * 1000) / 10 : null;
    c.price_products = list.length;
    c.main_products = [...list]
      .sort((a, b) => b.q - a.q || String(a.pname).localeCompare(String(b.pname)))
      .slice(0, MAIN_PRODUCTS)
      .map((r) => ({
        name: r.pname,
        pcs: round2(r.q),
        first_usd: round4(r.first_c),
        last_usd: round4(r.last_c),
        first_day: r.first_d,
        last_day: r.last_d,
        change_pct: Math.round(((r.last_c - r.first_c) / r.first_c) * 1000) / 10,
      }));
  }
  // volume and the Excel match from the Purchases list itself (the same invoices and statuses the screen shows); bought invoices only
  for (const r of invoices) {
    if (r.flow && r.flow !== "arrived") continue;
    const real = r.goods_from || r.supplier || "—";
    const c = card(supplierKey(real), real);
    c.invoices += 1;
    c.pcs += Number(r.qty) || 0;
    c.liters += Number(r.liters) || 0;
    c.usd += Number(r.usd) || 0;
    c.excel[r.status] = (c.excel[r.status] ?? 0) + 1;
  }
  const via = new Map();
  for (const t of transporters) {
    const rk = supplierKey(t.goods_from);
    if (supplierKey(t.name) === rk) continue;
    if (!via.has(rk)) via.set(rk, []);
    via.get(rk).push(String(t.name).trim());
  }
  for (const c of Object.values(out)) {
    c.via = via.get(c.key) ?? [];
    c.pcs = round2(c.pcs);
    c.liters = round2(c.liters);
    c.usd = round2(c.usd);
    c.excel.match_pct = pct(c.excel.match, c.excel.match + c.excel.diff);
    c.lead_advice = leadAdvice(settings.leadTimeDays, c.median_lead_days, c.deliveries);
  }
  return { months, from, to: today, lead_setting_days: settings.leadTimeDays, suppliers: out };
}
