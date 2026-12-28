// "Visit first": which of a rep's customers deserve the next visit most -- ranked by the money
// at stake. Score from
//  - overdue debt (the unpaid invoices past their credit term, FIFO, see debtAge.js): 30 + up to 20
//    more as the overdue amount grows (1,000,000 AMD and more = the full 20)
//  - visit overdue against the customer's cadence: up to 30 (2 points a day)
//  - gone quiet: no order for longer than 1.5x their usual rhythm: 20
//  - reorder due: the usual gap between their orders has passed (not yet 1.5x): 10
//  - never visited: 15 (+10 for a gold/silver customer)
//  - potential customers (owner, 2026-10-24): by Potential Level, high 20 / real 10 / not assessed 8 / low 3 / none 0,
//    plus 15 when the agreed next follow-up date has come (the level only ranks prospects that already have a reason)
//  - customer value: up to 10 more, by the average monthly purchases of the last 6 months
//    (2,000,000 AMD a month and more = 10), added only when there already is a reason to go
// Customers already visited today and no-visit channels (KF/CAS/CVO/PCO/OEM) are left out.
import { pool } from "../db/pool.js";
import { NOT_NO_VISIT_CHANNEL_SQL } from "../customers/routes/customers.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { DEBT_AGE_LATERAL, overdueDebtSql, debtAgeDaysSql } from "../money/debtAge.js";
import { inLiveOrderWindowSql, liveDebtMap, oldestDue } from "../money/liveDebt.js";
import { excelStopped } from "../erp/excelStopped.js";
import { repVisitSql } from "./visitCount.js";
import { repFilterSql } from "../customers/owner.js";

export async function visitPriorities(userId, limit = 8, now = new Date()) {
  const today = yerevanToday(now);
  // the rep's own customers (customers/owner.js: assigned_manager_id, or the channels he holds once owner_live is on): one parameter, $1
  const own = [];
  const mine = await repFilterSql(userId, "c", own);
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.erp_customer_id, c.customer_tier, c.potential_level, c.next_followup_date::text AS next_followup_date, c.visit_frequency_days, COALESCE(c.credit_term_days, 45) AS credit_term_days,
            (SELECT max(ch.timestamp) FROM checkins ch WHERE ch.customer_id = c.id AND ${repVisitSql("ch")}) AS last_visit,
            EXISTS (SELECT 1 FROM checkins ch WHERE ch.customer_id = c.id AND ${repVisitSql("ch")}
                    AND (ch.timestamp AT TIME ZONE 'Asia/Yerevan')::date = $2::date) AS visited_today,
            erp.debt_amd, ${overdueDebtSql("$2::date")} AS debt_overdue,
            COALESCE(${debtAgeDaysSql("$2::date")}, erp.days_since_payment) AS debt_days
     FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id ${DEBT_AGE_LATERAL}
     WHERE ${mine} AND ${NOT_NO_VISIT_CHANNEL_SQL}`,
    [own[0], today]
  );
  const erpIds = rows.map((r) => r.erp_customer_id).filter(Boolean);
  const rhythm = new Map();
  const monthly = new Map(); // erp id -> average purchases per month over the last 6 months (AMD)
  const overdueAmounts = new Map(); // customer id -> overdue part of the debt (AMD)
  // Excel stopped (plan X1, second review M3): the live debt and its own aging decide, an Excel row or not (no row = Excel debt 0)
  const stopped = await excelStopped(pool);
  if (stopped && rows.length) {
    const live = await liveDebtMap(pool, rows.map((r) => ({ id: r.id, erp_customer_id: r.erp_customer_id, debt_amd: r.debt_amd, credit_term_days: r.credit_term_days })), today);
    for (const r of rows) {
      const l = live.get(r.id);
      if (!l) continue;
      r.debt_amd = l.debt_amd;
      r.debt_overdue = l.aging.overdue_amd > 0;
      if (r.debt_overdue) {
        overdueAmounts.set(r.id, l.aging.overdue_amd);
        const worst = oldestDue(l.aging, Number(r.credit_term_days)); // by its own term (plan X3)
        if (worst) r.debt_days = worst.days_open;
      }
    }
  }
  if (erpIds.length) {
    const { rows: sales } = await pool.query(
      `SELECT erp_customer_id, SUM(COALESCE(revenue_amd, 0)) / 6 AS per_month FROM erp_order_lines
       WHERE erp_customer_id = ANY($1) AND order_date >= $2::date - 183 GROUP BY erp_customer_id`,
      [erpIds, today]
    );
    for (const s of sales) monthly.set(s.erp_customer_id, Number(s.per_month));
    // the overdue part of the LIVE debt (release 4): payments the Excel does not have yet already paid the oldest orders
    const owing = stopped ? [] : rows.filter((r) => r.erp_customer_id && Number(r.debt_amd) > 0 && r.debt_overdue);
    if (owing.length) {
      const live = await liveDebtMap(pool, owing, today);
      for (const r of owing) overdueAmounts.set(r.id, live.get(r.id)?.aging.overdue_amd ?? 0);
    }
    const { rows: stats } = await pool.query(
      `WITH days AS (
         SELECT erp_customer_id, order_date FROM erp_order_lines
         WHERE erp_customer_id = ANY($1) AND order_date >= $2::date - 400 GROUP BY erp_customer_id, order_date
       ), gaps AS (
         SELECT erp_customer_id, order_date, order_date - LAG(order_date) OVER (PARTITION BY erp_customer_id ORDER BY order_date) AS gap FROM days
       )
       SELECT erp_customer_id, MAX(order_date) AS last_order, COUNT(gap)::int AS n_gaps,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY gap) AS median_gap
       FROM gaps WHERE gap IS NOT NULL GROUP BY erp_customer_id`,
      [erpIds, today]
    );
    if (!stopped) for (const s of stats) rhythm.set(s.erp_customer_id, s);
    else {
      // keyed by the customer from here on (the app's orders below are per customer, an ERP id or not)
      const idsOf = new Map();
      for (const r of rows) if (r.erp_customer_id) idsOf.set(r.erp_customer_id, [...(idsOf.get(r.erp_customer_id) ?? []), r.id]);
      for (const [erpId, perMonth] of [...monthly]) {
        monthly.delete(erpId);
        for (const id of idsOf.get(erpId) ?? []) monthly.set(id, perMonth);
      }
    }
  }
  // Excel stopped (plan X3): the app's orders are the only new orders. The order days (rhythm) and the value per month add the app's
  // delivered / recorded orders no Excel order holds, inside the live debt's window (an older unmatched one is in the Excel already); the last order is the newer of the Excel's and the newest app order (not a draft,
  // not cancelled), as orderRhythm.js REORDER_DAYS_SINCE_SQL -- a customer who ordered in the app yesterday is not "dormant".
  if (stopped && rows.length) {
    const ids = rows.map((r) => r.id);
    const [{ rows: stats }, { rows: appValue }, { rows: newest }] = await Promise.all([
      pool.query(
        `WITH cs AS (SELECT id, erp_customer_id FROM customers WHERE id = ANY($1)),
         days AS (
           SELECT cs.id AS cid, l.order_date FROM erp_order_lines l JOIN cs ON cs.erp_customer_id = l.erp_customer_id
           WHERE l.order_date >= $2::date - 400 GROUP BY cs.id, l.order_date
           UNION
           SELECT o.customer_id, (o.created_at AT TIME ZONE 'Asia/Yerevan')::date FROM orders o
           WHERE o.customer_id = ANY($1) AND o.status IN ('delivered', 'recorded') AND o.erp_matched_order_id IS NULL AND o.cancelled_at IS NULL
             AND (o.created_at AT TIME ZONE 'Asia/Yerevan')::date >= $2::date - 400 AND ${inLiveOrderWindowSql("o")}
         ), gaps AS (
           SELECT cid, order_date, order_date - LAG(order_date) OVER (PARTITION BY cid ORDER BY order_date) AS gap FROM days
         )
         SELECT cid, to_char(MAX(order_date), 'YYYY-MM-DD') AS last_order, COUNT(gap)::int AS n_gaps,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY gap) AS median_gap
         FROM gaps WHERE gap IS NOT NULL GROUP BY cid`,
        [ids, today]
      ),
      pool.query(
        `SELECT o.customer_id, SUM(o.total_amd)::float8 / 6 AS per_month FROM orders o
         WHERE o.customer_id = ANY($1) AND o.status IN ('delivered', 'recorded') AND o.erp_matched_order_id IS NULL AND o.cancelled_at IS NULL
           AND (o.created_at AT TIME ZONE 'Asia/Yerevan')::date >= $2::date - 183 AND ${inLiveOrderWindowSql("o")}
         GROUP BY o.customer_id`,
        [ids, today]
      ),
      pool.query(
        `SELECT o.customer_id, to_char(max((o.created_at AT TIME ZONE 'Asia/Yerevan')::date), 'YYYY-MM-DD') AS d FROM orders o
         WHERE o.customer_id = ANY($1) AND o.status <> 'draft' AND o.cancelled_at IS NULL GROUP BY o.customer_id`,
        [ids]
      ),
    ]);
    const newestOf = new Map(newest.map((n) => [n.customer_id, n.d]));
    for (const st of stats) {
      const app = newestOf.get(st.cid);
      rhythm.set(st.cid, { ...st, last_order: app && app > st.last_order ? app : st.last_order });
    }
    for (const v of appValue) monthly.set(v.customer_id, (monthly.get(v.customer_id) || 0) + Number(v.per_month));
  }
  const keyOf = (r) => (stopped ? r.id : r.erp_customer_id);
  const todayMs = new Date(`${today}T00:00:00Z`).getTime();
  const out = [];
  for (const r of rows) {
    if (r.visited_today) continue;
    const reasons = [];
    let score = 0;
    let money = 0; // what a visit can bring in (AMD), shown on the card
    let moneyKind = "debt"; // "debt" = overdue amount to collect, "monthly" = a usual month of orders
    const debt = Number(r.debt_amd) || 0;
    if (debt > 0 && r.debt_overdue) {
      const overdue = overdueAmounts.get(r.id) || Math.round(debt);
      score += 30 + Math.min(20, Math.round(overdue / 50000));
      money += overdue;
      reasons.push({ type: "debt", amount: overdue, days: r.debt_days });
    }
    const lastVisitMs = r.last_visit ? new Date(r.last_visit).getTime() : null;
    const daysSinceVisit = lastVisitMs === null ? null : Math.floor((now.getTime() - lastVisitMs) / 86400000);
    const overdueDays = daysSinceVisit === null ? null : daysSinceVisit - r.visit_frequency_days;
    if (daysSinceVisit === null) {
      score += 15 + (["gold", "silver"].includes(r.customer_tier) ? 10 : 0);
      reasons.push({ type: "never_visited" });
    } else if (overdueDays > 0) {
      score += Math.min(30, overdueDays * 2);
      reasons.push({ type: "visit_overdue", days: overdueDays });
    }
    if (r.customer_tier === "potential") {
      // The agreed follow-up date is a reason of its own; the level only ranks prospects that already have one (it never adds a customer to the card).
      if (r.next_followup_date && r.next_followup_date <= today) {
        score += 15;
        reasons.push({ type: "followup_due", date: r.next_followup_date });
      }
      if (score > 0) {
        score += { 4: 20, 3: 10, 2: 3, 1: 0 }[r.potential_level] ?? 8;
        if (r.potential_level >= 3 || r.potential_level === null) reasons.push({ type: "potential", level: r.potential_level });
      }
    }
    const st = rhythm.get(keyOf(r));
    if (st && st.n_gaps >= 3 && st.median_gap >= 7 && st.median_gap <= 90) {
      const sinceOrder = Math.round((todayMs - new Date(`${String(st.last_order.toISOString?.().slice(0, 10) ?? st.last_order)}T00:00:00Z`).getTime()) / 86400000);
      if (sinceOrder > Math.max(st.median_gap * 1.5, st.median_gap + 7) && sinceOrder <= 365) {
        score += 20;
        reasons.push({ type: "dormant", days: sinceOrder, usual: Math.round(st.median_gap) });
      } else if (sinceOrder >= st.median_gap && sinceOrder <= 365) {
        score += 10;
        reasons.push({ type: "reorder_due", days: sinceOrder, usual: Math.round(st.median_gap) });
      }
    }
    if (score > 0) {
      const perMonth = monthly.get(keyOf(r)) || 0;
      score += Math.min(10, Math.round(perMonth / 200000));
      if (!money && perMonth > 0) {
        money = Math.round(perMonth); // a usual month of orders is what a visit can win back
        moneyKind = "monthly";
      }
      out.push({ customer_id: r.id, name: r.name, score, money_amd: Math.round(money), money_kind: moneyKind, reasons });
    }
  }
  out.sort((a, b) => b.score - a.score || b.money_amd - a.money_amd || a.name.localeCompare(b.name));
  return out.slice(0, limit);
}
