// The one "where is the cash now" mark (owner, 2026-11-23), drawn from the server's `cash_place` (shared/cashPlace.js): the same words
// and colours on the Payments list, the payment sheet, the customer's payments, the request card and the money ledger.
import { t } from "./i18n.js";
import { escapeHtml, formatDateTime } from "./util.js";

// amber = still on its way to the office, green = the company has it, red = refused
const CLS = { with_rep: "badge-warning", on_the_way: "badge-info", with_director: "badge-warning", office: "badge-success", rejected: "badge-danger" };

// A person's name in a text, with its Armenian ending: "{name}ի մոտ" -> "Արտակի մոտ", "Աննայի մոտ". Function replacements: a name is put in as
// it is (a "$&" in a name is not a pattern).
export function withName(text, name) {
  const who = name || "—";
  return text.replace(/\{name\}(ից|ի)?/, (_, ending) => (ending ? `${who}${/[աոաao]$/i.test(who) ? "յ" : ""}${ending}` : who));
}

export function cashPlaceText(place) {
  if (!place) return "";
  // what the CEO or admin received himself is at the office too (owner, 2026-12-27); who holds it stands on the payment's sheet
  return withName(t(`cash_place_${place.place}`), place.name).replace("{to}", () => place.to || "—");
}

export function cashPlaceChipHtml(place, { extraClass = "" } = {}) {
  if (!place) return "";
  const text = escapeHtml(cashPlaceText(place));
  return `<span class="badge cash-place-chip ${CLS[place.place] ?? "badge-neutral"}${extraClass ? ` ${extraClass}` : ""}" data-cash-place="${place.place}" title="${text}">${text}</span>`;
}

/** A payment of a customer that is not its collector's now (server money/lateMoney.js): whose it is, and when it was entered -- the payment's own date is what the collector typed. */
export const lateNoteText = (repName, enteredAt) =>
  t(repName ? "late_note" : "late_note_nobody").replace("{name}", () => repName).replace("{date}", formatDateTime(enteredAt));
