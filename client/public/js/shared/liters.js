// Litres, the one rule (plan step B4, owner 2026-12-18), one dependency-free file for every screen and the server: a screen that needs
// only litres (the company dashboard) imports this instead of the whole cost model and its texts. costModel.js re-exports it.
// The version of this rule (and of migration 255's SQL twin). Change it whenever the rule changes: stored figures that depend on litres
// (the Vaghinak funnel's stages) are re-recorded without counting the change as real moves.
export const LITRE_RULE_VERSION = "2026-12-18";

// "4L" / "0,5 l" / "208 L" / "1 liter" / "4 լ" / "500 ml" -> 4 / 0.5 / 208 / 1 / 4 / 0.5. Only a number FOLLOWED BY a litre marker counts
// (L, l, ltr, litre(s), liter(s), Armenian լ / լիտր, Russian л; ml / մլ / мл are thousandths): "12 pcs", "5 kg", "set", "1 lb" say
// nothing about litres -> 0 (before plan step B2 any leading number was read as litres, so "12 pcs" was a 12-litre pack).
// A count in front multiplies: "4x1L" / "12 × 0,5 L" -> 4 / 6.
const LITER_UNIT = /(?:(\d+)\s*[x×*х]\s*)?(\d+(?:[.,]\d+)?)\s*(ml|մլ|мл|lit(?:re|er)s?|ltr|l|լիտր|լ|л)(?![a-z\u0400-\u04ff\u0531-\u058f])/i;
// A non-breaking space (U+00A0, U+202F: Excel and Word texts) is a plain space, said here on purpose: the SQL twin does the same.
const NBSP = /[\u00a0\u202f]/g;
const plainSpaces = (text) => String(text ?? "").replace(NBSP, " ");
export function litersOfUnit(unit) {
  const m = LITER_UNIT.exec(plainSpaces(unit));
  if (!m) return 0;
  const n = Number(m[2].replace(",", ".")) * (m[1] ? Number(m[1]) : 1);
  if (!Number.isFinite(n) || !(n > 0)) return 0;
  return /^(ml|մլ|мл)$/i.test(m[3]) ? n / 1000 : n;
}
// The litres in one item of a product row: its own size field (products.size_l) when filled in, else what the unit text says; 0 for a
// product without litres (a filter, merch) -- such a product needs none anywhere (owner, 2026-12-18).
// THE one rule for a product's litres (plan step B4): every screen, report and check reads it from here, and the SQL readers call the
// database function product_liters(size_l, unit) of migration 255, which is this same rule (a parity test keeps the two equal).
export function productLiters(product) {
  const size = Number(product?.size_l);
  return Number.isFinite(size) && size > 0 ? size : litersOfUnit(product?.unit);
}
// The litres of one ERP order line from its own size text (the Excel's "Size, L" column: "4", "0,5", "4L", "4 L"): a plain number IS
// litres there (the column is in litres), anything else is read like a unit text ("12 pcs" -> 0). SQL: line_liters(text), migration 255.
// A reader that knows the line's product takes productLiters(product) first and this only when the product has no litres.
const PLAIN_NUMBER = /^\s*(\d+(?:[.,]\d+)?)\s*$/;
export function lineLiters(sizeText) {
  const m = PLAIN_NUMBER.exec(plainSpaces(sizeText));
  if (m) {
    const n = Number(m[1].replace(",", "."));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return litersOfUnit(sizeText);
}
