// Potential Customer classification (owner, 2026-10-24): level 1-4 + reasons, the counterfeit-products restriction, history.
// One form (levels, reasons, "Other" text, counterfeit warning) is shared by the editor sheet and the New customer form.
import { volumeSectionHtml, wireVolumeSection, volumeIsStale, openVolumePotentialSheet } from "./volumePotential.js";
import { api } from "./api.js";
import { icons } from "./icons.js";
import { t } from "./i18n.js";
import { state } from "./state.js";
import { canManagePotentialAll, canResolveCounterfeit as resolvesCounterfeit } from "./shared/roles.js";
import { activateDialog, escapeHtml, showToast, openInfoPopup, formatDateTime, formatDateDMY, labelColon } from "./util.js";

export const POTENTIAL_LEVELS = [1, 2, 3, 4];
// A new classification starts on "Real potential": most prospects are, so the common case needs one tap less (owner, 2026-10-24).
export const DEFAULT_POTENTIAL_LEVEL = 3;
const NEGATIVE = ["counterfeit", "own_import", "competitor_loyal", "price_mismatch", "small_volume", "not_interested", "no_decision_maker", "payment_issue", "no_demand_now"];
const POSITIVE = ["high_potential", "active_interest", "negotiating", "ready_first_order", "gave_price_list", "introduced_products"];
// What the rep did at the visit (owner, 2026-10-25): always one tap away from level 2 up, not hidden behind "More reasons".
const VISIT_ACTIONS = ["gave_price_list", "introduced_products"];

// Mirrors canManagePotentialAll / the assigned-rep rule in the server's customers.js -- UI gate only.
export function canManagePotential(customer) {
  const role = state.user?.role;
  if (canManagePotentialAll(role)) return true;
  return role === "sales_manager" && customer.assigned_manager_id === state.user.id;
}
export const canResolveCounterfeit = () => resolvesCounterfeit(state.user?.role);

// Reasons of the level just picked: the ones that usually explain a low level first for levels 1-2, the positive ones first for 3-4.
const reasonOrder = (level) => (level && level <= 2 ? [...NEGATIVE, ...POSITIVE, "other"] : [...POSITIVE, ...NEGATIVE, "other"]);

export function potentialChipHtml(level) {
  const l = Number(level) || 0;
  return `<span class="pl-chip pl-${l}"><i class="pl-dot"></i>${escapeHtml(t(`pl_level_${l}`))}</span>`;
}

// The customer card header, for a customer of the Potential tier: how likely the sale is (owner, 2026-10-24), instead of the plain tier name.
export function potentialBadgeHtml(level) {
  const l = Number(level) || 0;
  return POTENTIAL_LEVELS.includes(l) ? `<span class="badge tier-badge pl-badge pl-${l}">${escapeHtml(t(`pl_badge_${l}`))}</span>` : "";
}

export function reasonsText(c) {
  return (c.potential_reasons ?? [])
    .map((r) => (r === "other" && c.potential_reason_other ? `${t("pl_reason_other")}${labelColon()}${c.potential_reason_other}` : t(`pl_reason_${r}`)))
    .join(", ");
}

// The reasons last used for each level, per signed-in user (owner idea, 2026-10-24; kept on the SERVER since 1.408.0 so they follow the person between
// devices): picking a level pre-ticks them, so the usual case is "level, Save". The server fills them whenever a classification is saved; this copy is
// fetched once per session, mirrored in localStorage for offline, and updated at once when the form is submitted. "Other" (needs a typed explanation)
// and "counterfeit" (starts a restriction) are never remembered.
const memoryKey = () => `fieldvisits_potential_reasons:${state.user?.id ?? 0}`;
const REMEMBERABLE = (r) => r !== "other" && r !== "counterfeit";
let serverMemory = null; // { "1": [...], ... } once the server answered
let memoryLoad = null;
function readLocalMemory() {
  try {
    return JSON.parse(localStorage.getItem(memoryKey())) ?? {};
  } catch {
    return {};
  }
}
function writeLocalMemory(memory) {
  try {
    localStorage.setItem(memoryKey(), JSON.stringify(memory));
  } catch {
    // private mode: nothing remembered on this device
  }
}
export function warmReasonMemory() {
  if (!memoryLoad) {
    memoryLoad = api
      .getPotentialReasonMemory()
      .then((memory) => {
        serverMemory = memory && typeof memory === "object" ? memory : {};
        writeLocalMemory({ ...readLocalMemory(), ...serverMemory });
      })
      .catch(() => {
        memoryLoad = null; // offline: use this device's copy, try again next time
      });
  }
  return memoryLoad;
}
function rememberedReasons(level) {
  const list = (serverMemory ?? readLocalMemory())[level];
  return Array.isArray(list) ? list.filter((r) => typeof r === "string" && REMEMBERABLE(r) && reasonOrder(level).includes(r)) : [];
}
function rememberReasons(level, reasons) {
  const next = { ...(serverMemory ?? readLocalMemory()), [level]: reasons.filter(REMEMBERABLE) };
  if (serverMemory) serverMemory = next;
  writeLocalMemory(next);
}

// ---- the form (levels -> reasons) ---------------------------------------------------------------------------------------------------
export function potentialFormHtml(initial = {}) {
  warmReasonMemory(); // start fetching the remembered reasons while the form is being shown
  const level = initial.level ?? DEFAULT_POTENTIAL_LEVEL;
  return `
    <div class="pl-form">
      <div class="pl-section-title">${escapeHtml(t("pl_level_label"))} <span role="button" tabindex="0" class="settings-inline-hint-icon" data-pl-info aria-label="${escapeHtml(t("more_info"))}">!</span></div>
      <div class="pl-levels" role="radiogroup" aria-label="${escapeHtml(t("pl_level_label"))}">
        ${POTENTIAL_LEVELS.map((l) => `<button type="button" class="pl-level-chip pl-${l} ${level === l ? "pl-level-active" : ""}" role="radio" aria-checked="${level === l}" aria-label="${escapeHtml(t(`pl_level_${l}`))}" data-level="${l}"><i class="pl-dot"></i><span>${escapeHtml(t(`pl_level_short_${l}`))}</span></button>`).join("")}
      </div>
      <div class="pl-reasons-wrap">
        <div class="pl-section-title">${escapeHtml(t("pl_reason"))}</div>
        <p class="pl-prefill-note muted" hidden>${escapeHtml(t("pl_prefilled"))}</p>
        <div class="pl-reasons pl-reasons-list" role="group" aria-label="${escapeHtml(t("pl_reason"))}"></div>
        <input class="pl-other" maxlength="300" placeholder="${escapeHtml(t("pl_reason_other_ph"))}" value="${escapeHtml(initial.other ?? "")}" hidden />
        <p class="pl-warn-banner" role="alert" hidden>${escapeHtml(t("pl_counterfeit_warning"))}</p>
      </div>
    </div>`;
}

// Wires a potentialFormHtml() block; returns { value(), validate() -> error text or "" }.
export function wirePotentialForm(root, initial = {}) {
  let level = initial.level ?? DEFAULT_POTENTIAL_LEVEL;
  let reasons = new Set(initial.reasons ?? []);
  // Reasons per level while the form is open: what the customer already has for its own level, then what was ticked on each level this session.
  const byLevel = new Map();
  if (reasons.size) byLevel.set(level, [...reasons]);
  const prefillNote = root.querySelector(".pl-prefill-note");
  let prefilled = false;
  const loadLevel = () => {
    const mine = byLevel.get(level);
    const remembered = mine ? [] : rememberedReasons(level);
    reasons = new Set(mine ?? remembered);
    prefilled = !mine && remembered.length > 0;
  };
  if (!reasons.size) loadLevel();
  let touched = false; // the person has picked a level or a reason: never overwrite their choice
  const reasonsEl = root.querySelector(".pl-reasons");
  const otherEl = root.querySelector(".pl-other");
  const warnEl = root.querySelector(".pl-warn-banner");
  let showAll = false;
  // The four reasons that usually fit the level + "Other" are shown; the rest sit behind "More reasons" (a reason already picked is never hidden).
  const paintReasons = () => {
    const order = reasonOrder(level);
    const common = new Set([...order.filter((r) => r !== "other" && !VISIT_ACTIONS.includes(r)).slice(0, 4), "other", ...(level >= 2 ? VISIT_ACTIONS : [])]);
    const visible = showAll ? order : order.filter((r) => common.has(r) || reasons.has(r));
    // A tidy checklist (one reason per line, a check box on the left) instead of a wall of chips of every width (owner, 2026-10-24).
    const row = (r) => `<button type="button" class="pl-reason-chip pl-reason-row ${reasons.has(r) ? "pl-reason-on" : ""}" data-reason="${r}" aria-pressed="${reasons.has(r)}"><span class="pl-reason-box" aria-hidden="true"></span><span class="pl-reason-text">${escapeHtml(t(`pl_reason_${r}`))}</span></button>`;
    reasonsEl.innerHTML = visible.map(row).join("") + (visible.length < order.length ? `<button type="button" class="pl-reason-chip pl-reason-row pl-reason-more" data-more><span class="pl-reason-text">${escapeHtml(t("pl_more_reasons"))}</span><span class="pl-reason-chev" aria-hidden="true"></span></button>` : "");
    otherEl.hidden = !reasons.has("other");
    warnEl.hidden = !reasons.has("counterfeit");
    prefillNote.hidden = !prefilled;
  };
  paintReasons();
  // The server's copy may arrive after the form opened (first use of the session): fill in the empty form then, unless the person already chose.
  if (!serverMemory && !initial.reasons?.length) {
    warmReasonMemory().then(() => {
      if (touched || !root.isConnected || reasons.size) return;
      loadLevel();
      if (reasons.size) paintReasons();
    });
  }
  root.querySelector("[data-pl-info]")?.addEventListener("click", () => openInfoPopup(t("pl_levels_info")));
  root.querySelector(".pl-levels").addEventListener("click", (e) => {
    const b = e.target.closest("[data-level]");
    if (!b) return;
    touched = true;
    if (Number(b.dataset.level) !== level) {
      byLevel.set(level, [...reasons]);
      level = Number(b.dataset.level);
      showAll = false;
      loadLevel();
    }
    root.querySelectorAll(".pl-level-chip").forEach((x) => {
      x.classList.toggle("pl-level-active", x === b);
      x.setAttribute("aria-checked", String(x === b));
    });
    paintReasons();
  });
  reasonsEl.addEventListener("click", (e) => {
    if (e.target.closest("[data-more]")) {
      showAll = true;
      paintReasons();
      return;
    }
    const b = e.target.closest("[data-reason]");
    if (!b) return;
    const r = b.dataset.reason;
    if (reasons.has(r)) reasons.delete(r);
    else reasons.add(r);
    touched = true;
    prefilled = false;
    prefillNote.hidden = true;
    b.classList.toggle("pl-reason-on", reasons.has(r));
    b.setAttribute("aria-pressed", String(reasons.has(r)));
    otherEl.hidden = !reasons.has("other");
    warnEl.hidden = !reasons.has("counterfeit");
    if (r === "other" && reasons.has("other")) otherEl.focus();
  });
  return {
    value: () => ({ level, reasons: [...reasons], reason_other: reasons.has("other") ? otherEl.value.trim() : "" }),
    validate: () => {
      if (!reasons.size) return t("pl_choose_reason");
      if (reasons.has("other") && !otherEl.value.trim()) return t("pl_explain_other");
      rememberReasons(level, [...reasons]); // valid and about to be saved
      return "";
    },
  };
}

// ---- the editor sheet: Level -> Reason -> Save ---------------------------------------------------------------------------------------
export function openPotentialSheet(customer, onSaved) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet pl-sheet">
      <h2>${escapeHtml(t("pl_title"))}</h2>
      <form id="pl-form">
        ${potentialFormHtml({ level: customer.potential_level, reasons: customer.potential_reasons, other: customer.potential_reason_other })}
        <details class="pl-more">
          <summary>${escapeHtml(t("pl_more"))}</summary>
          <label>${escapeHtml(t("pl_note"))}<input name="note" maxlength="500" /></label>
          <label>${escapeHtml(t("pl_followup"))}<input name="next_followup_date" type="date" value="${escapeHtml(String(customer.next_followup_date ?? "").slice(0, 10))}" /></label>
          <label>${escapeHtml(t("pl_volume"))}<input name="expected_volume_l" inputmode="decimal" value="${customer.expected_volume_l ?? ""}" /></label>
        </details>
        <p class="form-error" id="pl-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="pl-cancel">${escapeHtml(t("cancel"))}</button>
          <button type="submit" class="btn btn-primary">${escapeHtml(t("pl_save"))}</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  overlay.querySelector("#pl-cancel").addEventListener("click", () => overlay.remove());
  const form = overlay.querySelector("#pl-form");
  const picker = wirePotentialForm(form, { level: customer.potential_level, reasons: customer.potential_reasons, other: customer.potential_reason_other });
  const errorEl = overlay.querySelector("#pl-error");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const problem = picker.validate();
    errorEl.hidden = !problem;
    errorEl.textContent = problem;
    if (problem) return;
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    const f = new FormData(form);
    try {
      await api.setCustomerPotential(customer.id, {
        ...picker.value(),
        note: f.get("note") || null,
        next_followup_date: f.get("next_followup_date") || null,
        expected_volume_l: f.get("expected_volume_l") === "" ? null : Number(f.get("expected_volume_l")),
      });
      overlay.remove();
      showToast(t("pl_saved"));
      onSaved?.();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      btn.disabled = false;
    }
  });
}

export async function openPotentialHistory(customerId) {
  const overlay = openInfoPopup(`<h2>${escapeHtml(t("pl_history"))}</h2><p class="loading-state" role="status">${escapeHtml(t("loading"))}</p>`);
  const body = overlay.querySelector(".info-popup-body");
  try {
    const rows = await api.getPotentialHistory(customerId);
    body.innerHTML = `<h2>${escapeHtml(t("pl_history"))}</h2>${
      rows.length
        ? rows
            .map((h) => {
              const head =
                h.kind === "counterfeit_set" ? t("pl_history_flag_set") : h.kind === "counterfeit_resolved" ? t("pl_history_flag_resolved") : `${h.old_level ? t(`pl_level_${h.old_level}`) : t("pl_level_0")} → ${t(`pl_level_${h.new_level}`)}`;
              const why = (h.reasons ?? []).map((r) => (r === "other" && h.reason_other ? `${t("pl_reason_other")}${labelColon()}${h.reason_other}` : t(`pl_reason_${r}`))).join(", ");
              return `<div class="pl-hist"><div class="pl-hist-date">${escapeHtml(formatDateTime(h.changed_at))}${h.changed_by_name ? ` · ${escapeHtml(h.changed_by_name)}` : ""}</div><strong>${escapeHtml(head)}</strong>${why ? `<div class="muted">${escapeHtml(t("pl_reason_line"))}${labelColon()}${escapeHtml(why)}</div>` : ""}${h.note ? `<div class="muted">${escapeHtml(h.note)}</div>` : ""}</div>`;
            })
            .join("")
        : `<p class="muted">${escapeHtml(t("pl_history_empty"))}</p>`
    }`;
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

// ---- the card on the customer page ------------------------------------------------------------------------------------------------------
// Vaghinak - Sales Expert (owner, 2026-11-15, improvement #10): at a visit, a potential level that was never set or is older than this many
// days is asked again ("still the same?"), so the funnel's stage 1 and the weekly steps work on fresh levels.
export const POTENTIAL_FRESH_DAYS = 60;
export function potentialAge(customer, now = Date.now()) {
  const at = customer.potential_updated_at ? new Date(customer.potential_updated_at).getTime() : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 86400000)) : null;
}
// The level must be asked at this visit: never set, or set POTENTIAL_FRESH_DAYS+ days ago (or with no date).
export function potentialNeedsCheck(customer) {
  const level = Number(customer.potential_level) || 0;
  const age = potentialAge(customer);
  return !(level && age !== null && age < POTENTIAL_FRESH_DAYS);
}
function freshPromptHtml(customer) {
  const level = Number(customer.potential_level) || 0;
  const age = potentialAge(customer);
  if (!potentialNeedsCheck(customer)) return "";
  // "the same" re-saves the level with its reasons; without reasons (older records) the sheet opens instead
  const canConfirm = level > 0 && customer.potential_reasons?.length > 0;
  const text = !level
    ? t("pl_fresh_never")
    : (age === null ? t("pl_fresh_undated") : t("pl_fresh_old").replace("{n}", age)).replace("{level}", t(`pl_level_${level}`));
  return `<div class="pl-fresh" role="status">
      <p class="pl-fresh-text">${escapeHtml(text)}</p>
      <div class="pl-fresh-actions">
        ${canConfirm ? `<button type="button" class="btn btn-primary" data-pl-same>${escapeHtml(t("pl_fresh_same"))}</button>` : ""}
        <button type="button" class="btn ${canConfirm ? "" : "btn-primary"}" data-pl-fresh-edit>${escapeHtml(t(level ? "pl_change" : "pl_fresh_assess"))}</button>
      </div>
    </div>`;
}

// The combined «Պոտենցիալ» card (owner, 2026-11-17): a prospect's level (No / Low / Real / High) on top, the counterfeit flag, and for every
// customer the person may read the folded "Volume potential" part (volumePotential.js: workshop, services, litres per product line).
// `askFresh` = at a check-in: the level's "still the same?" prompt and the volume part's optional "Update potential" chip.
// `compact` = the check-in (owner, 2026-12-13: the visit outcome comes first, the potential is one compact row after it): chips instead of the
// card, each one tap from its sheet; the full card (reasons, history, the volume lines) opens under them with the "more" button.
export function renderPotentialCard(slot, customer, { reload, askFresh = false, compact = false } = {}) {
  const isPotential = customer.customer_tier === "potential";
  const flagged = Boolean(customer.counterfeit_flag);
  const canEdit = canManagePotential(customer);
  // the volume part is read and saved by the same people as the level (server: the same rule)
  const showVolume = canEdit && customer.customer_tier !== "competitor";
  if (!slot || (!isPotential && !flagged && !showVolume)) {
    if (slot) slot.innerHTML = "";
    return;
  }
  if (compact) return renderPotentialCompact(slot, customer, { reload, askFresh, isPotential, flagged, canEdit, showVolume });
  const lines = [];
  if (customer.potential_reasons?.length) lines.push(`${escapeHtml(t("pl_reason_line"))}${labelColon()}${escapeHtml(reasonsText(customer))}`);
  if (customer.next_followup_date) lines.push(`${escapeHtml(t("pl_followup"))}${labelColon()}${escapeHtml(formatDateDMY(String(customer.next_followup_date).slice(0, 10)))}`);
  // the monthly volume is shown by the volume part when it is there (one number, not twice)
  if (customer.expected_volume_l && !showVolume) lines.push(`${escapeHtml(t("pl_volume"))}${labelColon()}${escapeHtml(Number(customer.expected_volume_l).toLocaleString("en-US"))}`);
  slot.innerHTML = `
    <div class="card pl-card">
      <div class="pl-card-head"><span class="progress-label">${escapeHtml(t("pl_title"))}</span>${isPotential ? potentialChipHtml(customer.potential_level) : ""}
        ${isPotential && canEdit ? `<button type="button" class="icon-btn pl-edit-btn" data-pl-edit aria-label="${escapeHtml(t("pl_change"))}" title="${escapeHtml(t("pl_change"))}">${icons.pencil}</button>` : ""}</div>
      ${
        isPotential
          ? `${askFresh && canEdit ? freshPromptHtml(customer) : ""}
            ${lines.map((l) => `<div class="pl-line">${l}</div>`).join("")}
            <button type="button" class="pl-link" data-pl-history>${escapeHtml(t("pl_history"))}</button>`
          : ""
      }
      ${showVolume ? volumeSectionHtml(customer, { checkin: askFresh }) : ""}
      ${
        flagged
          ? `<p class="pl-warn-banner" role="alert">${escapeHtml(t("pl_counterfeit_warning"))}</p>
             ${canResolveCounterfeit() ? `<button type="button" class="btn btn-block" data-pl-resolve>${escapeHtml(t("pl_counterfeit_resolve"))}</button>` : ""}`
          : customer.counterfeit_resolved_at
            ? `<p class="muted pl-resolved">${escapeHtml(t("pl_counterfeit_resolved_on").replace("{date}", formatDateTime(customer.counterfeit_resolved_at)))}</p>`
            : ""
      }
    </div>`;
  slot.querySelector("[data-pl-edit]")?.addEventListener("click", () => openPotentialSheet(customer, reload));
  if (showVolume) wireVolumeSection(slot, customer, { reload });
  slot.querySelector("[data-pl-fresh-edit]")?.addEventListener("click", () => openPotentialSheet(customer, reload));
  slot.querySelector("[data-pl-same]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api.setCustomerPotential(customer.id, {
        level: customer.potential_level,
        reasons: customer.potential_reasons,
        reason_other: customer.potential_reason_other || "",
      });
      showToast(t("pl_fresh_saved"));
      await reload?.();
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
    }
  });
  slot.querySelector("[data-pl-history]")?.addEventListener("click", () => openPotentialHistory(customer.id));
  slot.querySelector("[data-pl-resolve]")?.addEventListener("click", () => openResolveSheet(customer, reload));
}

// customers whose "more" is open: it stays open when the chips are drawn again after a save
const compactOpenFor = new Set();
function renderPotentialCompact(slot, customer, { reload, askFresh, isPotential, flagged, canEdit, showVolume }) {
  const level = Number(customer.potential_level) || 0;
  // the same rule as the card's "still the same?" prompt: a level never set or 60+ days old is asked at this visit
  const ask = isPotential && canEdit && askFresh && potentialNeedsCheck(customer);
  const canConfirm = ask && level > 0 && customer.potential_reasons?.length > 0;
  const askText = !ask ? "" : !level ? t("pl_fresh_never") : (potentialAge(customer) === null ? t("pl_fresh_undated") : t("pl_fresh_old").replace("{n}", potentialAge(customer))).replace("{level}", t(`pl_level_${level}`));
  const due = (label) => `<span class="pl-compact-due"><span class="pl-compact-due-mark" aria-hidden="true">!</span>${escapeHtml(label)}</span>`;
  const levelChip = `<span class="pl-compact-k">${escapeHtml(t("pl_title"))}</span>${potentialChipHtml(level)}${ask ? due(t(level ? "pl_compact_recheck" : "pl_fresh_assess")) : ""}`;
  const volStale = showVolume && askFresh && volumeIsStale(customer);
  const volValue = customer.expected_volume_l != null ? `${Number(customer.expected_volume_l).toLocaleString("en-US")} ${t("vp_l_month")}` : t("vp_not_filled");
  const volChip = `<span class="pl-compact-k">${escapeHtml(t("vp_compact"))}</span><span class="pl-compact-v">${escapeHtml(volValue)}</span>${volStale ? due(t("vp_stale")) : ""}`;
  slot.innerHTML = `
    <div class="pl-compact" data-pl-compact>
      ${
        isPotential
          ? canEdit
            ? `<button type="button" class="pl-compact-chip${ask ? " pl-compact-ask" : ""}" data-pl-open ${ask ? `title="${escapeHtml(askText)}"` : ""}>${levelChip}${ask ? `<span class="visually-hidden">${escapeHtml(askText)}</span>` : ""}</button>`
            : `<span class="pl-compact-chip pl-compact-static">${levelChip}</span>`
          : ""
      }
      ${canConfirm ? `<button type="button" class="pl-compact-chip pl-compact-same" data-pl-same>${icons.checkCircle}<span>${escapeHtml(t("pl_fresh_same"))}</span></button>` : ""}
      ${showVolume ? `<button type="button" class="pl-compact-chip${volStale ? " pl-compact-ask" : ""}" data-vp-open>${volChip}</button>` : ""}
      <button type="button" class="pl-compact-more" data-pl-more aria-expanded="false" aria-label="${escapeHtml(t("pl_compact_more"))}" title="${escapeHtml(t("pl_compact_more"))}"><span class="pl-compact-chev" aria-hidden="true"></span></button>
      ${flagged ? `<p class="pl-warn-banner pl-compact-flag" role="alert">${escapeHtml(t("pl_counterfeit_warning"))}</p>` : ""}
      <div class="pl-compact-details" hidden></div>
    </div>`;
  slot.querySelector("[data-pl-open]")?.addEventListener("click", () => openPotentialSheet(customer, reload));
  slot.querySelector("[data-vp-open]")?.addEventListener("click", () => openVolumePotentialSheet(customer, { onSaved: reload }));
  slot.querySelector("[data-pl-same]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api.setCustomerPotential(customer.id, { level: customer.potential_level, reasons: customer.potential_reasons, reason_other: customer.potential_reason_other || "" });
      showToast(t("pl_fresh_saved"));
      await reload?.();
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
    }
  });
  // "more": the whole card (reasons, follow-up, history, the volume lines, the counterfeit resolve) under the chips, drawn on first open
  const more = slot.querySelector("[data-pl-more]");
  const details = slot.querySelector(".pl-compact-details");
  const flag = slot.querySelector(".pl-compact-flag");
  const setOpen = (open) => {
    more.setAttribute("aria-expanded", String(open));
    details.hidden = !open;
    // the open card carries the counterfeit warning (with its resolve button): one warning on screen, not two
    if (flag) flag.hidden = open;
    if (open) compactOpenFor.add(customer.id);
    else compactOpenFor.delete(customer.id);
    if (open && !details.firstChild) renderPotentialCard(details, customer, { reload });
  };
  more.addEventListener("click", () => setOpen(more.getAttribute("aria-expanded") !== "true"));
  // still open after a save redraws the chips (reload)
  if (compactOpenFor.has(customer.id)) setOpen(true);
}

function openResolveSheet(customer, onDone) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${escapeHtml(t("pl_counterfeit_resolve"))}</h2>
      <p class="muted">${escapeHtml(customer.name)}</p>
      <form id="pl-resolve-form">
        <label>${escapeHtml(t("pl_counterfeit_comment"))}<input name="comment" maxlength="500" /></label>
        <p class="form-error" id="pl-resolve-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="pl-resolve-cancel">${escapeHtml(t("cancel"))}</button>
          <button type="submit" class="btn btn-primary">${escapeHtml(t("pl_counterfeit_resolve"))}</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  overlay.querySelector("#pl-resolve-cancel").addEventListener("click", () => overlay.remove());
  overlay.querySelector("#pl-resolve-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api.resolveCounterfeit(customer.id, { comment: new FormData(e.target).get("comment") || null });
      overlay.remove();
      showToast(t("pl_saved"));
      onDone?.();
    } catch (err) {
      const el = overlay.querySelector("#pl-resolve-error");
      el.textContent = err.message;
      el.hidden = false;
      btn.disabled = false;
    }
  });
}
