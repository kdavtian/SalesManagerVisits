import { groupDigits } from "./util.js";

// Pieces shared by every screen that browses the product catalog the way the New order screen does (chips, search,
// categories, stars): New order and the gold customers' Special pricelist.
// Category filter groups, from the Product Family recorded in the workbook:
// the non-engine families are categories of their own, every other family
// (Edge, Magnatec, GTX, CRB, Vecton, ON, Engine Oil, ...) is engine oil.
export const NON_ENGINE_CATEGORIES = ["Transmission", "Brake fluid", "Hydraulic", "Antifreeze", "Grease", "EV fluids", "Merch", "Other"];
// Workbook family -> category where the names differ (Castrol ON = EV fluids).
const FAMILY_TO_CATEGORY = { on: "EV fluids" };
export const CATEGORY_LABEL_KEY = {
  "Engine oil": "category_engine_oil",
  Transmission: "category_transmission",
  "Brake fluid": "category_brake_fluid",
  Hydraulic: "category_hydraulic",
  Antifreeze: "category_antifreeze",
  Grease: "category_grease",
  "EV fluids": "category_ev_fluids",
  Merch: "category_merch",
  Other: "category_other",
};
export function productCategory(product) {
  const family = (product.family || "").trim();
  const match = FAMILY_TO_CATEGORY[family.toLowerCase()] || NON_ENGINE_CATEGORIES.find((c) => c.toLowerCase() === family.toLowerCase());
  return match || (family.toLowerCase() === "transmission oils" ? "Transmission" : "Engine oil");
}

// Can it be sold now: the FREE stock (server available_qty: Excel stock - held by orders + returns and purchases received in the app and not
// in Excel yet; orders/appStock.js), the same number the order screen's warning and the server's save check use. Owner, 2026-12-24: Royal
// 5w40 with 0 in Excel and 10 received in Warehouse > Incoming was hidden by "Available only" (it read the Excel stock_qty alone).
// null/undefined stock means the catalog doesn't track stock for this product -- treated as available, same as stockWarning does.
export function isAvailable(product) {
  const free = product.available_qty ?? product.stock_qty;
  return free === null || free === undefined || Number(free) > 0;
}

// "−2,000" / "+17,000" / "0" -- the difference of a price to the Silver price.
export function priceDiffChipHtml(price, silver) {
  if (!(Number(silver) > 0) || price == null) return "";
  const diff = Math.round(Number(price) - Number(silver));
  const text = diff === 0 ? "0" : `${diff > 0 ? "+" : "−"}${groupDigits(Math.abs(diff))}`;
  return `<span class="price-diff ${diff < 0 ? "price-diff-down" : diff > 0 ? "price-diff-up" : ""}">${text}</span>`;
}

