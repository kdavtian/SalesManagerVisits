// Customer volume potential (owner, 2026-11-17): the "Volume potential" part of the combined «Պոտենցիալ» card (potential.js), its edit
// sheet and its history. The TOTAL is the customer's whole monthly oil need (customers.expected_volume_l, the funnel's number): one number,
// edited here or at check-in. The section is folded and loads its data only when opened (the card itself stays as fast as before); a save
// without signal waits in the offline queue (offlineQueue.js "volume_potential").
// The sheet (owner, 2026-12-13), top to bottom: boxes (- / +), cars served a day / a month, vehicle types and origins, the eight services,
// the oil potential a day / a month (estimated from the cars, faded, until typed), the oil types (litres or % of the total; a new type can be
// added on the spot, waiting for management). The rules (26 working days, litres per car, old services) are shared/volumeRules.js.
import { api, isNoSignal } from "./api.js";
import { loadPotentialCatalogue, clearPotentialCatalogue, heldPotentialCatalogue } from "./potentialCatalogue.js";
import { t, getLang } from "./i18n.js";
import { icons } from "./icons.js";
import { activateDialog, escapeHtml, formatDateTime, formatDateDMY, openInfoPopup, showToast, labelColon } from "./util.js";
import { enqueueVolumePotential, getQueue } from "./offlineQueue.js";
import {
  VEHICLE_TYPES,
  VEHICLE_ORIGINS,
  normalizeVehicles,
  SERVICE_KEYS,
  normalizeServices,
  carsPerMonthFromDay,
  litresPerMonthFromDay,
  perDayFromMonth,
  estimateMonthlyOil,
  MAX_BAYS,
  MAX_CARS_MONTH,
  MAX_LITRES,
  litresPerCar,
  shareOfTotal,
  litresFromShare,
} from "./shared/volumeRules.js";

export const VOLUME_STALE_DAYS = 90;
const nf = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 1 });

// { lines, services, vehicles, can_add_lines }: read again after 10 minutes, or at once after a change in Settings (clearVolumeCatalogue)
// the oil-type catalogue: one per-user copy shared with the competitor shelf (potentialCatalogue.js)
const loadCatalogue = loadPotentialCatalogue;
export const clearVolumeCatalogue = clearPotentialCatalogue;
export const volumeAgeDays = (customer, now = Date.now()) => {
  const at = customer.volume_potential_at ? new Date(customer.volume_potential_at).getTime() : NaN;
  return Number.isFinite(at) ? Math.floor((now - at) / 86400000) : null;
};
export const volumeIsStale = (customer) => {
  const age = volumeAgeDays(customer);
  return age === null || age >= VOLUME_STALE_DAYS;
};
const lineName = (l) => (getLang() === "hy" ? l.name_hy : l.name_en) || l.name_en || l.name_hy || "";
const VEHICLE_ICON = { motorcycles: "vehMoto", passenger: "vehCar", light_commercial: "vehVan", trucks: "truck", tractors: "vehTractor", construction: "vehConstruction", evs: "vehEv" };
// The sheet's oil types in five groups the rep opens one by one (owner, 2026-12-14); the catalogue's own groups (Settings) fold into them
const DISPLAY_GROUPS = [
  ["passenger", ["pcmo"]],
  ["heavy", ["hdeo"]],
  ["transmission", ["transmission"]],
  ["ev", ["ev"]],
  ["other", ["coolant", "brake", "grease", "other"]],
];
const displayGroupOf = (groupKey) => (DISPLAY_GROUPS.find(([, keys]) => keys.includes(groupKey)) ?? DISPLAY_GROUPS[DISPLAY_GROUPS.length - 1])[0];
// Inside its group a line shows without the group's words: "0W-20" under "Passenger car oils", not "Passenger engine oil 0W-20"
const SHORT_PREFIX = { pcmo: ["Մարդատար շարժիչի յուղ ", "PCMO "], hdeo: ["Ծանր տեխնիկայի յուղ ", "HDEO "] };
export function shortLineName(l) {
  const name = lineName(l);
  for (const prefix of SHORT_PREFIX[l.group_key] ?? []) if (name.startsWith(prefix) && name.length > prefix.length) return name.slice(prefix.length);
  return name;
}
const VEHICLE_FLAG = { european: "🇪🇺", asian: "🇯🇵", us_market: "🇺🇸" };

// ---- the section on the card ---------------------------------------------------------------------------------------------------------
// The folded head: the total and a quiet "update" badge when the record is over 90 days old or was never filled; at a check-in an
// optional "Update potential" chip instead (never required).
export function volumeSectionHtml(customer, { checkin = false } = {}) {
  const stale = volumeIsStale(customer);
  const total = customer.expected_volume_l != null ? `${nf(customer.expected_volume_l)} ${t("vp_l_month")}` : t("vp_not_filled");
  return `<div class="vp-section" data-vp>
      <button type="button" class="vp-head" data-vp-toggle aria-expanded="false">
        <span class="vp-head-title">${escapeHtml(t("vp_title"))}</span>
        ${customer.expected_volume_l != null ? `<span class="vp-head-total muted">${escapeHtml(total)}</span>` : ""}
        ${stale && !checkin ? `<span class="badge badge-warning vp-stale">${escapeHtml(t(customer.volume_potential_at ? "vp_stale" : "vp_never"))}</span>` : ""}
        <span class="vp-chev" aria-hidden="true"></span>
      </button>
      ${checkin && stale ? `<button type="button" class="map-filter-chip vp-update-chip" data-vp-edit>${icons.pencil}<span>${escapeHtml(t("vp_update_chip"))}</span></button>` : ""}
      <div class="vp-body" hidden></div>
    </div>`;
}

// Customers whose section is open: it stays open when the card is drawn again (after a save, a tab switch).
const openFor = new Set();

// Wires a volumeSectionHtml() block inside `root`. `reload` re-reads the customer after a save.
export function wireVolumeSection(root, customer, { reload } = {}) {
  const box = root.querySelector("[data-vp]");
  if (!box) return;
  const head = box.querySelector("[data-vp-toggle]");
  const body = box.querySelector(".vp-body");
  let loaded = null;
  const paintBody = async () => {
    body.innerHTML = `<p class="loading-state" role="status">${escapeHtml(t("loading"))}</p>`;
    try {
      const [data, cat] = await Promise.all([api.getVolumePotential(customer.id), loadCatalogue()]);
      loaded = data;
      body.innerHTML = summaryHtml(data, cat, customer.id);
    } catch (err) {
      loaded = null;
      body.innerHTML = `<p class="${err instanceof TypeError ? "muted" : "form-error"}">${escapeHtml(err instanceof TypeError ? t("vp_offline_body") : err.message)}</p>`;
      return;
    }
    body.querySelector("[data-vp-edit-open]")?.addEventListener("click", () => openVolumePotentialSheet(customer, { data: loaded, onSaved: reload }));
    body.querySelector("[data-vp-history]")?.addEventListener("click", () => openVolumeHistory(customer.id));
  };
  const setOpen = (open) => {
    head.setAttribute("aria-expanded", String(open));
    box.classList.toggle("vp-open", open);
    body.hidden = !open;
    if (open) openFor.add(customer.id);
    else openFor.delete(customer.id);
    if (open && !loaded) paintBody();
  };
  head.addEventListener("click", () => setOpen(head.getAttribute("aria-expanded") !== "true"));
  if (openFor.has(customer.id)) setOpen(true);
  box.querySelector("[data-vp-edit]")?.addEventListener("click", () => openVolumePotentialSheet(customer, { onSaved: reload }));
}

// Where "bought" comes from: the window, no Customer ID yet, litres of products not yet placed on a line
function actualsNote(data) {
  const a = data.actuals;
  if (!a || !(data.wallet?.potential > 0)) return "";
  if (!a.has_erp) return `<p class="vp-note muted">${escapeHtml(t("vp_no_erp"))}</p>`;
  const span = `${formatDateDMY(a.window.from)} – ${formatDateDMY(a.window.to)}`;
  return `<p class="vp-note muted">${escapeHtml(t("vp_actuals_window").replace("{span}", span))}${a.unmapped > 0 ? ` ${escapeHtml(t("vp_actuals_unmapped").replace("{l}", nf(a.unmapped)))}` : ""}</p>`;
}

function summaryHtml(data, cat, customerId) {
  const waiting = getQueue().some((e) => e.type === "volume_potential" && e.customerId === customerId);
  const p = data.profile;
  const rows = [];
  const row = (label, value) => rows.push(`<div class="vp-row"><span>${escapeHtml(label)}</span><span class="vp-num">${escapeHtml(value)}</span></div>`);
  row(t("vp_total_short"), data.total_l != null ? `${data.total_is_estimate ? "≈ " : ""}${nf(data.total_l)} ${t("vp_l_month")}` : "—");
  const byId = new Map(cat.lines.map((l) => [l.id, l]));
  const lineOf = (l) => byId.get(l.line_id) ?? (l.name_en || l.name_hy ? l : null);
  const sum = data.lines.reduce((s, l) => s + (lineOf(l)?.unit === "kg" ? 0 : Number(l.amount)), 0);
  if (data.lines.length) row(t("vp_lines_sum"), `${nf(sum)} ${t("vp_l_month")}`);
  const wal = data.wallet;
  if (wal && wal.potential > 0 && data.actuals?.has_erp) {
    row(t("vp_bought_month"), `${nf(wal.actual)} ${t("vp_l_month")}${wal.share_pct != null ? ` · ${wal.share_pct}%` : ""}`);
    row(t("vp_gap_month"), `${nf(wal.gap)} ${t("vp_l_month")}`);
  }
  if (p?.cars_per_month != null) row(t("vp_cars"), `${nf(p.cars_per_month)} · ${t("vp_daily").toLowerCase()} ${nf(perDayFromMonth(p.cars_per_month))}`);
  if (p?.bays != null) row(t("vp_bays"), nf(p.bays));
  const done = SERVICE_KEYS.filter((k) => normalizeServices(p?.services).services[k]).map((k) => t(`vp_svc_${k}`));
  const vehicles = [...VEHICLE_TYPES, ...VEHICLE_ORIGINS].filter((k) => (p?.vehicle_mix ?? []).includes(k)).map((k) => t(`vp_veh_${k}`));
  const lines = data.lines
    .map((l) => ({ ...l, line: lineOf(l) }))
    .filter((l) => l.line)
    .map((l) => {
      // phase 2: what they really buy from us on this line (ERP, last 3 whole months) -> share of wallet and the gap; the Castrol range hint
      const w = data.wallet?.lines?.find((x) => x.line_id === l.line_id);
      const unit = l.line.unit === "kg" ? t("vp_kg") : t("vp_l");
      const bar = w ? `<span class="vp-bar" aria-hidden="true"><span style="width:${Math.min(100, w.share_pct)}%"></span></span>` : "";
      const facts = w
        ? `<div class="vp-line-facts muted">${escapeHtml(t("vp_bought"))} ${nf(w.actual)} ${escapeHtml(unit)} · ${w.share_pct}%${w.gap > 0 ? ` · ${escapeHtml(t("vp_gap"))} ${nf(w.gap)} ${escapeHtml(unit)}` : ""}${l.line.castrol_hint ? ` · ${escapeHtml(l.line.castrol_hint)}` : ""}</div>`
        : "";
      return `<div class="vp-wline"><div class="vp-row"><span>${escapeHtml(lineName(l.line))}</span><span class="vp-num">${nf(l.amount)} ${escapeHtml(unit)}</span></div>${bar}${facts}</div>`;
    })
    .join("");
  return `${waiting ? `<p class="vp-note vp-waiting">${escapeHtml(t("vp_pending_card"))}</p>` : ""}<div class="vp-rows">${rows.join("")}</div>
    ${lines ? `<div class="vp-rows vp-lines">${lines}</div>` : ""}
    ${actualsNote(data)}
    ${vehicles.length ? `<div class="vp-line-text"><span class="muted">${escapeHtml(t("vp_vehicles"))}${labelColon()}</span>${escapeHtml(vehicles.join(", "))}</div>` : ""}
    ${done.length ? `<div class="vp-line-text"><span class="muted">${escapeHtml(t("vp_services"))}${labelColon()}</span>${escapeHtml(done.join(", "))}</div>` : ""}
    ${p ? `<div class="vp-meta muted">${escapeHtml([p.updated_by_name ?? "", formatDateTime(p.updated_at)].filter(Boolean).join(" · "))}</div>` : `<p class="muted">${escapeHtml(t("vp_empty"))}</p>`}
    <div class="vp-actions">
      <button type="button" class="btn btn-primary" data-vp-edit-open>${escapeHtml(t(p ? "vp_edit" : "vp_fill"))}</button>
      ${p ? `<button type="button" class="pl-link" data-vp-history>${escapeHtml(t("pl_history"))}</button>` : ""}
    </div>`;
}

// The sheet's data from a save waiting in the offline queue (its body, as sent to PUT /customers/:id). A save queued by the sheet before
// 2026-12-13 sent only the lines it showed: the others stay as the server has them.
function fromQueued(data, b) {
  const known = new Map(data.lines.map((l) => [l.line_id, l]));
  const sent = (b.lines ?? []).map((l) => ({ ...(known.get(l.line_id) ?? heldPotentialCatalogue()?.lines.find((c) => c.id === l.line_id) ?? {}), line_id: l.line_id, amount: l.amount }));
  return {
    ...data,
    pending: true,
    profile: {
      ...(data.profile ?? {}),
      cars_per_month: b.cars_per_month ?? null,
      bays: b.bays ?? null,
      vehicle_mix: normalizeVehicles(b.vehicle_mix ?? []),
      services: normalizeServices(b.services).services,
    },
    lines: b.all_lines
      ? sent
      : [...sent, ...data.lines.filter((l) => !sent.some((x) => x.line_id === l.line_id) && !heldPotentialCatalogue()?.lines.some((c) => c.id === l.line_id))],
    total_l: b.total_l ?? data.total_l,
    total_is_estimate: b.total_l != null ? b.total_estimated === true : data.total_is_estimate,
  };
}

// ---- the edit sheet --------------------------------------------------------------------------------------------------------------------
const numOrNull = (v) => (v === "" || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const shown = (n) => (n == null ? "" : String(n));

export async function openVolumePotentialSheet(customer, { data = null, onSaved } = {}) {
  let cat;
  try {
    [cat, data] = await Promise.all([loadCatalogue(), data ? Promise.resolve(data) : api.getVolumePotential(customer.id)]);
  } catch (err) {
    showToast(err.message);
    return;
  }
  // a save still waiting in the offline queue is the newest copy: the sheet starts from it, so a second edit does not drop the first
  // (Codex review, 2026-11-17)
  const pending = getQueue().find((e) => e.type === "volume_potential" && e.customerId === customer.id);
  // ... unless someone saved a newer copy after it: then the server keeps that one (the queued save arrives as superseded)
  const serverAt = data.profile?.captured_at ?? data.profile?.updated_at;
  const newerOnServer = pending && serverAt && pending.body.captured_at && new Date(serverAt) > new Date(pending.body.captured_at);
  if (pending && !newerOnServer) data = fromQueued(data, pending.body);
  const p = data.profile ?? {};
  // copies, not the loaded objects: Cancel must leave the card's data as it was (Codex review, 2026-11-17)
  const services = new Set(Object.keys(normalizeServices(p.services).services));
  const vehicles = new Set(normalizeVehicles(p.vehicle_mix ?? []));
  // the oil types on the sheet: every catalogue line, in its group, ready to fill; `rows` holds the ones with a value
  // { line_id, amount (L a month), pct, mode: "l" | "pct" (the field typed last) }
  const lineInfo = new Map([...data.lines.map((l) => [l.line_id, l]), ...cat.lines.map((l) => [l.id, { ...l, line_id: l.id }])]);
  const rows = new Map(data.lines.map((l) => [l.line_id, { line_id: l.line_id, amount: Number(l.amount), pct: null, mode: "l" }]));
  const linesIn = (g) =>
    [...lineInfo.values()]
      .filter((l) => displayGroupOf(l.group_key) === g)
      .sort((a, b) => (a.sort_order ?? 1e9) - (b.sort_order ?? 1e9) || a.line_id - b.line_id)
      .map((l) => l.line_id);
  // a group with a value opens by itself; the others wait for a tap
  const openGroups = new Set(DISPLAY_GROUPS.map(([g]) => g).filter((g) => linesIn(g).some((id) => Number(rows.get(id)?.amount) > 0)));
  // the oil total: typed by a person, or the estimate from the cars (faded, follows the cars) while not typed
  let oilTyped = data.total_l != null && !data.total_is_estimate;

  const tile = (group, k, on, label, iconHtml) =>
    `<button type="button" class="vp-tile${on ? " vp-on" : ""}" data-${group}="${k}" aria-pressed="${on}">${iconHtml ? `<span class="vp-tile-icon" aria-hidden="true">${iconHtml}</span>` : `<span class="pl-reason-box" aria-hidden="true"></span>`}<span class="vp-tile-label">${escapeHtml(label)}</span></button>`;
  const vehTile = (k) => tile("veh", k, vehicles.has(k), t(`vp_veh_${k}`), VEHICLE_ICON[k] ? icons[VEHICLE_ICON[k]] : `<span class="vp-flag">${VEHICLE_FLAG[k]}</span>`);
  // the unit sits inside the box, after the number (owner, 2026-12-14: "2 հատ", "10 լ"), not in the heading
  const unitBox = (input, unit) => `<span class="vp-unit-wrap${String(unit).length > 1 ? " vp-unit-long" : ""}">${input}<span class="vp-unit" aria-hidden="true">${escapeHtml(unit)}</span></span>`;
  // whole = a count (cars a month): the numeric keypad, whole steps
  const pair = (name, label, value, unit, { whole = false } = {}) =>
    `<label class="vp-field"><span>${escapeHtml(label)}</span>${unitBox(`<input name="${name}" type="number" inputmode="${whole ? "numeric" : "decimal"}" min="0" step="${whole ? "1" : "any"}" value="${escapeHtml(shown(value))}" aria-label="${escapeHtml(`${label}, ${unit}`)}" />`, unit)}</label>`;

  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet vp-sheet">
      <div class="vp-sheet-head vp-sheet-head-sticky"><h2>${escapeHtml(t("vp_title"))}</h2><button type="button" class="icon-btn vp-info" data-vp-info aria-label="${escapeHtml(t("vp_info_label"))}">${icons.info}</button>
        <button type="button" class="icon-btn" data-sheet-x id="vp-x" aria-label="${escapeHtml(t("close"))}">${icons.close}</button></div>
      <p class="muted vp-sheet-sub">${escapeHtml(customer.name ?? "")}</p>
      <form id="vp-form" novalidate>
        <section class="vp-sec vp-bays-row" data-sec="bays">
          <h3 class="vp-sec-title" id="vp-bays-t">${escapeHtml(t("vp_bays"))}</h3>
          <div class="vp-stepper">
            <button type="button" class="vp-step" data-step="-1" aria-label="${escapeHtml(t("vp_less"))}">−</button>
            ${unitBox(`<input name="bays" type="number" inputmode="numeric" min="0" max="1000" step="1" aria-labelledby="vp-bays-t" value="${escapeHtml(shown(p.bays))}" />`, t("vp_unit_pcs"))}
            <button type="button" class="vp-step" data-step="1" aria-label="${escapeHtml(t("vp_more"))}">+</button>
          </div>
        </section>
        <section class="vp-sec" data-sec="cars">
          <h3 class="vp-sec-title">${escapeHtml(t("vp_cars_title"))}</h3>
          <div class="vp-grid2">${pair("cars_day", t("vp_daily"), perDayFromMonth(p.cars_per_month), t("vp_unit_pcs"))}${pair("cars_per_month", t("vp_monthly"), p.cars_per_month, t("vp_unit_pcs"), { whole: true })}</div>
          <p class="vp-hint muted">${escapeHtml(t("vp_days_note"))}</p>
        </section>
        <section class="vp-sec" data-sec="vehicles">
          <h3 class="vp-sec-title">${escapeHtml(t("vp_vehicles"))}</h3>
          <div class="vp-sub muted">${escapeHtml(t("vp_veh_types"))}</div>
          <div class="vp-tiles vp-veh-tiles" role="group" aria-label="${escapeHtml(t("vp_veh_types"))}">${VEHICLE_TYPES.map(vehTile).join("")}</div>
          <div class="vp-sub muted">${escapeHtml(t("vp_veh_origin"))}</div>
          <div class="vp-tiles vp-veh-tiles vp-origin-tiles" role="group" aria-label="${escapeHtml(t("vp_veh_origin"))}">${VEHICLE_ORIGINS.map(vehTile).join("")}</div>
        </section>
        <section class="vp-sec" data-sec="services">
          <h3 class="vp-sec-title">${escapeHtml(t("vp_services"))}</h3>
          <div class="vp-tiles vp-svc-tiles" role="group" aria-label="${escapeHtml(t("vp_services"))}">${SERVICE_KEYS.map((k) => tile("svc", k, services.has(k), t(`vp_svc_${k}`))).join("")}</div>
        </section>
        <section class="vp-sec" data-sec="oil">
          <h3 class="vp-sec-title">${escapeHtml(t("vp_oil_title"))}</h3>
          <div class="vp-grid2">${pair("oil_day", t("vp_daily"), perDayFromMonth(data.total_l), t("vp_l"))}${pair("total_l", t("vp_monthly"), data.total_l, t("vp_l"))}</div>
          <p class="vp-hint vp-est-note muted" aria-live="polite"></p>
        </section>
        <section class="vp-sec" data-sec="types">
          <h3 class="vp-sec-title">${escapeHtml(t("vp_types_title"))}</h3>
          <div class="vp-types"></div>
          ${cat.can_add_lines ? `<button type="button" class="pl-link vp-type-new-open">${escapeHtml(t("vp_type_new"))}</button>` : ""}
          <div class="vp-type-new" hidden>
            <input class="vp-type-new-name" maxlength="80" placeholder="${escapeHtml(t("vp_type_new_ph"))}" aria-label="${escapeHtml(t("vp_type_new_ph"))}" />
            <button type="button" class="btn vp-type-new-go">${escapeHtml(t("vp_type_new_add"))}</button>
          </div>
          <p class="vp-sum muted" aria-live="polite"></p>
        </section>
        ${data.pending ? `<p class="vp-note muted">${escapeHtml(t("vp_pending_note"))}</p>` : ""}
        <p class="form-error" id="vp-error" hidden></p>
        <div class="sheet-actions sheet-actions-floating">
          <button type="button" class="btn" id="vp-cancel">${escapeHtml(t("cancel"))}</button>
          <button type="submit" class="btn btn-primary">${escapeHtml(t("pl_save"))}</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelector("#vp-cancel").addEventListener("click", close);
  overlay.querySelector("#vp-x").addEventListener("click", close);
  overlay.querySelector("[data-vp-info]").addEventListener("click", () => openInfoPopup(t("vp_info")));
  const form = overlay.querySelector("#vp-form");
  const field = (name) => form.querySelector(`[name="${name}"]`);

  // boxes: - / + (never below 0)
  form.querySelectorAll("[data-step]").forEach((b) =>
    b.addEventListener("click", () => {
      const el = field("bays");
      el.value = String(Math.max(0, Math.min(1000, (Math.round(Number(el.value)) || 0) + Number(b.dataset.step))));
    })
  );

  // tiles: vehicles and services, several each
  form.addEventListener("click", (e) => {
    const b = e.target.closest(".vp-tile");
    if (!b) return;
    const [set, k] = b.dataset.veh ? [vehicles, b.dataset.veh] : [services, b.dataset.svc];
    if (set.has(k)) set.delete(k);
    else set.add(k);
    b.classList.toggle("vp-on", set.has(k));
    b.setAttribute("aria-pressed", String(set.has(k)));
    if (b.dataset.veh) paintOil();
  });

  // the oil total: typed, or estimated from the cars (faded) while the boxes are empty or still show the estimate
  const estNote = form.querySelector(".vp-est-note");
  const monthlyOil = () => numOrNull(field("total_l").value);
  const paintOil = () => {
    const est = estimateMonthlyOil(field("cars_per_month").value, [...vehicles]);
    if (!oilTyped) {
      field("total_l").value = shown(est);
      field("oil_day").value = shown(perDayFromMonth(est));
    }
    const isEst = !oilTyped && est != null;
    for (const n of ["total_l", "oil_day"]) field(n).classList.toggle("vp-est", isEst);
    estNote.textContent = isEst ? t("vp_estimated").replace("{l}", nf(litresPerCar([...vehicles]))) : "";
    paintTypes(false);
  };

  // the oil types: five groups that open on a tap, every line of a group ready to fill in litres a month or % of the total; typing one fills
  // the other (shown faded: it follows the typed one)
  const typesEl = form.querySelector(".vp-types");
  const sumEl = form.querySelector(".vp-sum");
  const unitOf = (id) => lineInfo.get(id)?.unit ?? "L";
  const rowHtml = (id) => {
    const l = lineInfo.get(id) ?? {};
    const r = rows.get(id);
    const kg = unitOf(id) === "kg";
    const name = shortLineName(l) || `#${id}`;
    const full = lineName(l) || name;
    return `<div class="vp-trow" data-line="${id}">
        <span class="vp-trow-name">${escapeHtml(name)}${l.status === "pending" ? ` <small class="muted">${escapeHtml(t("vp_type_pending"))}</small>` : ""}</span>
        ${unitBox(`<input class="vp-amount" type="number" inputmode="decimal" min="0" step="any" value="${escapeHtml(shown(r?.amount))}" aria-label="${escapeHtml(`${full}, ${kg ? t("vp_kg_month") : t("vp_l_month")}`)}" />`, kg ? t("vp_kg") : t("vp_l"))}
        ${unitBox(`<input class="vp-pct" type="number" inputmode="decimal" min="0" max="100" step="any"${kg ? " disabled" : ""} aria-label="${escapeHtml(`${full}, ${t("vp_type_pct")}`)}" />`, "%")}
      </div>`;
  };
  const groupHtml = ([g]) => {
    const ids = linesIn(g);
    if (!ids.length) return "";
    const open = openGroups.has(g);
    return `<div class="vp-grp" data-grp="${g}">
        <button type="button" class="vp-grp-head" aria-expanded="${open}" aria-controls="vp-grp-${g}"><span class="vp-grp-name">${escapeHtml(t(`vp_dgroup_${g}`))}</span><span class="vp-grp-sum muted"></span><span class="vp-chev" aria-hidden="true"></span></button>
        <div class="vp-grp-body" id="vp-grp-${g}"${open ? "" : " hidden"}>
          <div class="vp-trow vp-trow-cols muted" aria-hidden="true"><span></span><span>${escapeHtml(t("vp_l_month"))}</span><span>${escapeHtml(t("vp_type_pct"))}</span></div>
          ${ids.map(rowHtml).join("")}
        </div>
      </div>`;
  };
  // full = draw the groups again (a line added); else only the computed fields and the sums are refreshed (the box being typed in is left alone)
  const paintTypes = (full = true) => {
    const total = monthlyOil();
    if (full) typesEl.innerHTML = DISPLAY_GROUPS.map(groupHtml).join("");
    for (const r of rows.values()) {
      const el = typesEl.querySelector(`[data-line="${r.line_id}"]`);
      if (!el || unitOf(r.line_id) === "kg") continue;
      const amountEl = el.querySelector(".vp-amount");
      const pctEl = el.querySelector(".vp-pct");
      if (r.mode === "pct") {
        r.amount = litresFromShare(r.pct, total);
        if (document.activeElement !== amountEl) amountEl.value = shown(r.amount);
        // a full redraw draws an empty % box: put the typed % back (the litres follow it)
        if (full || document.activeElement !== pctEl) pctEl.value = shown(r.pct);
      } else if (document.activeElement !== pctEl) pctEl.value = shown(shareOfTotal(r.amount, total));
      // the box that follows the other one is faded
      amountEl.classList.toggle("vp-est", r.mode === "pct" && r.amount != null);
      pctEl.classList.toggle("vp-est", r.mode !== "pct" && pctEl.value !== "");
    }
    // each group's own litres next to its name, so a closed group still says what it holds
    for (const [g] of DISPLAY_GROUPS) {
      const head = typesEl.querySelector(`[data-grp="${g}"] .vp-grp-sum`);
      if (!head) continue;
      const litres = linesIn(g).reduce((s, id) => s + (unitOf(id) === "kg" ? 0 : Number(rows.get(id)?.amount) || 0), 0);
      head.textContent = litres ? `${nf(litres)} ${t("vp_l_month")}` : "";
    }
    const sum = [...rows.values()].reduce((s, r) => s + (unitOf(r.line_id) === "kg" ? 0 : Number(r.amount) || 0), 0);
    const pct = shareOfTotal(sum, total);
    // a % typed while there is no oil potential yet: it cannot become litres (and would not be saved) -- say so
    const needTotal = total == null && [...rows.values()].some((r) => r.mode === "pct" && r.pct != null);
    sumEl.textContent = needTotal
      ? t("vp_type_need_total")
      : sum ? t(pct != null && pct > 100 ? "vp_types_sum_over" : "vp_types_sum").replace("{sum}", nf(sum)).replace("{pct}", pct ?? "—") : "";
    sumEl.classList.toggle("vp-warn", needTotal || (pct != null && pct > 100));
  };
  typesEl.addEventListener("input", (e) => {
    const el = e.target.closest("[data-line]");
    if (!el) return;
    const id = Number(el.dataset.line);
    const r = rows.get(id) ?? { line_id: id, amount: null, pct: null, mode: "l" };
    rows.set(id, r);
    if (e.target.classList.contains("vp-pct")) {
      r.mode = "pct";
      r.pct = numOrNull(e.target.value);
    } else {
      r.mode = "l";
      r.amount = numOrNull(e.target.value);
    }
    paintTypes(false);
  });
  typesEl.addEventListener("click", (e) => {
    const head = e.target.closest(".vp-grp-head");
    if (!head) return;
    const g = head.closest("[data-grp]").dataset.grp;
    const open = head.getAttribute("aria-expanded") !== "true";
    head.setAttribute("aria-expanded", String(open));
    head.nextElementSibling.hidden = !open;
    if (open) openGroups.add(g);
    else openGroups.delete(g);
  });
  const newBox = form.querySelector(".vp-type-new");
  const newName = form.querySelector(".vp-type-new-name");
  form.querySelector(".vp-type-new-open")?.addEventListener("click", () => {
    newBox.hidden = false;
    newName.focus();
  });
  const errorEl = overlay.querySelector("#vp-error");
  const showError = (msg) => {
    errorEl.textContent = msg;
    errorEl.hidden = !msg;
  };
  // "+ New oil type": usable at once by this rep, waiting for management (server customers/volumePotentialLines.js requestLine); it opens
  // in its group, ready to fill
  const addNew = async () => {
    const name = newName.value.trim();
    if (name.length < 2) return newName.focus();
    const go = form.querySelector(".vp-type-new-go");
    go.disabled = true;
    try {
      const { line } = await api.requestPotentialLine(name);
      clearVolumeCatalogue();
      if (!cat.lines.some((l) => l.id === line.id)) cat.lines.push(line);
      lineInfo.set(line.id, { ...line, line_id: line.id });
      newName.value = "";
      newBox.hidden = true;
      showError("");
      openGroups.add(displayGroupOf(line.group_key));
      paintTypes();
      typesEl.querySelector(`[data-line="${line.id}"] .vp-amount`)?.focus();
    } catch (err) {
      showError(isNoSignal(err) ? t("vp_type_offline") : err.message);
    }
    go.disabled = false;
  };
  form.querySelector(".vp-type-new-go").addEventListener("click", addNew);
  newName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addNew();
    }
  });

  // day <-> month: typing one fills the other (26 working days)
  form.addEventListener("input", (e) => {
    const n = e.target.name;
    if (n === "cars_day") field("cars_per_month").value = shown(carsPerMonthFromDay(e.target.value));
    else if (n === "cars_per_month") field("cars_day").value = shown(perDayFromMonth(e.target.value));
    else if (n === "oil_day" || n === "total_l") {
      if (n === "oil_day") field("total_l").value = shown(litresPerMonthFromDay(e.target.value));
      else field("oil_day").value = shown(perDayFromMonth(e.target.value));
      // typed: no longer the estimate; both boxes emptied: the estimate again
      oilTyped = e.target.value !== "";
    } else return;
    paintOil();
  });

  paintTypes();
  paintOil();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const cars = numOrNull(field("cars_per_month").value);
    const bays = numOrNull(field("bays").value);
    const total = monthlyOil();
    const lines = [...rows.values()].filter((r) => Number(r.amount) > 0).map((r) => ({ line_id: r.line_id, amount: Math.round(Number(r.amount) * 10) / 10 }));
    // the server's limits (volumePotential.js), said here in the person's language
    const inRange = (v, max) => v == null || (v >= 0 && v <= max);
    const badRow = [...rows.values()].some((r) => (r.amount != null && !inRange(Number(r.amount), MAX_LITRES)) || (r.mode === "pct" && r.pct != null && !inRange(r.pct, 100)));
    if (badRow || !inRange(cars, MAX_CARS_MONTH) || !(inRange(bays, MAX_BAYS) && (bays == null || Number.isInteger(bays))) || !inRange(total, MAX_LITRES)) {
      showError(t("vp_bad_number"));
      return;
    }
    const body = {
      cars_per_month: cars == null ? null : Math.round(cars),
      bays,
      vehicle_mix: [...VEHICLE_TYPES, ...VEHICLE_ORIGINS].filter((k) => vehicles.has(k)),
      services: Object.fromEntries(SERVICE_KEYS.filter((k) => services.has(k)).map((k) => [k, { does: true }])),
      lines,
      all_lines: true,
      total_l: total,
      total_estimated: !oilTyped && total != null,
      client_ref: crypto.randomUUID(),
      captured_at: new Date().toISOString(),
    };
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      if (!navigator.onLine) throw new TypeError("offline");
      // online: no captured_at -- the "older save never overwrites a newer one" rule is for saves sent later from the offline queue only
      // (a phone clock a few minutes slow must not turn a quick correction into a lost one; review, 2026-11-17)
      const { captured_at: _at, ...now } = body;
      const r = await api.saveVolumePotential(customer.id, now);
      close();
      showToast(t(r?.superseded ? "vp_superseded" : "vp_saved"));
      onSaved?.();
    } catch (err) {
      // no signal: the save waits on the phone and is sent when the signal is back (a newer save of the same customer replaces it)
      if (isNoSignal(err)) {
        await enqueueVolumePotential({ customerId: customer.id, customerName: customer.name, body });
        close();
        showToast(t("vp_saved_offline"));
        return;
      }
      showError(err.message);
      btn.disabled = false;
    }
  });
}

// ---- the history ---------------------------------------------------------------------------------------------------------------------
export async function openVolumeHistory(customerId) {
  const overlay = openInfoPopup(`<h2>${escapeHtml(t("pl_history"))}</h2><p class="loading-state" role="status">${escapeHtml(t("loading"))}</p>`);
  const body = overlay.querySelector(".info-popup-body");
  try {
    const [rows, cat] = await Promise.all([api.getVolumePotentialHistory(customerId), loadCatalogue()]);
    const byId = new Map(cat.lines.map((l) => [l.id, l]));
    const sumOf = (s) => (s?.lines ?? []).reduce((a, l) => a + (byId.get(l.line_id)?.unit === "kg" ? 0 : Number(l.amount)), 0);
    body.innerHTML = `<h2>${escapeHtml(t("pl_history"))}</h2>${
      rows.length
        ? rows
            .map((h) => {
              const total = (s) => (s?.total_l != null ? nf(s.total_l) : "—");
              const changes = [];
              if (total(h.before) !== total(h.after)) changes.push(`${t("vp_total")}${labelColon()}${total(h.before)} → ${total(h.after)}`);
              if (sumOf(h.before) !== sumOf(h.after)) changes.push(`${t("vp_lines_sum")}${labelColon()}${nf(sumOf(h.before))} → ${nf(sumOf(h.after))}`);
              const svc = (s) => Object.entries(s?.profile?.services ?? {}).filter(([, v]) => v.does).length;
              if (svc(h.before) !== svc(h.after)) changes.push(`${t("vp_services")}${labelColon()}${svc(h.before)} → ${svc(h.after)}`);
              return `<div class="pl-hist"><div class="pl-hist-date">${escapeHtml(formatDateTime(h.changed_at))}${h.changed_by_name ? ` · ${escapeHtml(h.changed_by_name)}` : ""}</div>${
                h.after?.superseded
                  ? `<div class="muted">${escapeHtml(t("vp_hist_superseded"))}</div>`
                  : changes.length ? changes.map((c) => `<div>${escapeHtml(c)}</div>`).join("") : `<div class="muted">${escapeHtml(t(h.before ? "vp_hist_details" : "vp_hist_first"))}</div>`
              }</div>`;
            })
            .join("")
        : `<p class="muted">${escapeHtml(t("pl_history_empty"))}</p>`
    }`;
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}
