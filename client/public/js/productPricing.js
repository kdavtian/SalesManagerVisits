// Tier price of a catalog product for a customer tier -- shared by the order screen and the "usual order"
// estimate on the customer card. Mirrors tierListPrice on the server: an empty bronze falls back to silver;
// silver AND gold pay the silver list (gold differs only by its special prices, owner 2026-11-07);
// bronze/potential/competitor customers pay the bronze (standard) price.
export function numOrNull(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function tierPrice(product, tier) {
  const pos = (v) => (numOrNull(v) > 0 ? numOrNull(v) : null);
  const silverRaw = pos(product.silver_price_amd);
  const bronze = pos(product.bronze_price_amd) ?? pos(product.unit_price_amd) ?? silverRaw ?? 0;
  if (tier === "silver" || tier === "gold") return silverRaw ?? bronze;
  return bronze;
}

// "Special period" (promo) price on an order (owner, 2026-11-29, plan 1.1): the promo is charged only when it is LOWER than what the
// customer would otherwise pay (their tier price, or a Gold customer's special price). Shared by the order screen and the server
// (server/src/products/customerPrice.js), so the price the rep sees is the price the server charges.
// Returns { price, promo } -- promo true when the promo price won; regular = what the customer would otherwise pay.
export function applyPromo(regular, promoPrice) {
  const base = Number(regular) || 0;
  const promo = numOrNull(promoPrice);
  if (promo !== null && promo > 0 && promo < base) return { price: promo, promo: true, regular: base };
  return { price: base, promo: false, regular: base };
}
