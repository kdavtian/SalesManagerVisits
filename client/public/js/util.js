import { getLang, t } from "./i18n.js";
import { placeLabel, hasArmenianScript } from "./places.js";
import { prepareSearchText, matchKind } from "./shared/searchKey.js";
import { exactErpId, sameErpId, searchMatches } from "./shared/searchQuery.js";

// Current value of a theme colour token for places that cannot use var()
// (Leaflet draws SVG strokes via setAttribute).
export function cssColor(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

// Saves a generated file WITHOUT navigating the app to it (an installed PWA
// has no browser chrome, so opening a file URL in the window leaves no way
// back): phones get the native share sheet (Files, WhatsApp, Mail...), desktop
// gets a normal download.
export async function saveBlob(blob, filename) {
  const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
  const touch = navigator.maxTouchPoints > 0 && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (touch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      if (err?.name === "AbortError") return; // user dismissed the sheet
      // iOS refuses navigator.share() once the tap that started the export is
      // "used up" by the await on the file (NotAllowedError). Falling back to
      // a plain download would open the file full-screen inside the installed
      // app with no way back, so ask for one more tap in an in-app sheet
      // (a fresh gesture, which share() accepts) that can always be closed.
      await offerFileShare(file, blob, filename);
      return;
    }
  }
  triggerDownload(blob, filename);
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function offerFileShare(file, blob, filename) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `
      <div class="sheet info-popup">
        <button type="button" class="icon-btn sheet-close-x" data-action="close" aria-label="${t("close")}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        <h2>${t("file_ready")}</h2>
        <p class="muted">${escapeHtml(filename)}</p>
        <div class="sheet-actions">
          <button type="button" class="btn btn-primary" data-action="share">${t("file_share")}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    const done = () => {
      overlay.remove();
      resolve();
    };
    overlay.addEventListener("click", (e) => e.target === overlay && done());
    overlay.querySelectorAll('[data-action="close"]').forEach((b) => b.addEventListener("click", done));
    overlay.querySelector('[data-action="share"]').addEventListener("click", async () => {
      try {
        await navigator.share({ files: [file] });
      } catch (err) {
        if (err?.name !== "AbortError") triggerDownload(blob, filename);
      }
      done();
    });
  });
}

// GET a file (CSV/Excel export) with the session cookie and save it as above.
export async function downloadFromUrl(url, fallbackName) {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `HTTP ${res.status}`);
  }
  const disposition = res.headers.get("content-disposition") || "";
  const name = /filename="?([^";]+)"?/i.exec(disposition)?.[1] || fallbackName;
  await saveBlob(await res.blob(), name);
}

export function escapeHtml(str) {
  return String(str ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// A customer's name shown as plain text somewhere in a detail sheet (order
// detail, payment detail, a check-in's visit detail, ...), made tappable to
// jump straight to that customer's own card -- one shared convention
// (markup + wiring) instead of every view inventing its own link styling.
// Falls back to plain escaped text when no id is available (an ERP order
// whose customer was never linked into this app, e.g.) rather than linking
// to a route that would 404. `tag` defaults to a <span> so this can sit
// inline inside a heading like <h2>; role="button" gives it the same
// keyboard/AT semantics a real <button> would, without the nesting
// restriction a <button> has against sitting inside another interactive row.
export function customerNameLinkHtml(name, customerId, tag = "span", extraClass = "") {
  if (!customerId) return escapeHtml(name || "");
  const cls = extraClass ? `customer-name-link ${extraClass}` : "customer-name-link";
  return `<${tag} class="${cls}" role="button" tabindex="0" data-customer-id="${escapeHtml(String(customerId))}">${escapeHtml(name || "")}</${tag}>`;
}

// Wires up every customerNameLinkHtml() the given container currently
// contains -- call once after setting .innerHTML, same as any other
// delegated-listener activation helper in this file (activateDialog,
// activateCombobox, ...). `navigate` is the app's own navigate(hash)
// function, threaded through from the view same as everywhere else it's
// used (see app.js) -- this module has no direct import for it since it's
// per-render state, not a singleton.
export function activateCustomerNameLinks(container, navigate) {
  container.querySelectorAll(".customer-name-link[data-customer-id]").forEach((el) => {
    const go = (e) => {
      e.stopPropagation();
      navigate(`#/customers/${el.dataset.customerId}`);
    };
    el.addEventListener("click", go);
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      go(e);
    });
  });
}

// Tapping a product anywhere it is listed (Price list, Warehouse stock, To order) opens its product card (owner, 2026-11-22). One delegated
// listener on a container that stays on screen: any element inside it with data-open-product="<id>" opens #/product/<id>; the innermost one
// wins, so a size pill inside a product card opens that size. Enter / Space work too for the ones made focusable (role="button" tabindex="0").
export function activateProductOpen(container, navigate) {
  const target = (e) => e.target.closest("[data-open-product]");
  container.addEventListener("click", (e) => {
    const el = target(e);
    if (el && container.contains(el)) navigate(`#/product/${el.dataset.openProduct}`);
  });
  container.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const el = target(e);
    if (!el || el !== e.target) return; // only the focused card itself, never a search field or button inside the list
    e.preventDefault();
    navigate(`#/product/${el.dataset.openProduct}`);
  });
}

// Normalizes any Armenian phone number a user might type/paste (with or
// without +374, spaces, dashes, a leading 0, or a leading 8) into a plain
// digit string prefixed with the country code, e.g. "374910070 19" or
// "091007019" both become "37491007019". Used both to format for display
// and to normalize before saving, so the two always agree on one shape.
export function normalizePhone(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("00374")) digits = digits.slice(2);
  if (digits.startsWith("374")) return digits;
  // A local Armenian number is dialed with a leading 0 (or sometimes 8);
  // strip it before prefixing the country code.
  if (digits.startsWith("0") || digits.startsWith("8")) digits = digits.slice(1);
  return `374${digits}`;
}

// Renders a normalized "374XXXXXXXXX" digit string as "+374 XX XXXXXX" --
// the one display shape every phone number in the app should share. Falls
// back to the raw input unchanged if it doesn't look like an Armenian
// number (e.g. already something else entirely), rather than mangling it.
export function formatPhoneDisplay(raw) {
  if (!raw) return "";
  const digits = normalizePhone(raw);
  if (!digits.startsWith("374") || digits.length !== 11) return String(raw);
  return `+374 ${digits.slice(3, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`;
}

// Typing mask for phone fields: whatever is typed or pasted (091007019, +37491007019, 91 007 019 ...)
// becomes "+374 91 007 019" as the digits come in. The country code can't be typed over, and a
// leading 0 (local dialling) is dropped. Saved as digits only: "+" + the digits (server: phoneFormat.js).
export function formatPhoneInput(raw) {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00374")) d = d.slice(2);
  if (d.startsWith("374")) d = d.slice(3);
  else if (d === "3" || d === "37") d = ""; // inside the country code
  else if (d.startsWith("0")) d = d.slice(1);
  d = d.slice(0, 8);
  const groups = [d.slice(0, 2), d.slice(2, 5), d.slice(5)].filter(Boolean);
  return `+374 ${groups.join(" ")}`.trimEnd();
}

// Local digits (after +374) of whatever is in the field; same rules as formatPhoneInput.
function phoneLocalDigits(raw) {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("00374")) d = d.slice(2);
  if (d.startsWith("374")) d = d.slice(3);
  else if (d === "3" || d === "37") d = "";
  else if (d.startsWith("0")) d = d.slice(1);
  return d.slice(0, 8);
}
// Caret position in the masked text right after the first `count` local digits ("+374 " when 0).
function phoneCaretAfter(masked, count) {
  if (count <= 0) return Math.min(5, masked.length);
  let seen = 0;
  for (let i = 5; i < masked.length; i++) {
    if (/\d/.test(masked[i]) && ++seen === count) return i + 1;
  }
  return masked.length;
}

// Puts the masked text into the field with the SMALLEST edit instead of replacing the whole value, and never moves the caret
// when the person is typing at the end of the number (the usual case). iPhone Safari keeps a live text-input session with
// its keyboard: replacing the whole value and forcing the selection inside the very event of a keystroke (what this used to
// do at every group boundary, after the 3rd and the 6th digit) can make that session drop the NEXT key -- reported as "the 6
// does not type" (it is the key right after "+374 33 000 9"; desktop browsers never showed it). Typing at the end now only
// rewrites the tail after the first changed character and does not touch the selection at all; only editing in the MIDDLE of
// a number sets the caret (needed there, and a person editing a saved number is not mid-way through a quick sequence of keys).
function applyMask(el, masked, caretPos) {
  const old = el.value;
  let start = 0;
  const max = Math.min(old.length, masked.length);
  while (start < max && old[start] === masked[start]) start++;
  try {
    el.setRangeText(masked.slice(start), start, old.length, "end"); // caret ends at the end of the text
  } catch {
    el.value = masked;
  }
  if (caretPos >= masked.length) return; // typing at the end: the caret is already there, nothing to set
  // Editing in the middle: put the caret back by digit count (right away: a deferred move would let the next fast key land
  // at the old place).
  try {
    el.setSelectionRange(caretPos, caretPos);
  } catch {
    // some input types refuse selection ranges; the value is already right
  }
}

// One delegated listener masks every <input name="phone"> in the app, present and future.
// Editing keeps the caret where the person is working (it used to jump to the end after every key, so fixing a digit
// in the middle of a saved number put the next digits at the END, where a full number swallowed them), backspace over
// a space removes the digit before it instead of doing nothing, and typing a digit inside a full number overtypes the
// digit after the caret instead of pushing the last digit off the end.
let phoneMaskInstalled = false;
export function installPhoneMask() {
  if (phoneMaskInstalled) return;
  phoneMaskInstalled = true;
  const isPhone = (el) => el instanceof HTMLInputElement && el.name === "phone";
  let before = null; // value + selection just before the browser applies the edit
  document.addEventListener("beforeinput", (e) => {
    if (!isPhone(e.target)) return;
    before = { value: e.target.value, start: e.target.selectionStart ?? 0, end: e.target.selectionEnd ?? 0, type: e.inputType };
  });
  document.addEventListener("input", (e) => {
    if (!isPhone(e.target)) return;
    const el = e.target;
    const prev = before;
    before = null;
    const caret = el.selectionStart ?? el.value.length;
    const digitsBeforeCaret = (el.value.slice(0, caret).replace(/\D/g, "") || "").length;
    let digits = el.value.replace(/\D/g, "");
    let caretDigits = digitsBeforeCaret;
    if (prev && prev.start === prev.end) {
      const oldDigits = prev.value.replace(/\D/g, "");
      // Backspace right after a space / the "+": nothing visible changed -> remove the digit before it.
      if (prev.type === "deleteContentBackward" && digits === oldDigits && prev.start > 5) {
        const k = prev.value.slice(0, prev.start).replace(/\D/g, "").length;
        if (k > 3) {
          digits = oldDigits.slice(0, k - 1) + oldDigits.slice(k);
          caretDigits = k - 1;
        }
      }
      // A digit typed inside a FULL number overtypes the next digit (the mask would otherwise cut the last one off).
      if (prev.type === "insertText" && digits.length > oldDigits.length && phoneLocalDigits(prev.value).length >= 8 && digitsBeforeCaret < digits.length) {
        digits = digits.slice(0, digitsBeforeCaret) + digits.slice(digitsBeforeCaret + 1);
      }
    }
    const local = phoneLocalDigits(digits);
    const masked = digits ? formatPhoneInput(digits) : "";
    if (masked !== el.value) {
      // digits of the country code count too when the old text had them before the caret
      const localCaret = Math.max(0, Math.min(local.length, caretDigits - (digits.startsWith("374") ? 3 : digits.startsWith("00374") ? 5 : 0)));
      const pos = phoneCaretAfter(masked, localCaret);
      applyMask(el, masked, pos);
    }
  });
  document.addEventListener("focusin", (e) => {
    if (isPhone(e.target) && !e.target.value) e.target.value = "+374 "; // country code pre-filled
  });
}

const EARTH_RADIUS_METERS = 6371000;

// Same rule as the server (utils/geo.js): a GPS fix is a circle, so up to 100 m of its accuracy is forgiven when
// judging whether a sales manager is too far from the customer to check in.
export function creditedDistanceMeters(distanceMeters, accuracyMeters) {
  const credit = Number.isFinite(accuracyMeters) && accuracyMeters > 0 ? Math.min(accuracyMeters, 100) : 0;
  return Math.max(0, distanceMeters - credit);
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Customer relationship tier -- distinct from category (what kind of
// business). potential/competitor have no ERP Customer ID; bronze/silver/
// gold are real accounts, each priced from a different Castrol PriceList
// column (see server products.silver_price_amd / gold_price_amd).
// A small embossed-coin glyph -- a ring with the tier's rank number in the
// middle -- shared by bronze/silver/gold and colored per tier via CSS
// currentColor (see .tier-bronze/.tier-silver/.tier-gold), same as the
// other tier icons below.
// Owner, 2026-10-24: the coin says the price tier -- bronze T1, silver T2, gold T3 (T = tier) -- not a bare rank number.
function coinIcon(n) {
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="10"/><text x="12" y="15.6" text-anchor="middle" font-size="9.5" font-weight="800" fill="currentColor" stroke="none" letter-spacing="-0.3">T${n}</text></svg>`;
}

const TIER_ICON = {
  // Bullseye/target -- an unconverted lead, still "in the sights".
  potential: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5.4"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/></svg>`,
  bronze: coinIcon(1),
  silver: coinIcon(2),
  gold: coinIcon(3),
  // Binoculars -- watching a competitor's account, not our own.
  competitor: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 10h4"/><path d="M19 7V4a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v3"/><path d="M20 21a2 2 0 0 0 2-2v-3.85c0-1.39-2-2.96-2-4.83V8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v11a2 2 0 0 0 2 2z"/><path d="M22 16H2"/><path d="M4 21a2 2 0 0 1-2-2v-3.85c0-1.39 2-2.96 2-4.83V8a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2z"/><path d="M9 7V4a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v3"/></svg>`,
};

export const TIER_OPTIONS = [
  { value: "potential", labelKey: "tier_potential", icon: TIER_ICON.potential, cls: "tier-potential" },
  { value: "bronze", labelKey: "tier_bronze", icon: TIER_ICON.bronze, cls: "tier-bronze" },
  { value: "silver", labelKey: "tier_silver", icon: TIER_ICON.silver, cls: "tier-silver" },
  { value: "gold", labelKey: "tier_gold", icon: TIER_ICON.gold, cls: "tier-gold" },
  { value: "competitor", labelKey: "tier_competitor", icon: TIER_ICON.competitor, cls: "tier-competitor" },
];

// Customer category -- what kind of business this is, distinct from tier.
// Selected via icon buttons (see categorySelectorHtml) rather than a
// dropdown, same pattern as the tier selector above. Values are the raw
// Armenian labels stored on the customer record -- used directly as both
// the stored value and the display text, matching how this field always
// worked (no separate translation layer for these fixed business terms).
// The map's own marker set (icons/markers/<kind>-<slug>.svg -- kind is
// customer (green pin), potential or competitor; shape and color are baked
// into the image) still uses the same four slugs below and is unaffected
// by this. The old flat "blue set" raster
// icons used everywhere else were replaced with inline stroke SVGs
// (currentColor-based, like every other icon in this app) so a customer's
// tier color can actually show through the glyph itself -- a fixed-color
// raster image can't pick up .list-row-icon-tier-*'s color, and was also
// carrying its own baked-in frame that doubled up with .list-row-icon's
// own frame around it (reported as "icon inside an icon frame").
const CATEGORY_ICON_SLUG = {
  "Յուղման կետ": "drop",
  "Խանութ": "shop",
  "Ավտոսերվիս": "workshop",
  "Այլ": "other",
};

// Maps a stored category value to its asset filename slug. Anything that
// isn't one of the four current categories (e.g. legacy data) falls back to
// the generic "other" glyph -- same rule categoryIcon() has always used.
export function categoryIconSlug(value) {
  return CATEGORY_ICON_SLUG[value] ?? "other";
}

const CATEGORY_ICON_STROKE = 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"';
function categoryIconSvg(content) {
  return `<svg class="category-img" viewBox="0 0 24 24" ${CATEGORY_ICON_STROKE} aria-hidden="true" focusable="false">${content}</svg>`;
}

const CATEGORY_ICON = {
  // A drop -- "oil changing point".
  oilPoint: categoryIconSvg(`<path d="M12 3.3c2.8 3.8 6 8.1 6 11.4a6 6 0 1 1-12 0c0-3.3 3.2-7.6 6-11.4Z"/>`),
  // A shopping cart, matching the old artwork's own glyph.
  shop: categoryIconSvg(
    `<circle cx="9" cy="20" r="1" fill="currentColor" stroke="none"/><circle cx="18" cy="20" r="1" fill="currentColor" stroke="none"/><path d="M3 4h2l2.2 10.2a2 2 0 0 0 2 1.6h8.6a2 2 0 0 0 2-1.6L21 8H6"/>`
  ),
  // A wrench -- the auto workshop/service point.
  workshop: categoryIconSvg(
    `<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94Z"/>`
  ),
  // A generic six-point asterisk -- catch-all "other".
  other: categoryIconSvg(`<path d="M12 3v18M4.7 7.5l14.6 9M19.3 7.5l-14.6 9"/>`),
};

// Armenia's 11 administrative regions (10 marzes + Yerevan, which is a
// separate city with marz-equivalent status). Subregion is a fixed list of
// Yerevan's 12 districts when region is Yerevan; for every other region,
// there's no exhaustive city list maintained here, so subregion stays free
// text (whatever city the customer is in).
export const REGION_LIST = [
  "Yerevan",
  "Aragatsotn",
  "Ararat",
  "Armavir",
  "Gegharkunik",
  "Kotayk",
  "Lori",
  "Shirak",
  "Syunik",
  "Tavush",
  "Vayots Dzor",
];

export const YEREVAN_DISTRICTS = [
  "Ajapnyak",
  "Arabkir",
  "Avan",
  "Davtashen",
  "Erebuni",
  "Kanaker-Zeytun",
  "Kentron",
  "Malatia-Sebastia",
  "Nor Nork",
  "Nork-Marash",
  "Nubarashen",
  "Shengavit",
];

// Armenian display names for the canonical (English/transliterated) codes
// above. The codes themselves stay the stored values -- every existing
// customer row, the route_distribution table, and every filter already key
// off them -- these maps only change what a rep sees in a dropdown/label
// (see regionLabelHy/subregionLabelHy below), the same pattern as
// channelDisplayLabel for SALES_CHANNELS.
const REGION_LABELS_HY = {
  Yerevan: "Երևան",
  Aragatsotn: "Արագածոտն",
  Ararat: "Արարատ",
  Armavir: "Արմավիր",
  Gegharkunik: "Գեղարքունիք",
  Kotayk: "Կոտայք",
  Lori: "Լոռի",
  Shirak: "Շիրակ",
  Syunik: "Սյունիք",
  Tavush: "Տավուշ",
  "Vayots Dzor": "Վայոց ձոր",
};

const YEREVAN_DISTRICT_LABELS_HY = {
  Ajapnyak: "Աջափնյակ",
  Arabkir: "Արաբկիր",
  Avan: "Ավան",
  Davtashen: "Դավթաշեն",
  Erebuni: "Էրեբունի",
  "Kanaker-Zeytun": "Քանաքեռ-Զեյթուն",
  Kentron: "Կենտրոն",
  "Malatia-Sebastia": "Մալաթիա-Սեբաստիա",
  "Nor Nork": "Նոր Նորք",
  "Nork-Marash": "Նորք-Մարաշ",
  Nubarashen: "Նուբարաշեն",
  Shengavit: "Շենգավիթ",
};

// The stored value is English; the app shows it in its own language (the Armenian lists above, then every Armenian city and village in places.js).
// A name that was typed in Armenian letters shows in English when the app is in English.
const REGION_LABELS_EN = Object.fromEntries(Object.entries(REGION_LABELS_HY).map(([en, hy]) => [hy, en]));
const DISTRICT_LABELS_EN = Object.fromEntries(Object.entries(YEREVAN_DISTRICT_LABELS_HY).map(([en, hy]) => [hy, en]));

export function regionLabelHy(code) {
  if (getLang() === "hy") return REGION_LABELS_HY[code] || code;
  return hasArmenianScript(code) ? REGION_LABELS_EN[code] || code : code;
}

export function subregionLabelHy(code) {
  if (getLang() === "hy") return YEREVAN_DISTRICT_LABELS_HY[code] || placeLabel(code);
  return hasArmenianScript(code) ? DISTRICT_LABELS_EN[code] || placeLabel(code) : code;
}

// "Yerevan · Erebuni · Khaghagh Doni 5": the region and the district once, then the address without the parts that only repeat them
// ("Երևան, Էրեբունի, Խաղաղ Դոնի 5" -> "Խաղաղ Դոնի 5"; owner, 2026-12-07, customer card plan E). Either script, any case.
const COUNTRY_WORDS = ["armenia", "հայաստան", "republic of armenia", "հհ"];
export function placeText(c) {
  const region = c.region ? regionLabelHy(c.region) : "";
  const sub = c.subregion ? subregionLabelHy(c.subregion) : "";
  const norm = (v) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const said = new Set([c.region, region, c.subregion, sub, REGION_LABELS_HY[c.region], YEREVAN_DISTRICT_LABELS_HY[c.subregion], ...COUNTRY_WORDS].filter(Boolean).map(norm));
  const head = [region, norm(sub) === norm(region) ? "" : sub].filter(Boolean);
  const rest = String(c.address ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !said.has(norm(p)));
  return [...head, rest.join(", ")].filter(Boolean).join(" · ");
}

// Best-effort match of a geocoder's free-text region/subregion guess
// against the fixed lists above -- accent/case-insensitive substring match
// in either direction, since OSM data can spell things a little differently
// ("Kanaker-Zeytun" vs "Kanaker Zeytun"), and checked against both the
// English code and its Armenian label since Nominatim can return either
// script depending on the area and the request's language preference.
// Returns "" (unmatched, left for the rep to pick) rather than guessing
// wrong. Armenian letters (U+0530-U+058F) are deliberately kept through
// normalization -- an earlier version of this stripped everything outside
// a-z0-9, which silently broke every match against Armenian-script input.
function fuzzyMatch(guess, list, labels) {
  if (!guess) return "";
  const norm = (s) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9԰-֏ա-և]/g, "");
  const g = norm(guess);
  if (!g) return "";
  return list.find((v) => {
    const aliases = [v, labels?.[v]].filter(Boolean);
    return aliases.some((alias) => {
      const n = norm(alias);
      return n === g || n.includes(g) || g.includes(n);
    });
  }) ?? "";
}

export function matchRegion(guess) {
  return fuzzyMatch(guess, REGION_LIST, REGION_LABELS_HY);
}

export function matchSubregion(guess, region) {
  if (region === "Yerevan") return fuzzyMatch(guess, YEREVAN_DISTRICTS, YEREVAN_DISTRICT_LABELS_HY);
  // Outside Yerevan there's no fixed list -- just pass the geocoder's own
  // guess through as the starting text (e.g. the city name, already in
  // Armenian per geocode.js's accept-language=hy request), still editable.
  return guess || "";
}

// The fixed set of assigned sales channels, matching the Customers sheet in
// the Castrol file: the named-account channels (KF, CAS) plus the region-
// scoped OEM/CVO/PCO trade channels and each sales manager's own territory
// channel (SM B2B/YVN/Davtashen/Shirak/CAS). Must mirror the sales_channels
// table's seed data/display_order (migrations 037, 055, 062) -- SM CAS is
// kept (a legacy channel, not deleted) but sorts last since 062 dropped it
// out of the requested 9-channel order.
// Since 2026-11-12 the directions are edited in the admin panel (GET /api/sales-channels): this list is filled from the server at start
// (and kept on the phone for the next start / offline); the built-in values below are only the first-start fallback. It is the SAME array
// object, so every screen importing it sees the update.
export const SALES_CHANNELS = ["SM YVN", "SM Davtashen", "SM Shirak", "SM B2B", "OEM", "CVO", "PCO", "CAS", "KF", "SM CAS"];
// code -> the direction's rules (visit_mode, route_autofill, ...), from the same answer
const CHANNEL_RULES = new Map();
const CHANNEL_CACHE_KEY = "fv.salesChannels.v1";
function applyChannelList(list) {
  if (!Array.isArray(list) || !list.length) return;
  CHANNEL_RULES.clear();
  for (const c of list) CHANNEL_RULES.set(c.code, c);
  SALES_CHANNELS.splice(0, SALES_CHANNELS.length, ...list.filter((c) => c.active).map((c) => c.code));
  window.dispatchEvent?.(new Event("sales-channels-changed"));
}
try {
  applyChannelList(JSON.parse(localStorage.getItem(CHANNEL_CACHE_KEY) || "null"));
} catch {
  /* no cache yet */
}
// `fetchList` = api.listSalesChannels (passed in: util.js must not import api.js). Never throws.
export async function loadSalesChannels(fetchList) {
  try {
    const list = await fetchList();
    applyChannelList(list);
    try {
      localStorage.setItem(CHANNEL_CACHE_KEY, JSON.stringify(list));
    } catch {
      /* private mode: memory only */
    }
    return list;
  } catch {
    return null;
  }
}
// The rules of a direction, or null when the list is not loaded / the code is unknown (callers keep their old built-in behaviour then).
export const salesChannelRule = (code) => CHANNEL_RULES.get(String(code ?? "")) ?? null;

// <option>s for a direction <select>: the active directions, plus the CURRENT value even when it is not one of them (an inactive or unknown
// direction) -- otherwise opening and saving the form silently wiped it (review 2026-11-12).
export function salesChannelOptionsHtml(selected, placeholder, { label = (c) => c } = {}) {
  // "POTENTIAL" / "COMPETITORS" are written into sales_channel by the client for display only (api/core.js normalizeCustomer): they are no
  // direction, the select shows "choose" for them (saving them was refused by the server -- review 2026-11-12)
  if (selected === "POTENTIAL" || selected === "COMPETITORS") selected = "";
  const codes = [...SALES_CHANNELS];
  if (selected && !codes.includes(selected)) codes.push(selected);
  return (
    `<option value="">${escapeHtml(placeholder ?? "")}</option>` +
    codes.map((c) => `<option value="${escapeHtml(c)}" ${c === selected ? "selected" : ""}>${escapeHtml(label(c))}</option>`).join("")
  );
}

// api.js (normalizeCustomer) writes the literal uppercase "POTENTIAL"/
// "COMPETITORS" into a customer's sales_channel so it sorts and filters
// like any other channel value -- but wherever that value is rendered as
// text to a user it should read as a normal word, not shouting, same as
// every other channel label. Purely a display-layer translation: the
// stored value is untouched.
// Title of a route plan: the person, plus the channel when it is that person's separate plan ("Artak · SM B2B").
export function planTitle(name, scope) {
  return scope ? `${name} · ${channelDisplayLabel(scope)}` : name;
}

export function channelDisplayLabel(channel) {
  if (channel === "POTENTIAL") return t("tier_potential");
  if (channel === "COMPETITORS") return t("brand_group_competitors");
  return channel;
}

// `nameWord` = the Latin word used in the suggested name of a new customer ("Ajapnyak / Yuxman ket1").
export const CATEGORY_LIST = [
  { value: "Յուղման կետ", labelKey: "category_oil_point", icon: CATEGORY_ICON.oilPoint, cls: "category-oil-point", nameWord: "Yuxman ket" },
  { value: "Խանութ", labelKey: "category_shop", icon: CATEGORY_ICON.shop, cls: "category-shop", nameWord: "Avtopahestamaser" },
  { value: "Ավտոսերվիս", labelKey: "category_workshop", icon: CATEGORY_ICON.workshop, cls: "category-workshop", nameWord: "Autoservice" },
  { value: "Այլ", labelKey: "category_other", icon: CATEGORY_ICON.other, cls: "category-other", nameWord: "Other" },
];

// Kept for anything that still needs the raw list of values (e.g. filters
// over existing data written before the category set changed).
export const CATEGORY_OPTIONS = CATEGORY_LIST.map((c) => c.value);

// The stored value is always the raw Armenian text (matches the ERP/Castrol
// data and every customer record written before this translation layer
// existed) -- this only controls what's *displayed*, so a customer marked
// "Յուղման կետ" reads as "Oil change point" when English is selected and
// "Յուղման կետ" when Armenian is, without touching the underlying data.
export function categoryLabel(value) {
  const opt = CATEGORY_LIST.find((c) => c.value === value);
  return opt ? t(opt.labelKey) : value;
}

export function categorySelectorHtml(selected = "", inputName = "category") {
  return `
    <div class="category-selector" role="radiogroup" aria-label="${t("category")}">
      ${CATEGORY_LIST.map(
        (opt) => `
        <button type="button" class="category-btn ${opt.cls} ${opt.value === selected ? "category-btn-active" : ""}" data-category="${escapeHtml(opt.value)}" role="radio" aria-checked="${opt.value === selected}">
          <span class="category-icon">${opt.icon}</span>
          <span class="category-label">${escapeHtml(t(opt.labelKey))}</span>
        </button>`
      ).join("")}
      <input type="hidden" name="${inputName}" value="${escapeHtml(selected)}" />
    </div>
  `;
}

// Wires up click behavior for a categorySelectorHtml() block already in the
// DOM -- pass the element containing it (not the .category-selector itself).
export function activateCategorySelector(container, onChange) {
  const wrap = container.querySelector(".category-selector");
  if (!wrap) return;
  const hiddenInput = wrap.querySelector("input[type=hidden]");
  wrap.querySelectorAll(".category-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      wrap.querySelectorAll(".category-btn").forEach((b) => {
        b.classList.remove("category-btn-active");
        b.setAttribute("aria-checked", "false");
      });
      btn.classList.add("category-btn-active");
      btn.setAttribute("aria-checked", "true");
      hiddenInput.value = btn.dataset.category;
      onChange?.(btn.dataset.category);
    });
  });
}

// Maps a stored category value to its icon glyph -- for showing a small
// category icon wherever a customer's category is displayed read-only
// (detail page, map pins). Falls back to the generic "other" glyph for any
// value that isn't one of the four current buttons (e.g. legacy data).
export function categoryIcon(value) {
  return CATEGORY_LIST.find((c) => c.value === value)?.icon ?? CATEGORY_ICON.other;
}

export function tierSelectorHtml(selected = "potential", inputName = "customer_tier") {
  return `
    <div class="tier-selector" role="radiogroup" aria-label="${t("customer_tier")}">
      ${TIER_OPTIONS.map(
        (opt) => `
        <button type="button" class="tier-btn ${opt.cls} ${opt.value === selected ? "tier-btn-active" : ""}" data-tier="${opt.value}" role="radio" aria-checked="${opt.value === selected}">
          <span class="tier-icon">${opt.icon}</span>
          <span class="tier-label">${t(opt.labelKey)}</span>
        </button>`
      ).join("")}
      <input type="hidden" name="${inputName}" value="${selected}" />
    </div>
  `;
}

// "No cost data for: <products>" (plan step B2): a small neutral note for the person deciding a discount or reviewing special prices.
// These products have no landing cost (so no net cost: plan steps B2, C5), so the server could not check them against cost; `withMargin` adds that
// the margin shown leaves them out. Empty when there is nothing to say.
export function noCostNoteHtml(names, { withMargin = false } = {}) {
  const list = [...new Set((names ?? []).filter(Boolean))];
  if (!list.length) return "";
  return `<p class="no-cost-note" role="note">${escapeHtml(t("no_cost_data_for").replace("{names}", list.join(", ")))}${withMargin ? ` ${escapeHtml(t("no_cost_margin_hint"))}` : ""}</p>`;
}

export function tierBadgeHtml(tier) {
  const opt = TIER_OPTIONS.find((o) => o.value === tier) ?? TIER_OPTIONS[0];
  return `<span class="badge tier-badge ${opt.cls}">${opt.icon}${t(opt.labelKey)}</span>`;
}

// The customer-list-row icon: the category glyph (garage/shop/workshop/
// other) as the shared .list-row-icon avatar's glyph, tinted by tier --
// so glancing at the row alone answers "what kind of place, and how big
// an account" without opening it (the tier itself is still spelled out
// via tierBadgeHtml wherever a row shows its status badges). Complements
// the map pins, which encode the same two facts the other way around
// (tier owns the pin's shape/color, category is the small glyph inside).
// Uses the same literal gold/silver/bronze tokens as the tier badges/
// selector and the map markers (--tier-bronze/silver/gold) rather than
// generic semantic colors -- a silver account reading as "info blue"
// didn't actually read as "silver" at a glance.
const TIER_ICON_TINT = {
  potential: "neutral",
  bronze: "tier-bronze",
  silver: "tier-silver",
  gold: "tier-gold",
  competitor: "danger",
};

// Exported separately from customerListIconHtml so screens that need the
// tint class on their own markup (e.g. Activity's tappable icon button,
// which can't be the <span> customerListIconHtml returns) can still share
// the same tier->color mapping instead of re-deriving it.
export function customerIconTint(tier) {
  return TIER_ICON_TINT[tier] ?? "neutral";
}

export function customerListIconHtml(c) {
  return `<span class="list-row-icon list-row-icon-glyph-only list-row-icon-${customerIconTint(c.customer_tier)}">${categoryIcon(c.category)}</span>`;
}

// Wires up click behavior for a tierSelectorHtml() block already in the
// DOM -- pass the element containing it (not the .tier-selector itself).
export function activateTierSelector(container, onChange) {
  const wrap = container.querySelector(".tier-selector");
  if (!wrap) return;
  const hiddenInput = wrap.querySelector("input[type=hidden]");
  wrap.querySelectorAll(".tier-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      wrap.querySelectorAll(".tier-btn").forEach((b) => {
        b.classList.remove("tier-btn-active");
        b.setAttribute("aria-checked", "false");
      });
      btn.classList.add("tier-btn-active");
      btn.setAttribute("aria-checked", "true");
      hiddenInput.value = btn.dataset.tier;
      onChange?.(btn.dataset.tier);
    });
  });
}

// Programmatically selects a tier on an already-activated tierSelectorHtml()
// block -- e.g. auto-upgrading Potential to Bronze once an ERP customer ID
// is linked, without simulating a click on the (possibly hidden/scrolled)
// button. Mirrors the same active-class/aria/hidden-input update
// activateTierSelector's click handler does, so the two stay indistinguishable
// to anything reading the DOM afterwards.
export function setTierSelectorValue(container, tier) {
  const wrap = container.querySelector(".tier-selector");
  if (!wrap) return;
  const hiddenInput = wrap.querySelector("input[type=hidden]");
  wrap.querySelectorAll(".tier-btn").forEach((b) => {
    const active = b.dataset.tier === tier;
    b.classList.toggle("tier-btn-active", active);
    b.setAttribute("aria-checked", String(active));
  });
  if (hiddenInput) hiddenInput.value = tier;
}

// AMD has no subunit in everyday use -- always rendered as a whole number
// (rounded, not truncated), never with decimals, regardless of what
// precision the underlying value carries (e.g. a computed landing/net
// cost synced from the source spreadsheet's own formulas).
// Thousands separators are always commas ("57,000"), whatever the phone's own region format says.
export function groupDigits(value) {
  if (value == null || value === "") return "";
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? n.toLocaleString("en-US") : "";
}

export function formatAmd(value) {
  if (value == null) return "";
  return `${groupDigits(value)} ${t("amd")}`;
}

// "57,000" / "57 000" / "57000" -> 57000 (null when empty).
export function parseAmd(value) {
  const digits = String(value ?? "").replace(/[^\d]/g, "");
  return digits ? Number(digits) : null;
}

// An amount field that reads "57,000" while typing, right-aligned like every other price. Returns { get, set }
// (the number, or null when empty). onInput fires after each edit.
export function bindAmdInput(input, onInput = null) {
  input.type = "text";
  input.inputMode = "numeric";
  input.autocomplete = "off";
  input.classList.add("amd-input");
  const reformat = () => {
    const digits = input.value.replace(/\D/g, "");
    const formatted = digits ? Number(digits).toLocaleString("en-US") : "";
    if (formatted === input.value) return;
    // Keep the caret where the person is typing (re-assigning the value throws it to the end, so fixing a digit in the
    // middle of 57,000 put the next digits at the end).
    const caret = input.selectionStart ?? input.value.length;
    const digitsBefore = input.value.slice(0, caret).replace(/\D/g, "").length;
    let pos = formatted.length;
    if (digitsBefore === 0) pos = 0;
    else {
      let seen = 0;
      for (let i = 0; i < formatted.length; i++) {
        if (/\d/.test(formatted[i]) && ++seen === digitsBefore) {
          pos = i + 1;
          break;
        }
      }
    }
    // Same gentle rewrite as the phone mask (applyMask): iPhone Safari can drop the next key after a whole-value rewrite.
    applyMask(input, formatted, pos);
  };
  reformat();
  input.addEventListener("input", () => {
    reformat();
    onInput?.();
  });
  return {
    get: () => {
      const digits = input.value.replace(/\D/g, "");
      return digits ? Number(digits) : null;
    },
    set: (n) => {
      input.value = n == null ? "" : groupDigits(n);
    },
  };
}

// A price of exactly 0 is a free item (merch such as Castrol Stend), not "0 AMD".
export function formatPriceOrFree(value) {
  return value != null && Number(value) === 0 ? t("price_free") : formatAmd(value);
}

// Same amount as formatAmd, but with the currency unit in its own smaller,
// dimmer span so a large total in a half-width stat card reads as a number
// first and a unit second -- and the number+unit pair stays on one line
// instead of "AMD" dropping onto a second row of the card. The number is a
// no-break span; the plain space before the unit is the only break point, so
// on a very narrow card just the unit can drop under the number and the
// number itself is never split or clipped.
export function amdWithUnitHtml(value) {
  if (value == null) return "";
  return `<span class="stat-num">${Math.round(Number(value)).toLocaleString("en-US")}</span> <span class="stat-unit">${escapeHtml(t("amd"))}</span>`;
}

// The Castrol sync's own aging_bucket strings, translated for display. A
// null/blank bucket (a customer with no aging data at all) arrives from the
// debt reports as "—" or "" -- shown as a real label rather than a bare dash.
const AGING_BUCKET_KEYS = {
  "0-7 days": "aging_0_7",
  "8-14 days": "aging_8_14",
  "15-30 days": "aging_15_30",
  "30+ days": "aging_30_plus",
  "No payment found": "aging_no_payment",
  "Data error - review": "aging_data_error",
};
export function agingBucketLabel(bucket) {
  const key = AGING_BUCKET_KEYS[bucket];
  if (key) return t(key);
  if (bucket == null || bucket === "" || bucket === "—") return t("aging_unspecified");
  return String(bucket);
}

// A second row under an ERP order line item (sales.js's own order-detail
// sheet, and customerDetail.js's per-customer equivalent) showing that
// line's discount_amd (the source Excel Orders sheet's own per-product
// "Discount" column, synced via erp_order_lines -- see
// docs/erp-sync-contract.md), when it has one. Was captured by the sync
// pipeline all along but never surfaced in the app -- reported as
// "discounts recorded in the source file aren't visible on order cards".
// Signed as the ERP sends it (formatAmd's own toLocaleString() keeps a
// negative sign), so a price add shows the same way a discount does,
// without the app asserting a direction of its own. Returns "" (no row)
// for a line with no discount recorded, including exactly 0.
// Workbook line: Total = Qty * (UnitPrice + Discount). The line shows UnitPrice; when the line was
// sold at a different price, the difference per unit goes in a red row under it ("Discount +20,000"),
// so list price + discount = sold price is readable without printing the sold price.
function erpLineDiscountPerUnit(line) {
  const qty = Number(line.qty);
  const revenue = line.revenue_amd == null ? NaN : Number(line.revenue_amd);
  const list = Number(line.unit_price_amd);
  if (qty > 0 && Number.isFinite(revenue) && Number.isFinite(list)) return revenue / qty - list;
  return Number(line.discount_amd) || 0;
}

// Muted row under an ERP order line: the signed discount / price change per unit in red (same sign
// as the workbook's Discount column), or nothing when the line was sold at the listed price.
export function erpLineDiscountRowHtml(line) {
  const diff = erpLineDiscountPerUnit(line);
  if (Math.abs(diff) < 1) return "";
  return `
    <div class="erp-line-row erp-line-discount-row">
      <span>${t("erp_line_discount_label")}</span>
      <span></span>
      <span class="erp-line-discount-value">${diff > 0 ? "+" : "\u2212"}${formatAmd(Math.abs(diff))}</span>
    </div>`;
}

export function formatDistance(meters) {
  if (meters == null) return "";
  const isHy = getLang() === "hy";
  const unitM = isHy ? "մ" : "m";
  const unitKm = isHy ? "կմ" : "km";
  return meters < 1000 ? `${Math.round(meters)}${unitM}` : `${(meters / 1000).toFixed(1)}${unitKm}`;
}

// Armenian short month / weekday names (Intl's "hy" is missing on many phones, which then show
// English months inside the Armenian UI).
const HY_MONTHS_SHORT = ["Հնվ", "Փտվ", "Մրտ", "Ապր", "Մյս", "Հնս", "Հլս", "Օգս", "Սպտ", "Հկտ", "Նյմ", "Դկտ"];
const HY_WEEKDAYS_SHORT = ["Կիր", "Երկ", "Երք", "Չրք", "Հնգ", "Ուր", "Շբթ"]; // Sunday first
const pad2 = (n) => String(n).padStart(2, "0");

// "Օգս" / "Aug"
export function monthShort(d) {
  return getLang() === "hy" ? HY_MONTHS_SHORT[d.getMonth()] : d.toLocaleDateString("en", { month: "short" });
}

// "Հունվար" / "January": the month written out (no hy-AM in Intl on many phones). Armenian endings join it directly ("Հունվարից").
const HY_MONTHS_LONG = ["Հունվար", "Փետրվար", "Մարտ", "Ապրիլ", "Մայիս", "Հունիս", "Հուլիս", "Օգոստոս", "Սեպտեմբեր", "Հոկտեմբեր", "Նոյեմբեր", "Դեկտեմբեր"];
export function monthLong(d) {
  return getLang() === "hy" ? HY_MONTHS_LONG[d.getMonth()] : d.toLocaleDateString("en", { month: "long" });
}

// "13 Հկտ" / "13 Oct", optionally with the weekday ("Երկ, 13 Հկտ") and/or the year.
export function formatDayMonth(d, { weekday = false, year = false } = {}) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "";
  const wd = weekday ? `${getLang() === "hy" ? HY_WEEKDAYS_SHORT[d.getDay()] : d.toLocaleDateString("en", { weekday: "short" })}, ` : "";
  return `${wd}${d.getDate()} ${monthShort(d)}${year ? ` ${d.getFullYear()}` : ""}`;
}

// "23 Օգս, 15:06" (24-hour clock, month in the app language) for a real timestamp.
export function formatDateTime(iso, { year = false } = {}) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${formatDayMonth(d, { year })}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// Label + value separator: Armenian uses "՝" (Վերջին այց՝ ...), English ":".
export function labelColon() {
  return getLang() === "hy" ? "՝ " : ": ";
}

// Shared by every screen showing ERP-synced data (reports.js, sales.js,
// debtBalances.js) so "data as of" reads the same everywhere instead of
// each screen inventing its own freshness wording. The extract stays the
// trusted source of truth for these numbers while the app and ERP run in
// parallel (see server/src/erp/erpSyncFreshness.js's ERP_STALE_AFTER_HOURS) --
// this badge is a "the sync pipeline looks broken" flag, not a "the
// number is old" one, so it only turns into a warning well past a normal
// sync gap. `sync` is the {synced_at, stale, stale_after_hours} shape
// erpSyncFreshness() returns.
// Excel stopped for good (plan X1): `sync.excel_stopped` = { day, last_order_day }: "Excel up to <its newest order day>", never a warning.
export function syncBadgeHtml(sync) {
  if (!sync) return "";
  if (sync.excel_stopped) return `<p class="sync-badge">${t("report_sync_excel_up_to").replace("{d}", formatDateDMY(sync.excel_stopped.last_order_day))}</p>`;
  if (!sync.synced_at) return `<p class="sync-badge sync-badge-stale">${t("report_sync_never")}</p>`;
  const label = t("report_sync_as_of").replace("{time}", formatDateTime(sync.synced_at));
  if (!sync.stale) return `<p class="sync-badge">${label}</p>`;
  const warning = t("report_sync_stale_note").replace("{h}", sync.stale_after_hours);
  return `<p class="sync-badge sync-badge-stale">${label} — ${warning}</p>`;
}

// The freshness note split for pages that keep it behind a "!" icon next to the heading:
// `info` is the full "Castrol data as of ..." line (shown in the popup); `alert` is that same line
// only when the feed is stale or never synced -- a broken sync must stay visible, not hidden.
export function syncNote(sync) {
  if (!sync) return { alert: "", info: "" };
  const full = syncBadgeHtml(sync);
  return { alert: !sync.synced_at || sync.stale ? full : "", info: full };
}

// Shared by any per-day subtotal heading (Orders, Sales) that sums a
// server-computed liters total. Whole liters show as-is; fractional totals
// (e.g. half-liter items) keep one decimal so 4.5L doesn't silently round
// away.
export function formatLiters(value) {
  const n = Number(value) || 0;
  return Number.isInteger(n) ? `${n}L` : `${n.toFixed(1)}L`;
}

// dd-mm-yyyy -- used wherever an order/record date is shown as a plain date
// (no time), so it reads consistently regardless of the viewer's locale.
// Reads the y/m/d digits straight out of the ISO string (rather than going
// through `Date`) so a date-only value like "2024-01-15" can't shift to the
// previous/next day under a negative/positive UTC offset.
/** Today's date in Yerevan as "YYYY-MM-DD". Never `new Date().toISOString().slice(0, 10)`: that is the UTC date, a day behind
 * from 00:00 to 04:00 in Yerevan (a campaign made then started "yesterday" and showed as Ended, 2026-11-08). */
export function yerevanToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Yerevan" }).format(now);
}

export function formatDateDMY(value) {
  if (!value) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return String(value).slice(0, 10);
  const [, yyyy, mm, dd] = match;
  return `${dd}-${mm}-${yyyy}`;
}

// Same fix as formatDateDMY above, but returns a Date object (at local
// midnight on that y/m/d) instead of a fixed dd-mm-yyyy string, for a call
// site that wants its own .toLocaleDateString() formatting/options or needs
// to do date math (month/year comparisons, day-difference calculations) on
// a plain calendar-date value -- a Postgres `date` column with no time
// component. `new Date(dateStr)` parses that as UTC midnight, which then
// reads as the PREVIOUS day (via toLocaleDateString, getMonth/getFullYear,
// etc.) in any timezone behind UTC. Returns null for a value that isn't a
// date-only string, so callers can tell "no date" from "unparseable".
export function parseDateOnly(value) {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return null;
  const [, yyyy, mm, dd] = match;
  return new Date(Number(yyyy), Number(mm) - 1, Number(dd));
}

// Lightweight, dependency-free read of a raw User-Agent string for the
// admin team list -- just enough to show "iPhone · Safari" / "Windows ·
// Chrome" at a glance, not a full device-detection library (this app has
// no need to branch behavior on it, only to display it).
export function parseUserAgent(ua) {
  if (!ua) return "";
  let os = "";
  if (/iPhone/.test(ua)) os = "iPhone";
  else if (/iPad/.test(ua)) os = "iPad";
  else if (/Android/.test(ua)) os = "Android";
  else if (/Mac OS X/.test(ua)) os = "Mac";
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/Linux/.test(ua)) os = "Linux";

  let browser = "";
  if (/EdgA?\//.test(ua)) browser = "Edge";
  else if (/OPR\//.test(ua)) browser = "Opera";
  else if (/CriOS|Chrome\//.test(ua)) browser = "Chrome";
  else if (/FxiOS|Firefox\//.test(ua)) browser = "Firefox";
  else if (/Version\/.*Safari/.test(ua)) browser = "Safari";

  return [os, browser].filter(Boolean).join(" · ");
}

// Home tiles are only ~107px wide at 390px. A long Armenian word ("Հաշվապահություն") at the normal 13px spills past the
// tile border, so only the tiles whose longest word does not fit get a slightly smaller label (never below 10.5px);
// short labels keep the normal, more readable size. Call after the grid is in the DOM.
export function fitTileLabels(root) {
  if (!root) return;
  root.querySelectorAll(".quick-action").forEach((tile) => {
    const label = [...tile.children].find((c) => !c.classList.contains("quick-action-icon"));
    if (!label) return;
    label.style.fontSize = "";
    const room = tile.clientWidth - 6;
    if (room <= 0) return;
    const words = (label.textContent || "").split(/\s+/).filter(Boolean);
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;pointer-events:none";
    label.appendChild(probe);
    let widest = 0;
    for (const word of words) {
      probe.textContent = word;
      widest = Math.max(widest, probe.offsetWidth);
    }
    label.removeChild(probe);
    if (widest > room) {
      const base = parseFloat(getComputedStyle(label).fontSize) || 13;
      label.style.fontSize = `${Math.max(10.5, (base * room) / widest).toFixed(1)}px`;
    }
  });
}

// 200 minutes -> "3h 20m" (hours and minutes, never a bare minute count)
export function formatDuration(totalMinutes) {
  const m = Math.max(0, Math.round(Number(totalMinutes) || 0));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (!h) return `${r}${t("dur_m")}`;
  return r ? `${h}${t("dur_h")} ${r}${t("dur_m")}` : `${h}${t("dur_h")}`;
}

export function formatRelative(iso) {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

// Deep-link into a turn-by-turn navigation app. Previously this auto-detected
// which app was installed by racing a scheme launch against a timeout, then
// cascading Yandex -> Google -> web on "not installed" -- but the detection
// is inherently racy (e.g. iOS's "Open in App?" confirmation prompt delays
// the visibility change past the timeout), so a slow-but-real Yandex launch
// could still trigger the Google fallback on top of it, opening both apps.
// Asking the rep which app to open removes the race entirely: exactly one
// scheme fires, with only its own web version as a same-app fallback.
// item 7's optional third `onShowOnMap` callback adds a "Show on map" entry
// to this same picker sheet (an in-app alternative to leaving for an
// external navigation app) -- omitted, this behaves exactly as before.
export function openNavigation(lat, lng, { onShowOnMap } = {}) {
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);

  const yandexUrl = `yandexnavi://build_route_on_map?lat_to=${lat}&lon_to=${lng}`;
  const yandexWebUrl = `https://yandex.com/maps/?rtext=~${lat}%2C${lng}&rtt=auto`;
  const googleWebUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
  const googleIosSchemeUrl = `comgooglemaps://?daddr=${lat},${lng}&directionsmode=driving`;

  function openWithFallback(schemeUrl, webFallbackUrl, timeoutMs = 1800) {
    let settled = false;
    function settle() {
      if (settled) return;
      settled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimeout(timer);
    }
    function onVisibilityChange() {
      if (document.hidden) settle();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    const timer = setTimeout(() => {
      if (!settled) {
        settle();
        window.location.href = webFallbackUrl;
      }
    }, timeoutMs);
    window.location.href = schemeUrl;
  }

  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${t("choose_navigation_app")}</h2>
      <div class="nav-choice-list">
        <button type="button" class="nav-choice-btn" data-app="yandex">${t("open_in_yandex")}</button>
        <button type="button" class="nav-choice-btn" data-app="google">${t("open_in_google_maps")}</button>
        ${onShowOnMap ? `<button type="button" class="nav-choice-btn" data-app="in-app-map">${t("show_on_map")}</button>` : ""}
      </div>
      <div class="sheet-actions">
        <button type="button" class="btn btn-block" id="cancel-nav-choice">${t("cancel")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelector("#cancel-nav-choice").addEventListener("click", close);

  overlay.querySelector('[data-app="yandex"]').addEventListener("click", () => {
    close();
    openWithFallback(yandexUrl, yandexWebUrl);
  });
  overlay.querySelector('[data-app="google"]').addEventListener("click", () => {
    close();
    if (isIOS) {
      openWithFallback(googleIosSchemeUrl, googleWebUrl);
    } else {
      // Google Maps' web URL resolves to the installed app via Android
      // intent handling, or the web app otherwise -- no separate scheme
      // attempt needed on Android.
      window.location.href = googleWebUrl;
    }
  });
  overlay.querySelector('[data-app="in-app-map"]')?.addEventListener("click", () => {
    close();
    onShowOnMap();
  });
}

// ---- Location -------------------------------------------------------------
// Why this is not a single getCurrentPosition({ enableHighAccuracy, maximumAge: 0 }):
// that forces a COLD satellite fix every time. Indoors, in a courtyard or
// between buildings that takes 20-60 s (or never arrives), so reps saw "can't
// detect my location" or a long wait, even though the phone already knew
// where it was from Wi-Fi / cell towers / its last fix. Now:
//   1. a recent fix anyone in the app already got (map watch, 60 s location
//      broadcast, earlier screen) is reused instantly;
//   2. a coarse network fix (fast) and a high-accuracy watch run in PARALLEL;
//   3. we resolve as soon as a fix is accurate enough (default <= 50 m), or
//      after a short refinement window with the best fix seen so far, and only
//      fail at the overall timeout when nothing at all arrived.
// Permission-denied still fails immediately (no point waiting).
let lastFix = null;
export function rememberPosition(pos) {
  if (pos?.coords && Number.isFinite(pos.coords.latitude)) lastFix = pos;
}
export function getLastKnownPosition(maxAgeMs = 60000) {
  return lastFix && Date.now() - lastFix.timestamp <= maxAgeMs ? lastFix : null;
}

export function getCurrentPosition(options = {}) {
  const { timeout = 20000, goodAccuracy = 50, refineMs = 6000, maxCacheAge = 15000 } = options;
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("Geolocation is not supported on this device"));
      return;
    }
    const cached = getLastKnownPosition(maxCacheAge);
    if (cached && cached.coords.accuracy <= Math.max(goodAccuracy, 100)) {
      resolve(cached);
      return;
    }
    let best = cached && cached.coords.accuracy < 5000 ? cached : null;
    let lastError = null;
    let watchId = null;
    let refineTimer = null;
    let done = false;
    const finish = (pos, err) => {
      if (done) return;
      done = true;
      clearTimeout(refineTimer);
      clearTimeout(overallTimer);
      if (watchId != null) navigator.geolocation.clearWatch(watchId);
      if (pos) {
        rememberPosition(pos);
        resolve(pos);
      } else {
        reject(err || lastError || new Error("Could not get your location"));
      }
    };
    const onFix = (pos) => {
      if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos;
      if (best.coords.accuracy <= goodAccuracy) {
        finish(best);
        return;
      }
      // Something usable is in hand: give the GPS a short window to sharpen
      // it instead of waiting out the whole timeout.
      if (!refineTimer) refineTimer = setTimeout(() => finish(best), refineMs);
    };
    const onError = (err) => {
      lastError = err;
      if (err && err.code === 1) finish(null, err); // permission denied
    };
    const overallTimer = setTimeout(() => finish(best), timeout);
    // Fast, coarse (Wi-Fi/cell/cached) fix ...
    navigator.geolocation.getCurrentPosition(onFix, onError, {
      enableHighAccuracy: false,
      maximumAge: 60000,
      timeout: Math.min(timeout, 10000),
    });
    // ... while the satellite fix sharpens in parallel.
    watchId = navigator.geolocation.watchPosition(onFix, onError, {
      enableHighAccuracy: true,
      maximumAge: 5000,
      timeout: timeout,
    });
  });
}

// A short, human reason for a failed fix (permission vs. no signal), so the
// rep knows what to do instead of just seeing "could not get location".
export function locationErrorHint(err) {
  if (err && err.code === 1) return t("location_denied_hint");
  return t("location_unavailable_hint");
}

// Applies consistent dialog semantics and keyboard behavior to dynamically
// created bottom sheets, including focus restoration when a sheet closes.
// "Back returns to the sheet you left": a detail sheet whose link opens
// another screen (e.g. order sheet -> customer card) is not destroyed but
// parked here. When the user comes back to the exact screen it was opened on
// and app.js restores that screen from its back-cache, the very same sheet
// (state, scroll, listeners intact) is put back on top. Anything else the
// user does in between (another forward navigation) drops it. One slot, same
// as the back-cache it depends on.
let parkedSheet = null;
export function leaveSheetTo(overlay, navigate, hash) {
  parkedSheet = { overlay, fromHash: location.hash || "#/dashboard" };
  overlay.remove();
  navigate(hash);
}
export function takeParkedSheet(hash) {
  if (!parkedSheet || parkedSheet.fromHash !== hash) return null;
  const { overlay } = parkedSheet;
  parkedSheet = null;
  return overlay;
}
export function pruneParkedSheet(keepHashes) {
  if (parkedSheet && !keepHashes.includes(parkedSheet.fromHash)) parkedSheet = null;
}

// Small info popup (the "!" icons): a sheet with some HTML and a close button.
export function openInfoPopup(html) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet info-popup">
      <button type="button" class="icon-btn sheet-close-x" data-action="close" aria-label="${t("close")}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
      <div class="info-popup-body">${html}</div>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  overlay.querySelector('[data-action="close"]').addEventListener("click", () => overlay.remove());
  return overlay;
}

// onEscape: a sheet that saves on close (Done / X / tap beside it) does the same on Esc instead of being thrown away (2026-11-19)
export function activateDialog(overlay, { onEscape = null } = {}) {
  const dialog = overlay.querySelector(".sheet") || overlay;
  const previousFocus = document.activeElement;
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("tabindex", "-1");
  const selector =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation(); // a sheet over a sheet: only the top one closes
      if (onEscape) onEscape();
      else overlay.remove();
      return;
    }
    if (event.key !== "Tab") return;
    const items = [...dialog.querySelectorAll(selector)].filter((el) => !el.hidden);
    if (!items.length) {
      event.preventDefault();
      dialog.focus();
    } else if (event.shiftKey && document.activeElement === items[0]) {
      event.preventDefault();
      items.at(-1).focus();
    } else if (!event.shiftKey && document.activeElement === items.at(-1)) {
      event.preventDefault();
      items[0].focus();
    }
  });

  // the X that sheetNav.js adds to every sheet is not where typing starts: the first real field or button is
  requestAnimationFrame(() => ([...dialog.querySelectorAll(selector)].find((el) => !el.matches("[data-sheet-x]")) || dialog).focus());
  const observer = new MutationObserver(() => {
    if (overlay.isConnected) return;
    observer.disconnect();
    // back to where the focus was, unless the user has meanwhile put it somewhere (a closed sheet leaves it on <body>)
    const now = document.activeElement;
    if (now && now !== document.body && now !== document.documentElement) return;
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
  });
  observer.observe(document.body, { childList: true });
}

// iOS-style edge-swipe-to-dismiss: a touch starting within a thin strip
// along the screen's left edge (mirroring the OS's own interactive-pop
// gesture, so it never fights normal horizontal scrolling/carousels
// elsewhere in the sheet) that drags mostly rightward closes the sheet;
// dragging mostly vertically is left alone so the sheet's own content can
// still scroll normally. `frameEl` is the element that visually slides
// (translateX); `onDismiss` is called once the close animation finishes.
const SWIPE_EDGE_ZONE = 24;
const SWIPE_DISMISS_DISTANCE = 90;
const SWIPE_DISMISS_VELOCITY = 0.5; // px/ms

export function attachSwipeToDismiss(overlay, frameEl, onDismiss) {
  let tracking = false;
  let direction = null; // null | "horizontal" | "vertical"
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let lastX = 0;
  let lastTime = 0;

  function resetTransform() {
    frameEl.style.transition = "";
    frameEl.style.transform = "";
  }

  overlay.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (touch.clientX > SWIPE_EDGE_ZONE) return;
      tracking = true;
      direction = null;
      startX = lastX = touch.clientX;
      startY = touch.clientY;
      startTime = lastTime = e.timeStamp;
      frameEl.style.transition = "none";
    },
    { passive: true }
  );

  overlay.addEventListener(
    "touchmove",
    (e) => {
      if (!tracking) return;
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (direction === null) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        direction = Math.abs(dx) > Math.abs(dy) && dx > 0 ? "horizontal" : "vertical";
        if (direction === "vertical") {
          tracking = false;
          resetTransform();
          return;
        }
      }
      if (direction !== "horizontal") return;
      // Now committed to the swipe -- stop the page/content from also
      // scrolling underneath the dragging finger.
      e.preventDefault();
      lastX = touch.clientX;
      lastTime = e.timeStamp;
      frameEl.style.transform = `translateX(${Math.max(0, dx)}px)`;
    },
    { passive: false }
  );

  function finish() {
    if (!tracking) return;
    tracking = false;
    if (direction !== "horizontal") return;
    const dx = lastX - startX;
    const elapsed = Math.max(1, lastTime - startTime);
    const velocity = dx / elapsed;
    frameEl.style.transition = "transform 0.25s ease";
    if (dx > SWIPE_DISMISS_DISTANCE || velocity > SWIPE_DISMISS_VELOCITY) {
      frameEl.style.transform = "translateX(100%)";
      frameEl.addEventListener("transitionend", () => onDismiss(), { once: true });
    } else {
      frameEl.style.transform = "";
    }
  }

  overlay.addEventListener("touchend", finish);
  overlay.addEventListener("touchcancel", () => {
    tracking = false;
    if (direction === "horizontal") resetTransform();
    direction = null;
  });
}

// Gives the project-local ERP suggestion lists full combobox semantics and
// keyboard behavior without changing their filtering/data logic.
export function activateCombobox(input, list, onSelect) {
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-expanded", "false");
  list.setAttribute("role", "listbox");
  let activeIndex = -1;

  function options() {
    const items = [...list.querySelectorAll(".erp-suggest-item")];
    items.forEach((item, index) => {
      item.setAttribute("role", "option");
      item.id ||= `${list.id}-option-${index}`;
      item.setAttribute("aria-selected", String(index === activeIndex));
    });
    input.setAttribute("aria-expanded", String(!list.hidden && items.length > 0));
    return items;
  }

  function choose(item) {
    if (!item) return;
    onSelect(item);
    list.hidden = true;
    activeIndex = -1;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }

  input.addEventListener("keydown", (event) => {
    const items = options();
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && items.length) {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      activeIndex = (activeIndex + delta + items.length) % items.length;
      items.forEach((item, index) => item.setAttribute("aria-selected", String(index === activeIndex)));
      input.setAttribute("aria-activedescendant", items[activeIndex].id);
      items[activeIndex].scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      choose(items[activeIndex]);
    } else if (event.key === "Escape") {
      list.hidden = true;
      activeIndex = -1;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
  });

  list.addEventListener("mousedown", (event) => {
    const item = event.target.closest(".erp-suggest-item");
    if (!item) return;
    event.preventDefault();
    choose(item);
  });

  new MutationObserver(options).observe(list, { childList: true, attributes: true, attributeFilter: ["hidden"] });
}

// Downscale + re-encode a photo client-side before upload, to keep uploads
// small on patchy field connections.
export function compressImage(file, { maxDimension = 1600, quality = 0.75 } = {}) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width > maxDimension || height > maxDimension) {
        const scale = maxDimension / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("Could not compress photo"))),
        "image/jpeg",
        quality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read photo"));
    };
    img.src = url;
  });
}

// Turns a photo by 90 / 180 / 270 degrees (a page photographed sideways) before it is sent. Resolves to a new JPEG blob.
export function rotateImageBlob(blob, degrees, quality = 0.9) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const quarter = degrees % 180 !== 0;
      const canvas = document.createElement("canvas");
      canvas.width = quarter ? img.height : img.width;
      canvas.height = quarter ? img.width : img.height;
      const ctx = canvas.getContext("2d");
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((degrees * Math.PI) / 180);
      ctx.drawImage(img, -img.width / 2, -img.height / 2);
      canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("Could not rotate photo"))), "image/jpeg", quality);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read photo"));
    };
    img.src = url;
  });
}

// One-time dismissible hint. Remembered per key in localStorage (best
// effort -- if storage is unavailable the hint just shows each visit).
export function firstUseHintHtml(key, text) {
  try {
    if (localStorage.getItem(`hint_seen_${key}`)) return "";
  } catch {
    /* storage blocked */
  }
  return `<div class="first-use-hint" data-hint-key="${escapeHtml(key)}" role="note"><span>${escapeHtml(text)}</span><button type="button" class="first-use-hint-close" aria-label="${escapeHtml(t("dismiss"))}">&times;</button></div>`;
}

export function activateFirstUseHints(root) {
  root.querySelectorAll(".first-use-hint").forEach((el) => {
    el.querySelector(".first-use-hint-close")?.addEventListener("click", () => {
      try {
        localStorage.setItem(`hint_seen_${el.dataset.hintKey}`, "1");
      } catch {
        /* storage blocked */
      }
      el.remove();
    });
  });
}

// Customer search shared by list screens: every whitespace-separated word of
// the query must appear somewhere in the customer's searchable text (name,
// ERP id, TIN, phone, address, region/district in both languages, social
// profiles, email, website). Phone digits match regardless of formatting or
// the +374 / leading-0 prefix, so "091 101370", "+374 91 101370" and
// "91101370" all find the same customer.
function searchFold(value) {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

function phoneTail(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.replace(/^(374)/, "").replace(/^0+/, "");
}

const customerSearchCache = new WeakMap();
function customerSearchText(c) {
  const cached = customerSearchCache.get(c);
  if (cached) return cached;
  const text = searchFold(
    [
      c.name,
      c.erp_customer_id,
      c.tin,
      c.phone,
      c.address,
      c.region,
      c.region ? REGION_LABELS_HY[c.region] : "",
      c.subregion,
      c.subregion ? YEREVAN_DISTRICT_LABELS_HY[c.subregion] : "",
      c.instagram_username,
      c.facebook_url,
      c.email,
      c.website,
    ]
      .filter(Boolean)
      .join(" ")
  );
  customerSearchCache.set(c, text);
  return text;
}

// Search in both scripts with one typo allowed in words of 5+ letters (searchKey.js; owner, 2026-10-29): "jrvej" finds "Ջրվեժ",
// "kastrol" finds "Castrol". customerSearchKind says how well a customer matches (3 as typed, 2 the other script, 1 one letter off,
// 0 not at all) so a list can put the exact matches first; customerMatchesSearch is the yes/no.
const preparedSearch = new WeakMap(); // customer -> { extra, prepared }
function preparedFor(c, extraText) {
  const hit = preparedSearch.get(c);
  if (hit && hit.extra === extraText) return hit.prepared;
  const prepared = prepareSearchText(extraText ? `${customerSearchText(c)} ${extraText}` : customerSearchText(c));
  preparedSearch.set(c, { extra: extraText, prepared });
  return prepared;
}

export function customerSearchKind(c, query, extraText = "") {
  const words = searchFold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return 3;
  // extraText: already-folded searchable text from outside the customer row
  // (e.g. the brands check-ins recorded -- see brandChips.js).
  // a 5-digit search is the Excel / ERP ID and finds only that customer, never a phone, TIN or name hit (shared/searchQuery.js, owner
  // 2026-12-13); any other ID or TIN typed exactly comes first (owner, 2026-11-07)
  const erpId = exactErpId(query);
  if (erpId) return sameErpId(c.erp_customer_id, erpId) ? 4 : 0;
  const exact = query.trim().toLowerCase();
  if (exact && (String(c.erp_customer_id ?? "").trim().toLowerCase() === exact || String(c.tin ?? "").trim() === exact)) return 4;
  const prepared = preparedFor(c, extraText);
  const phone = phoneTail(c.phone);
  // a phone number typed with spaces ("091 007 019", "+374 91 007019") is one number, not three words
  if (/^[\d\s+()-]+$/.test(query.trim()) && phoneTail(query).length >= 3 && phone.includes(phoneTail(query))) return 3;
  let kind = 3;
  for (const w of words) {
    const k = matchKind(prepared, w.replace(/^@/, ""));
    if (k) {
      kind = Math.min(kind, k);
      continue;
    }
    const digits = phoneTail(w);
    if (!(digits.length >= 3 && phone.includes(digits))) return 0;
  }
  return kind;
}

export function customerMatchesSearch(c, query, extraText = "") {
  return customerSearchKind(c, query, extraText) > 0;
}

// The pickers of an ERP customer not yet in the app (Add customer, the customer's account settings, New order): one rule for the three
// (shared/searchQuery.js): a 5-digit search is the ERP ID exactly, anything else the name or ID in both scripts.
export const erpCustomerMatches = (r, query) => searchMatches(query, { erpId: r.erp_customer_id, text: `${r.customer_name || ""} ${r.erp_customer_id}` });

// The empty state of a customer search: a 5-digit search says which ID was not found ("No customer with ID 10001"), any other the
// usual "No customers found" (shared/searchQuery.js).
export function noCustomersFoundText(query) {
  const erpId = exactErpId(query);
  return erpId ? t("search_no_customer_id").replace("{id}", erpId) : t("no_customers_found");
}

// A small message that fades by itself (confirming an action that needs no dialog), optionally with one action
// such as "Undo". One at a time: a new toast replaces the one on screen.
let toastTimer = null;
export function showToast(text, { actionLabel = "", onAction = null, ms = 2600 } = {}) {
  document.querySelector(".app-toast")?.remove();
  clearTimeout(toastTimer);
  const el = document.createElement("div");
  el.className = "app-toast";
  el.setAttribute("role", "status");
  el.innerHTML = `<span></span>${actionLabel ? `<button type="button" class="app-toast-action"></button>` : ""}`;
  el.querySelector("span").textContent = text;
  if (actionLabel) {
    const btn = el.querySelector("button");
    btn.textContent = actionLabel;
    btn.addEventListener("click", () => {
      el.remove();
      onAction?.();
    });
  }
  document.body.appendChild(el);
  toastTimer = setTimeout(() => el.remove(), actionLabel ? Math.max(ms, 4000) : ms);
}

// A customer that should be visited in the field but has no visit yet (owner, 2026-10-24: a "!" next to never-visited places in the plan and on the map).
// `requires_visit` is false for the channels that are never visited (KF, CAS, CVO, PCO, OEM, the Castrol Office); competitors are not visited either.
export function isNeverVisited(c) {
  return c.requires_visit !== false && c.last_visit_at === null && c.customer_tier !== "competitor"; // undefined = the list did not say: not marked
}

// Owner, 2026-10-24: overdue = "!", never visited = "!!" (the stronger signal gets the double mark).
export function neverVisitedMarkHtml() {
  return `<span class="never-visited-mark" role="img" aria-label="${escapeHtml(t("never_visited"))}">!!</span>`;
}

// Visited before, but later than its visit rhythm allows (a never-visited customer shows "!!" instead, never both).
export function isOverdueVisit(c) {
  return c.overdue === true && c.requires_visit !== false && c.customer_tier !== "competitor" && !isNeverVisited(c);
}

export function overdueMarkHtml() {
  return `<span class="overdue-visit-mark" role="img" aria-label="${escapeHtml(t("filter_overdue"))}">!</span>`;
}
