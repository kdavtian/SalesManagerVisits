// Inline SVG icons matching the approved design mockups — kept as plain
// strings (no icon font/emoji) so they render identically across devices.

const stroke = 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"';

// Primary navigation icons use a shared 24 px grid and optical stroke weight.
// Keeping them as vectors makes them perfectly sharp at every screen density.
const navSvg = (content, attributes = stroke) =>
  `<svg class="nav-svg" viewBox="0 0 24 24" width="24" height="24" ${attributes} aria-hidden="true" focusable="false">${content}</svg>`;
const uiSvg = (content, attributes = stroke) =>
  `<svg class="ui-svg" viewBox="0 0 24 24" width="22" height="22" ${attributes} aria-hidden="true" focusable="false">${content}</svg>`;

export const icons = {
  dashboard: navSvg(`<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>`),
  home: navSvg(`<path d="M3.25 10.75 12 3l8.75 7.75"/><path d="M5.25 9.75v8.5c0 1.1.9 2 2 2h2.4v-5.1a2.35 2.35 0 0 1 4.7 0v5.1h2.4c1.1 0 2-.9 2-2v-8.5"/>`),
  activity: navSvg(`<rect x="2.25" y="11.25" width="3.25" height="9.5" rx="1.625"/><rect x="7.67" y="4.25" width="3.25" height="16.5" rx="1.625"/><rect x="13.08" y="9.25" width="3.25" height="11.5" rx="1.625"/><rect x="18.5" y="13.75" width="3.25" height="7" rx="1.625"/>`, `fill="currentColor"`),
  map: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true" focusable="false"><path d="M20.75 3.25 3.55 10.1a.9.9 0 0 0 .12 1.71l6.72 1.8 1.8 6.72a.9.9 0 0 0 1.71.12l6.85-17.2Z"/></svg>`,
  customers: navSvg(`<circle cx="12" cy="6.75" r="2.75"/><circle cx="5.45" cy="8.05" r="2.15"/><circle cx="18.55" cy="8.05" r="2.15"/><path d="M6.25 20v-1.3a5.75 5.75 0 0 1 11.5 0V20"/><path d="M1.9 18.3v-.9a4.25 4.25 0 0 1 4.25-4.25c.72 0 1.4.18 2 .5M22.1 18.3v-.9a4.25 4.25 0 0 0-4.25-4.25c-.72 0-1.4.18-2 .5"/>`),
  // "Our customers" (the middle person, green) and "All customers" (the same three people as the bottom menu: middle green, the two beside blue), owner 2026-11-05
  customersOurs: uiSvg(`<g stroke="var(--success, #1f9d55)"><circle cx="12" cy="7.5" r="3.6"/><path d="M5.8 20.5v-1.4a6.2 6.2 0 0 1 12.4 0v1.4"/></g>`),
  customersAll: uiSvg(`<g stroke="var(--accent, #0a63d8)"><circle cx="5.45" cy="8.05" r="2.15"/><circle cx="18.55" cy="8.05" r="2.15"/><path d="M1.9 18.3v-.9a4.25 4.25 0 0 1 4.25-4.25c.72 0 1.4.18 2 .5M22.1 18.3v-.9a4.25 4.25 0 0 0-4.25-4.25c-.72 0-1.4.18-2 .5"/></g><g stroke="var(--success, #1f9d55)"><circle cx="12" cy="6.75" r="2.75"/><path d="M6.25 20v-1.3a5.75 5.75 0 0 1 11.5 0V20"/></g>`),
  settings: navSvg(`<path d="M9.35 3.15h5.3l.55 2.05c.48.2.94.46 1.36.78l2.06-.56 2.65 4.58-1.5 1.5a7.7 7.7 0 0 1 0 1.57l1.5 1.5-2.65 4.58-2.06-.56c-.42.32-.88.58-1.36.78l-.55 2.05h-5.3l-.55-2.05a7.5 7.5 0 0 1-1.36-.78l-2.06.56-2.65-4.58 1.5-1.5a7.7 7.7 0 0 1 0-1.57L2.73 10l2.65-4.58 2.06.56c.42-.32.88-.58 1.36-.78l.55-2.05Z"/><circle cx="12" cy="12.28" r="3.05"/>`),
  menu: uiSvg(`<path d="M4 6h16M4 12h16M4 18h16"/>`),
  share: uiSvg(`<path d="M12 15V3M8 7l4-4 4 4"/><path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/>`),
  download: uiSvg(`<path d="M12 3v12M7 10.5 12 15.5 17 10.5"/><path d="M4.5 18.5v.75a2.25 2.25 0 0 0 2.25 2.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-.75"/>`),
  locate: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><circle cx="12" cy="12" r="2.15" fill="currentColor" stroke="none"/></svg>`,
  plus: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M12 4v16M4 12h16"/></svg>`,
  minus: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M4 12h16"/></svg>`,
  team: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><circle cx="9" cy="8" r="3"/><path d="M3 20v-1.25A5.75 5.75 0 0 1 8.75 13h.5A5.75 5.75 0 0 1 15 18.75V20"/><circle cx="17.5" cy="8.5" r="2.5"/><path d="M15.5 13.6c.6-.25 1.25-.38 1.9-.38A4.6 4.6 0 0 1 22 17.82V20"/></svg>`,
  close: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M5 5l14 14M19 5 5 19"/></svg>`,
  info: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.75" r="0.15" fill="currentColor" stroke="currentColor" stroke-width="2.4"/></svg>`,
  chevronUp: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="m5 15 7-7 7 7"/></svg>`,
  chevronRight: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="m9 6 6 6-6 6"/></svg>`,
  chevronLeft: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="m15 6-6 6 6 6"/></svg>`,
  chevronDown: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="m5 9 7 7 7-7"/></svg>`,
  navigation: `<svg class="map-action-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M20.75 3.25 3.55 10.1a.9.9 0 0 0 .12 1.71l6.72 1.8 1.8 6.72a.9.9 0 0 0 1.71.12l6.85-17.2Z"/></svg>`,
  sort: `<svg viewBox="0 0 24 24" width="20" height="20" ${stroke}><path d="M6 4v16M6 4l-3 3M6 4l3 3M18 20V4M18 20l-3-3M18 20l3-3"/></svg>`,
  planDay: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><rect x="3.5" y="5" width="17" height="16" rx="2.75"/><path d="M3.5 10h17M8 3v4M16 3v4"/><path d="m8 15 2.25 2.25L16 11.5"/></svg>`,
  store: uiSvg(`<path d="M4 10v10h16V10M3 10l2-6h14l2 6"/><path d="M3 10a2.5 2.5 0 0 0 4.5 1.5A2.5 2.5 0 0 0 12 10a2.5 2.5 0 0 0 4.5 1.5A2.5 2.5 0 0 0 21 10"/><path d="M9 20v-5h6v5"/>`),
  pin: uiSvg(`<path d="M20 10c0 5.5-8 11-8 11S4 15.5 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>`),
  // a thumbtack (pinned screens); the filled one marks a screen that is pinned
  pushpin: uiSvg(`<path d="M12 17v5"/><path d="M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.8l-1.8-.9a2 2 0 0 1-1.1-1.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>`),
  pushpinFilled: uiSvg(`<path d="M12 17v5"/><path fill="currentColor" d="M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.8l-1.8-.9a2 2 0 0 1-1.1-1.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>`),
  calculator: uiSvg(`<rect x="5" y="3" width="14" height="18" rx="2.5"/><path d="M8.5 7.5h7M8.5 12h.01M12 12h.01M15.5 12h.01M8.5 16h.01M12 16h.01M15.5 16h.01"/>`),
  calendar: uiSvg(`<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M8 3v4M16 3v4M3.5 10h17"/>`),
  // a closed padlock: a field the Excel sync is in charge of (excelLock.js)
  lock: uiSvg(`<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>`),
  clock: uiSvg(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>`),
  chart: uiSvg(`<path d="M4 20V11M10 20V4M16 20v-7M22 20V8"/>`),
  folder: uiSvg(`<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>`),
  tasks: uiSvg(`<rect x="4.5" y="3.5" width="15" height="17.5" rx="2.5"/><path d="M9 3.5V5.6c0 .5.4.9.9.9h4.2c.5 0 .9-.4.9-.9V3.5"/><path d="m8 11.2 1.4 1.4 2.4-2.6M8 16.2l1.4 1.4 2.4-2.6M13.5 11.7h3M13.5 16.7h3"/>`),
  trendUp: uiSvg(`<path d="M3 17 9.5 10.5 14 15 21 7"/><path d="M15 7h6v6"/>`),
  compass: uiSvg(`<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2.1 4.9-4.9 2.1 2.1-4.9z"/>`),
  phone: uiSvg(`<path d="M7.2 3.5 10 7.8 8.2 10a15.5 15.5 0 0 0 5.8 5.8l2.2-1.8 4.3 2.8-.8 3.2c-.2.8-1 1.3-1.8 1.2A18 18 0 0 1 2.8 6.1C2.7 5.3 3.2 4.5 4 4.3z"/>`),
  history: uiSvg(`<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>`),
  cart: uiSvg(`<circle cx="9" cy="20" r="1"/><circle cx="18" cy="20" r="1"/><path d="M3 4h2l2.2 10.2a2 2 0 0 0 2 1.6h8.6a2 2 0 0 0 2-1.6L21 8H6"/>`),
  noOrder: uiSvg(`<circle cx="12" cy="12" r="9"/><path d="m6 6 12 12"/>`),
  payment: uiSvg(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M7 15h3"/>`),
  wallet: uiSvg(`<path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2"/><path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2H5a2 2 0 0 1-2-2Z"/><circle cx="16" cy="13" r="1.3" fill="currentColor" stroke="none"/>`),
  door: uiSvg(`<path d="M5 21h14M7 21V4l10-1v18"/><circle cx="14" cy="12" r=".7" fill="currentColor" stroke="none"/>`),
  undo: uiSvg(`<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>`),
  truck: uiSvg(`<rect x="1" y="3" width="15" height="13" rx="2"/><path d="M16 8h4l3 3v5h-7z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/>`),
  // vehicles served (the volume potential sheet, owner 2026-12-13): motorcycle, sedan, a Caddy-like van, tractor, EV bolt; trucks use `truck`
  vehMoto: uiSvg(`<circle cx="5.5" cy="16" r="3.2"/><circle cx="18.5" cy="16" r="3.2"/><path d="M5.5 16 9.5 10.5h4.5l4.5 5.5"/><path d="M14 10.5 12.4 7H10"/><path d="M15.2 8.2h2.8l1 2"/>`),
  vehCar: uiSvg(`<path d="M3 16.5v-3.4l1.6-.5 2.3-3.4A2 2 0 0 1 8.6 8.3h6.1a2 2 0 0 1 1.5.7l2.8 3.2 1.6.5a1 1 0 0 1 .7 1v2.8"/><circle cx="7.2" cy="16.5" r="1.9"/><circle cx="16.8" cy="16.5" r="1.9"/><path d="M9.1 16.5h5.8M4.6 12.6h14.8"/>`),
  vehVan: uiSvg(`<path d="M2.5 16.5V7.8a2 2 0 0 1 2-2h9.7l3.6 4.4 1.9.5a1.3 1.3 0 0 1 1 1.3v4.5"/><path d="M13.6 5.8v4.4h4.2M8.5 5.8v4.4"/><circle cx="6.8" cy="16.5" r="1.9"/><circle cx="17.2" cy="16.5" r="1.9"/><path d="M8.7 16.5h6.6"/>`),
  vehTractor: uiSvg(`<circle cx="7.5" cy="15.5" r="4"/><circle cx="18.5" cy="17" r="2.5"/><path d="M4.5 11.8V5h6.2l1.5 6.6"/><path d="M11.5 15.5H16"/><path d="M12 11.6h8.5v3.6"/><path d="M15.5 11.6V8"/>`),
  // construction machinery (owner, 2026-12-14: its own type, apart from tractors): a tracked excavator
  vehConstruction: uiSvg(`<rect x="2.5" y="16.5" width="12" height="4" rx="2"/><path d="M4 16.5v-4.5h6.5v4.5"/><path d="M10.5 12.5 15.5 5.5l4.5 3.2"/><path d="M20 8.7v4.3l-2.8 1.6"/>`),
  vehEv: uiSvg(`<path d="M13.2 2.8 5 13.2h6.2l-1.1 8 8.4-10.6h-6.3z"/>`),
  warning: uiSvg(`<path d="M10.3 4.2 2.5 18a2 2 0 0 0 1.7 3h15.6a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>`),
  mapWarning: `<svg class="map-chip-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M10.25 4.35 2.7 17.5a2.2 2.2 0 0 0 1.9 3.3h14.8a2.2 2.2 0 0 0 1.9-3.3L13.75 4.35a2 2 0 0 0-3.5 0Z"/><path d="M12 9v4.25M12 17h.01"/></svg>`,
  // Purchases (a box coming in, lucide "package-plus")
  purchase: uiSvg(`<path d="M16 16h6"/><path d="M19 13v6"/><path d="M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14"/><path d="m7.5 4.27 9 5.15"/><path d="M3.29 7 12 12l8.71-5"/><path d="M12 22V12"/>`),
  box: uiSvg(`<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.73Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>`),
  more: uiSvg(`<circle cx="5" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1" fill="currentColor" stroke="none"/>`),
  // Printer: sheet going in (top), body with a status dot, sheet coming out (bottom, with a text line).
  printer: uiSvg(`<rect x="7" y="3" width="10" height="5" rx="1"/><path d="M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="7" y="13.5" width="10" height="7.5" rx="1"/><path d="M9.8 17h4.4"/><circle cx="17.3" cy="10.7" r=".9" fill="currentColor" stroke="none"/>`),
  tag: uiSvg(`<path d="M20 13 13 20l-9-9V4h7z"/><circle cx="8" cy="8" r="1"/>`),
  trash: uiSvg(`<path d="M3 6h18"/><path d="M8 6V4.5A1.5 1.5 0 0 1 9.5 3h5A1.5 1.5 0 0 1 16 4.5V6"/><path d="M19 6l-.9 13a2 2 0 0 1-2 1.9H7.9a2 2 0 0 1-2-1.9L5 6"/><path d="M10 11v6M14 11v6"/>`),
  // Telegram-style paper plane: "send to the accountant" in the order sheet's top bar
  paperPlane: uiSvg(`<path d="M21.5 3 3.2 10.3a.7.7 0 0 0 .05 1.32l6.75 2.13 2.13 6.75a.7.7 0 0 0 1.32.05L21.5 3Z"/><path d="m10 13.75 5.2-5.2"/>`),
  pencil: uiSvg(`<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>`),
  repeat: uiSvg(`<path d="m17 2 4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3"/>`),
  note: uiSvg(`<path d="M5 3h14v18H5zM8 8h8M8 12h8M8 16h5"/>`),
  shield: uiSvg(`<path d="M12 3l7 2.8v5.4c0 4.4-2.9 8-7 9.8-4.1-1.8-7-5.4-7-9.8V5.8L12 3z"/><path d="M9.2 12.2l2 2 3.6-4"/>`),
  clipboardCheck: uiSvg(`<rect x="5.5" y="4.5" width="13" height="16.5" rx="2"/><path d="M9 4.5V3.7a1.7 1.7 0 0 1 1.7-1.7h2.6A1.7 1.7 0 0 1 15 3.7v.8"/><path d="M8.8 12.2l2.1 2.1 4.3-4.8"/>`),
  funnel: `<svg class="map-chip-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M3 4h18l-7 8.5V19l-4 2v-8.5z"/></svg>`,
  filter: `<svg class="map-chip-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M3 5h18M6 12h12M10 19h4"/></svg>`,
  checkCircle: `<svg class="map-chip-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="m8 12.25 2.65 2.65 5.6-5.8"/></svg>`,
  send: `<svg class="map-chip-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M21 3 3.5 10.1a.8.8 0 0 0 .1 1.52l6.8 1.98 2 6.8a.8.8 0 0 0 1.5.1L21 3Z"/><path d="m10.4 13.6 4.3-4.3"/></svg>`,
  mapPinPlus: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><path d="M19.914 11.105A7.298 7.298 0 0 0 20 10a8 8 0 0 0-16 0c0 4.993 5.539 10.193 7.399 11.799a1 1 0 0 0 1.202 0 32 32 0 0 0 .824-.738"/><circle cx="12" cy="10" r="3"/><path d="M16 18h6"/><path d="M19 15v6"/></svg>`,
  mapPinCheck: uiSvg(`<path d="M19.43 12.935c.357-.967.57-1.955.57-2.935a8 8 0 0 0-16 0c0 4.993 5.539 10.193 7.399 11.799a1 1 0 0 0 1.202 0 32.197 32.197 0 0 0 .813-.728"/><circle cx="12" cy="10" r="3"/><path d="m16 18 2 2 4-4"/>`),
  bell: uiSvg(`<path d="M6 8a6 6 0 0 1 12 0c0 4.5 1.5 6 1.5 6h-15S6 12.5 6 8Z"/><path d="M10 20a2 2 0 0 0 4 0"/>`),
  target: uiSvg(`<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/>`),
  person: uiSvg(`<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20v-.9a7.5 7.5 0 0 1 15 0v.9"/>`),
  // Branching path -- used for the sales-channel/"direction" filter, where
  // one customer book fans out into several named channels (SM YVN, OEM...).
  route: uiSvg(`<circle cx="6" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="12" r="2.2"/><path d="M6 8.2v7.6M8 6h4a4 4 0 0 1 4 4M8 18h4a4 4 0 0 0 4-4"/>`),
  search: `<svg class="map-action-svg" viewBox="0 0 24 24" ${stroke} aria-hidden="true" focusable="false"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m20 20-4.8-4.8"/></svg>`,
  // A literal "C" (for Cost) in a circle badge -- Warehouse Inventory's
  // landing-cost toggle used to reuse the generic "download" arrow icon,
  // which reads as an import/sync action rather than a cost figure and
  // gave no visual hint of what the button actually shows.
  costLetter: uiSvg(`<circle cx="12" cy="12" r="9.25"/><path d="M15.6 8.7a4.6 4.6 0 1 0 0 6.6"/>`),
  // A wrapped gift box -- the Bonuses quick action/entry point.
  gauge: uiSvg(`<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-5"/><path d="M12 17h.01"/>`),
  vaghinak: uiSvg(`<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.2A8 8 0 1 1 21 12Z"/><path d="M9 11.5h.01M12 11.5h.01M15 11.5h.01"/>`),
  sparkles: uiSvg(`<path d="M10 3.5l1.7 4.8 4.8 1.7-4.8 1.7L10 16.5l-1.7-4.8L3.5 10l4.8-1.7Z"/><path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z"/>`),
  gift: uiSvg(`<rect width="18" height="4" x="3" y="8" rx="1"/><path d="M12 8v13M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M12 8H7.5a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8Z"/><path d="M12 8h4.5a2.5 2.5 0 0 0 0-5C13 3 12 8 12 8Z"/>`),
};
