// The small "Promo" tag of an order line charged at a "special period" price (plan 1.1): the order screens, the order card and the approval
// card. Its own file, so the screens that show it need only the common texts (i18nAreas.js).
import { escapeHtml } from "./util.js";
import { t } from "./i18n.js";

export function promoTagHtml() {
  return `<span class="promo-tag">${escapeHtml(t("promo_tag"))}</span>`;
}
