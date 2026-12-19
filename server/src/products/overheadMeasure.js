// The overhead items measured from the cash ledger (owner, 2026-12-19; docs/data-simplification-plan.md step B5): the maths and the rules,
// pure (no database). overheadFromLedger.js loads the numbers and applies the outcome through costModelStore.js.
//
// WINDOW: the last 12 FULL calendar months before today's month, in Yerevan's calendar (run on 2027-01-01 -> 2026-01-01 .. 2026-12-31).
//
// MEASURE, per item, over the window:
//   spend      = money OUT of the ledger (cash_entries.amount_amd < 0, as a positive number) in the item's categories and their subcategories
//                (internal transfers and the owner's money never count; a loan's principal never counts: a financing category counts only
//                when it is mapped by its own name, as "interest" is)
//   payroll    = spend - the commissions the app pays (salaries are paid with the commission inside; the model counts commissions apart).
//                Per month: the commission of the app's Payroll when the app holds one for that month (a person on the payroll with a %
//                rule), else the cost model's rates on that month's sales (commDirector / commRep by the sales line's direction).
//   % of price = spend / sales x 100           (sales = erp_order_lines.revenue_amd, VAT-inclusive, as the Sales report counts revenue)
//   AMD / litre = spend / litres sold           (litres = qty x line_liters(size_l), as the Sales report counts litres; migration 255)
//   Both rounded to 2 decimals, like the values typed by hand.
//
// APPLY (decideItems): an item that is not mapped stays manual; a frozen item is measured but never changed; a value that moved by more
// than 25 % of the current value waits for a person (pending); within 25 % it applies -- unless dollar rows of the item's categories have
// no rate (cash_entries.fx_missing: counted as 0 AMD, so the value is too low): then it always waits. A value a person rejected for this
// item and window is never proposed or applied again (another value may be). Not enough data (a month of the 12 without a single ledger
// row or without sales, or no litres at all) applies nothing.
import { COST_ITEM_MAX, commissionPct } from "../../../client/public/js/costModel.js";

export const WINDOW_MONTHS = 12;
/** More than this relative change (|new - old| / old) waits for a confirmation. */
export const CHANGE_LIMIT = 0.25;

const round2 = (n) => Math.round(n * 100) / 100;
const pad = (n) => String(n).padStart(2, "0");

/** "YYYY-MM" plus `delta` months. */
export function addMonths(month, delta) {
  const [y, m] = month.split("-").map(Number);
  const i = y * 12 + (m - 1) + delta;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
}

/** The 12 full months before the month of `today` ("YYYY-MM-DD", Yerevan): { from, to, months }. */
export function windowFor(today) {
  const thisMonth = String(today).slice(0, 7);
  const first = addMonths(thisMonth, -WINDOW_MONTHS);
  const months = Array.from({ length: WINDOW_MONTHS }, (_, i) => addMonths(first, i));
  const last = months[months.length - 1];
  const [y, m] = last.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${first}-01`, to: `${last}-${pad(lastDay)}`, months };
}

/**
 * The commission of each month taken out of payroll.
 *   payroll: { month: amd } -- the app's Payroll commission, only for the months where the app holds one
 *   salesByChannel: { month: [{ channel, amd }] } -- the month's sales by direction, for the months without
 *   model: the company cost model (commDirector / commRep), with the directions' commission kinds already loaded (costModel.js)
 * -> { month: { source: "payroll" | "rates", amd } }
 */
export function commissionByMonth(months, { payroll = {}, salesByChannel = {}, model }) {
  const out = {};
  for (const m of months) {
    if (Object.hasOwn(payroll, m) && Number.isFinite(Number(payroll[m]))) {
      out[m] = { source: "payroll", amd: Math.round(Number(payroll[m])) };
    } else {
      const amd = (salesByChannel[m] ?? []).reduce((s, r) => s + (Number(r.amd) || 0) * (commissionPct(r.channel || null, model) / 100), 0);
      out[m] = { source: "rates", amd: Math.round(amd) };
    }
  }
  return out;
}

/**
 * Measures every mapped item.
 *   months: the window's 12 months; items: the model's items ({ id, kind }); rules: Map id -> { categories, subtract_commission }
 *   resolved: Map id -> [{ name, id | null }] (the category names of the rule, found or not)
 *   spend: { itemId: { month: amd } } (positive = money out); sales / liters: { month: number }; ledgerMonths: months with any ledger row
 *   commission: commissionByMonth's answer; fxMissing: { itemId: rows } -- money-out dollar rows without a rate (not counted)
 * -> { enough, reasons: [...], totals: { sales, liters, months_with_sales, months_with_ledger }, items: { id: {...} } }
 */
export function measureOverhead({ months, items, rules, resolved = new Map(), spend = {}, sales = {}, liters = {}, ledgerMonths = [], commission = {}, fxMissing = {} }) {
  const sum = (obj) => months.reduce((s, m) => s + (Number(obj?.[m]) || 0), 0);
  const totalSales = sum(sales);
  const totalLiters = sum(liters);
  const ledger = new Set(ledgerMonths);
  const monthsWithLedger = months.filter((m) => ledger.has(m)).length;
  const monthsWithSales = months.filter((m) => (Number(sales[m]) || 0) > 0).length;
  const reasons = [];
  if (monthsWithLedger < months.length) reasons.push("ledger_months");
  if (monthsWithSales < months.length) reasons.push("sales_months");
  if (!(totalSales > 0)) reasons.push("no_sales");
  if (!(totalLiters > 0)) reasons.push("no_liters");
  const out = {};
  for (const item of items) {
    const rule = rules.get(item.id);
    if (!rule || !rule.categories?.length) continue;
    const names = resolved.get(item.id) ?? rule.categories.map((name) => ({ name, id: null }));
    const found = names.filter((n) => n.id != null);
    const gross = Math.round(sum(spend[item.id]));
    const comm = rule.subtract_commission ? Math.round(months.reduce((s, m) => s + (commission[m]?.amd ?? 0), 0)) : 0;
    const net = gross - comm;
    const base = item.kind === "pct" ? totalSales : item.kind === "liter" ? totalLiters : null;
    let value = null;
    let problem = null;
    if (!found.length) problem = "no_category";
    else if (base === null) problem = "unsupported_kind";
    else if (!(base > 0)) problem = "no_base";
    else if (net < 0) problem = "negative";
    else {
      value = round2(item.kind === "pct" ? (net / base) * 100 : net / base);
      if (value > COST_ITEM_MAX[item.kind]) problem = "out_of_range";
    }
    out[item.id] = {
      kind: item.kind,
      categories: names,
      spend_amd: gross,
      ...(rule.subtract_commission
        ? { commission_amd: comm, commission_months: { payroll: months.filter((m) => commission[m]?.source === "payroll").length, rates: months.filter((m) => commission[m]?.source === "rates").length } }
        : {}),
      net_amd: net,
      fx_missing_rows: Number(fxMissing[item.id]) || 0,
      base: base === null ? null : item.kind === "pct" ? Math.round(base) : round2(base),
      value: problem && problem !== "out_of_range" ? null : value,
      problem,
    };
  }
  return {
    enough: reasons.length === 0,
    reasons,
    totals: { sales_amd: Math.round(totalSales), liters: round2(totalLiters), months_with_sales: monthsWithSales, months_with_ledger: monthsWithLedger },
    items: out,
  };
}

/** |new - old| / old; a change from 0 to anything is infinite. */
export function relativeChange(current, measured) {
  const c = Number(current);
  const m = Number(measured);
  if (c === m) return 0;
  if (c === 0) return Infinity;
  return Math.abs(m - c) / Math.abs(c);
}

/** The key of a rejected value: item and value (2 decimals, as measured). */
export const rejectedKey = (itemId, value) => `${itemId}|${Math.round(Number(value) * 100) / 100}`;

/**
 * What happens to each item: { id: { action, current, measured, change, why? } }. action:
 *   manual (not measured) | frozen | not_enough_data | no_category | problem (unsupported / negative / out of range) | unchanged |
 *   apply (within 25 %) | pending (more than 25 %, or dollar rows without a rate (why: "fx_missing"): waits for a confirmation) |
 *   rejected (this exact value was rejected for this item and window: neither applied nor proposed again)
 * rejected: Set of rejectedKey(item, value) for the window being measured.
 */
export function decideItems({ items, rules, measurement, rejected = new Set() }) {
  const out = {};
  for (const item of items) {
    const rule = rules.get(item.id);
    const m = measurement.items[item.id];
    const current = Number(item.value);
    if (!rule || !rule.categories?.length || !m) {
      out[item.id] = { action: "manual", current };
      continue;
    }
    const base = { current, measured: m.value };
    if (rule.frozen) out[item.id] = { action: "frozen", ...base };
    else if (!measurement.enough) out[item.id] = { action: "not_enough_data", ...base };
    else if (m.problem === "no_category") out[item.id] = { action: "no_category", ...base };
    else if (m.problem) out[item.id] = { action: "problem", problem: m.problem, ...base };
    else {
      const change = relativeChange(current, m.value);
      const fx = (m.fx_missing_rows ?? 0) > 0;
      let action = change === 0 ? "unchanged" : change > CHANGE_LIMIT || fx ? "pending" : "apply";
      if (action !== "unchanged" && rejected.has(rejectedKey(item.id, m.value))) action = "rejected";
      out[item.id] = {
        action,
        ...base,
        change: Number.isFinite(change) ? Math.round(change * 10000) / 10000 : null,
        ...(fx && action === "pending" && change <= CHANGE_LIMIT ? { why: "fx_missing" } : {}),
      };
    }
  }
  return out;
}
