// What is on the shop's shelf, as icons (owner, 2026-11-19 competitors; 2026-12-13 KAD products): one shape per answer so a rep sees at a
// glance which to tap, the same shape for the same meaning on both sheets (bottles on the shelf = "available", the crossed circle = "not
// available"). Outline by default; the sheet's CSS fills `.cs-fill` in the answer's colour when it is picked (the shape and a tick, never the
// colour alone, say "picked"). Used by competitorShelf.js (bottle / drum / none) and the check-in's KAD products sheet (views/checkin.js).
const svg = (body) => `<svg viewBox="0 0 24 24" class="cs-svg" aria-hidden="true" focusable="false">${body}</svg>`;

export const BOTTLE = svg(`<path class="cs-fill" d="M10 2.5h4v2.2h-4z"/><path class="cs-fill" d="M9.6 4.7h4.8l.4 1.9c1.6.4 2.4 1.5 2.4 3V20a2 2 0 0 1-2 2H8.8a2 2 0 0 1-2-2V9.6c0-1.5.8-2.6 2.4-3z"/><path class="cs-label" d="M8.6 12.2h6.8v4.6H8.6z"/>`);
export const DRUM = svg(`<path class="cs-fill" d="M5 5.5C5 4.1 8.1 3 12 3s7 1.1 7 2.5v13c0 1.4-3.1 2.5-7 2.5s-7-1.1-7-2.5z"/><path class="cs-line" d="M5 5.5C5 6.9 8.1 8 12 8s7-1.1 7-2.5M5 10.5c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5M5 15.5c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>`);
export const NONE = svg(`<circle class="cs-fill" cx="12" cy="12" r="8.5"/><path class="cs-line" d="M6 18 18 6"/>`);
// the whole range: three bottles side by side
const RANGE = svg(`<path class="cs-fill" d="M3.4 9.5h3.2l.9 1.6v9.4a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1v-9.4zM10.4 6h3.2l.9 1.8v12.7a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V7.8zM17.4 9.5h3.2l.9 1.6v9.4a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-9.4z"/><path class="cs-line" d="M4 7.5h2M11 4h2M18 7.5h2"/>`);
// a fake: the warning triangle
const FAKE = svg(`<path class="cs-fill" d="M10.3 4.2 2.5 18a2 2 0 0 0 1.7 3h15.6a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0Z"/><path class="cs-line" d="M12 9v4.5M12 17.2h.01"/>`);
// brought in from abroad: the country's flag (owner, 2026-12-13: a flag says which country at a glance, the globe did not). An emoji in a
// span sized like the SVG icons, as volumePotential.js does for the vehicle markets (.vp-flag).
const flag = (emoji) => `<span class="bs-flag" aria-hidden="true">${emoji}</span>`;
// no QR code / excise stamp: the QR square, crossed out
const NO_QR = svg(`<path class="cs-fill" d="M3.5 3.5h17v17h-17z"/><path class="cs-line" d="M6.5 6.5h4v4h-4zM13.5 6.5h4v4h-4zM6.5 13.5h4v4h-4zM14 14h1.5M17 17h.5M3 21 21 3"/>`);

// the KAD products' answers (views/checkin.js BRAND_GROUPS) -> icon (an SVG or a flag); "tone" picks the picked colour in the stylesheet
export const BRAND_STATUS_ICONS = {
  available: { icon: BOTTLE, tone: "yes" },
  unavailable: { icon: NONE, tone: "no" },
  full_range: { icon: RANGE, tone: "yes" },
  fake: { icon: FAKE, tone: "no" },
  imported_us: { icon: flag("🇺🇸"), tone: "info" },
  imported_dubai: { icon: flag("🇦🇪"), tone: "info" },
  imported_ru: { icon: flag("🇷🇺"), tone: "info" },
  imported_other: { icon: NO_QR, tone: "warn" },
};
