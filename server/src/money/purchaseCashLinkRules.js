// Plan step C6 (owner 2026-12-21): the rules of the link between an extra cost of a purchase (purchase_costs) and the Cashflow row that
// paid it (cash_entries). No SQL, no req / res: the SQL is purchaseCashLink.js, the routes are products/routes/purchaseCosts.js and
// money/routes/cashflow.js. Owner decisions: typed once on either screen; a correction on either side updates both; deleting one asks
// (default "Delete both", "Unlink only" offered; an old client that sends no choice gets "Unlink only"); only app rows are linked.
import { canLinkPurchaseCash, canSeeCashflow } from "../shared/roles.js";
import { DEFAULT_DISTRIBUTION, PURCHASE_COST_KINDS, costAmd } from "../products/purchaseCostAllocation.js";

/** The Cashflow group whose leaves pay purchase costs (migration 193), as a lower-case name. */
export const GOODS_GROUP = "goods & import";

/** Which Cashflow category (lower-case name, under Goods & import) a cost kind is paid from. */
export const KIND_CATEGORY = Object.freeze({
  freight: "transportation", unloading: "transportation", local_transport: "transportation", storage: "transportation",
  customs_duty: "customs", eco_fee: "customs", excise: "customs", import_vat: "customs", broker: "customs",
  bank_fee: "purchase", certificates: "purchase", other: "purchase",
});
/** The kind a Cashflow row of that category starts with in "For purchase" (the person can change it). */
const CATEGORY_KIND = Object.freeze({ transportation: "freight", customs: "customs_duty", purchase: "other" });
export const defaultKindFor = (categoryName) => CATEGORY_KIND[String(categoryName ?? "").trim().toLowerCase()] ?? "other";
export const isCostKind = (k) => PURCHASE_COST_KINDS.includes(k);
export const defaultDistribution = (kind) => DEFAULT_DISTRIBUTION[kind] ?? "value";

/** Rows that may be linked: made in the app. Excel rows are replaced at every Excel sync (the cash_ledger switch). */
export const LINKABLE_ORIGINS = Object.freeze(["manual", "bank"]);
export const isLinkableOrigin = (origin) => LINKABLE_ORIGINS.includes(origin);
/** "Link a Cashflow row" lists the rows dated this many days around the purchase's date. */
export const LINK_WINDOW_DAYS = 60;

/** Who may type the money once on both sides (owner 2026-12-21, item 6): roles.js canLinkPurchaseCash (Cashflow write AND purchase costs). */
export const mayLink = (role) => canLinkPurchaseCash(role);

/** The fields of a cost that tell how it was paid (the Cashflow row, its account and date): Cashflow data. */
export const PAYMENT_FIELDS = Object.freeze(["cash_entry_id", "paid_account", "paid_date"]);
/** A cost as `role` may read it: without PAYMENT_FIELDS for who does not see Cashflow (a sales director reads the costs, not the payments). */
export const costForReader = (role, cost) =>
  canSeeCashflow(role) || !cost ? cost : Object.fromEntries(Object.entries(cost).filter(([k]) => !PAYMENT_FIELDS.includes(k)));

/** What happens to the partner of a deleted linked row: "delete" only when the screen says so; no flag (an old client) = "unlink". */
export const partnerMode = (flag) => (String(flag ?? "").toLowerCase() === "delete" ? "delete" : "unlink");

/**
 * The money of the Cashflow row that pays a cost: { currency, amount (positive, as the row's own currency), fx_rate, amount_amd (positive) }.
 * AMD as typed; USD as typed with the cost's rate; EUR (Cashflow keeps AMD and USD only) in whole AMD = amount x rate.
 */
export function cashMoneyOfCost(cost) {
  if (cost.currency === "USD") {
    const amount = Math.round(Number(cost.amount) * 100) / 100;
    return { currency: "USD", amount, fx_rate: Number(cost.rate), amount_amd: Math.round(amount * Number(cost.rate) * 100) / 100 };
  }
  const amd = cost.currency === "EUR" ? costAmd(cost) : Math.round(Number(cost.amount) * 100) / 100;
  return { currency: "AMD", amount: amd, fx_rate: null, amount_amd: amd };
}

/**
 * The cost's money after its Cashflow row changed: { amount, currency, rate } or null when the row still says what the cost says (an EUR
 * cost whose AMD row kept amount x rate stays in EUR). Otherwise the row is what was paid: USD keeps USD with the row's rate, AMD becomes
 * an AMD cost. row: { amount (signed or not), currency, fx_rate }.
 */
export function costMoneyFromCash(row, cost) {
  const same = cashMoneyOfCost(cost);
  const amount = Math.round(Math.abs(Number(row.amount)) * 100) / 100;
  const rate = row.currency === "USD" ? Number(row.fx_rate) : null;
  if (row.currency === same.currency && amount === same.amount && (row.currency !== "USD" || rate === same.fx_rate)) return null;
  return row.currency === "USD" ? { amount, currency: "USD", rate } : { amount, currency: "AMD", rate: null };
}

/** The line both histories show about the link ("Purchase INV-7 · Unloading" / "Cashflow row #12"). */
export const linkNote = ({ invoiceNo, invoiceId, kind, entryId, what }) =>
  [what, `purchase ${invoiceNo || `#${invoiceId}`}`, kind ? `cost ${kind}` : null, entryId ? `Cashflow row #${entryId}` : null].filter(Boolean).join(" · ");
