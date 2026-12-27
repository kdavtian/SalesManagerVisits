// Cashflow categories in the person's language (owner, 2026-12-27). The category's `name` stays its key and English name; the server sends the
// Armenian names beside it (server/src/money/cashCategoryNames.js) and every screen words a category through catName().
import { getLang } from "./i18n.js";

let names = {};

/** Keeps the names an answer carries (`category_names`) and hands the answer on. */
export function rememberCategoryNames(answer) {
  if (answer?.category_names) names = answer.category_names;
  return answer;
}

export const catName = (name) => (getLang() === "hy" && names[String(name ?? "").toLowerCase()]) || name || "";
