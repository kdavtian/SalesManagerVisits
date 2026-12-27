// Excel -> app sync status for management (owner, 2026-10-24): when the last sync ran, how old the Excel file the bot used is, the last problem, and
// a "Sync now" button that asks the bot to push the workbook it holds again. Used in Administration > System health (the full card) and on the
// admin / CEO Home (one line). A stale feed was invisible before: the app only knew when a sync RAN, not that the file behind it was 4 days old.
import { api } from "./api.js";
import { t } from "./i18n.js";
import { escapeHtml, formatDateDMY, formatDateTime, openInfoPopup, showToast } from "./util.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const badge = (ok) => `<span class="badge ${ok ? "badge-success" : "badge-danger"}">${t(ok ? "health_fresh" : "health_stale")}</span>`;

// "today" / "3 days old" from the age in hours
function fileAgeText(hours) {
  if (hours == null) return t("es_file_unknown");
  const days = Math.floor(hours / 24);
  return days < 1 ? t("es_file_today") : t("es_file_days").replace("{n}", days);
}

// true when something needs attention: no sync yet, the sync or the file is older than the limit, or the newest call failed
export function syncNeedsAttention(st) {
  if (st.excel_stopped) return false; // stopped on purpose (plan X1): the line is information, not a fault
  return Boolean(st.pause?.paused) || Boolean(st.guard?.refused_open) || !st.last_success || st.sync_stale || st.workbook_stale || Boolean(st.last_failure);
}

function row(label, value, extra = "") {
  return `<div class="health-row"><span class="health-label">${escapeHtml(label)}</span><span class="health-value">${value}${extra ? ` ${extra}` : ""}</span></div>`;
}

// The "big drop" guard (plan 0.5): each kind of sync (main Excel sync, Cashflow sheet) whose last file was refused because it had far fewer rows
// than the last good one. Admin / CEO can accept the change (one sync of each kind in the next 2 hours); an accepted one says until when.
function dropHtml(st) {
  const g = st.guard;
  if (!g?.refusals?.length) return "";
  return g.refusals
    .map((r) => {
      const what = t(r.endpoint === "/api/erp-sync/cashflow-ledger" ? "es_drop_ledger" : "es_drop_main");
      if (r.accepted) return `<div class="es-problem es-accepted">${escapeHtml(what)}: ${escapeHtml(t("es_accept_open").replace("{d}", formatDateTime(g.accept_until)).replace("{who}", g.accept_by_name || ""))}</div>`;
      return `<div class="es-problem"><strong>${t("es_drop_title")}</strong> ${escapeHtml(what)}. ${escapeHtml(t("es_drop_note"))}${
        st.can_pause ? `<button type="button" class="btn es-accept-btn" data-accept>${t("es_accept_btn")}</button>` : ""
      }</div>`;
    })
    .join("");
}

// (a big-drop refusal is shown once, by dropHtml in plain words, not again as the raw "Problem" line)
function cardHtml(st) {
  const last = st.last_success;
  const req = st.request;
  const lastReq =
    req && req.finished_at
      ? row(t("es_last_request"), escapeHtml(formatDateTime(req.finished_at)), `<span class="badge ${req.ok ? "badge-success" : "badge-danger"}">${t(req.ok ? "es_ok" : "es_failed")}</span>`) +
        (req.message ? `<p class="muted health-note">${escapeHtml(req.message)}</p>` : "")
      : "";
  // Excel stopped for good (plan X1): information, not a fault -- no fresh / stale badges, one line saying since when
  const stopped = st.excel_stopped;
  const ageBadge = (ok) => (stopped ? `<span class="badge">${t("xst_badge")}</span>` : badge(ok));
  return `
    <h3 class="health-title">${t("es_title")}<button type="button" class="settings-hint-icon" id="es-hint" aria-label="${t("more_info")}">!</button></h3>
    ${stopped ? `<p class="es-stopped">${escapeHtml(t("xst_stopped_on").replace("{d}", formatDateDMY(stopped.day)))}</p>` : ""}
    ${row(t("es_last_sync"), last ? escapeHtml(formatDateTime(last.at)) : t("es_never"), ageBadge(!st.sync_stale))}
    ${row(t("es_file"), last?.workbook_modified_at ? escapeHtml(formatDateDMY(last.workbook_modified_at)) : "—", `<span class="muted">${escapeHtml(fileAgeText(st.workbook_age_hours))}</span> ${st.workbook_age_hours == null ? "" : ageBadge(!st.workbook_stale)}`)}
    ${last?.warnings?.length ? row(t("es_skipped"), String(last.warnings.length)) : ""}
    ${st.last_failure && !(st.guard?.refused_open && /^Big drop/.test(st.last_failure.error ?? "")) ? `<div class="es-problem"><strong>${t("es_problem")}</strong> ${escapeHtml(formatDateTime(st.last_failure.at))}<br>${escapeHtml(st.last_failure.error ?? "")}</div>` : ""}
    ${dropHtml(st)}
    ${st.guard?.switched_off?.includes("/api/erp-sync/cashflow-ledger") ? row(t("es_drop_ledger"), `<span class="badge">${t("health_switched_off")}</span>`) : ""}
    ${lastReq}
    ${
      st.can_pause
        ? `<div class="es-pause-row">
            <span class="health-label">${t("es_pause_label")}${st.pause?.paused && st.pause.paused_at ? `<span class="muted es-pause-since">${escapeHtml(t("es_paused_since").replace("{d}", formatDateTime(st.pause.paused_at)).replace("{who}", st.pause.paused_by_name || ""))}</span>` : ""}</span>
            <button type="button" class="toggle-switch" id="es-pause" role="switch" aria-checked="${st.pause?.paused ? "true" : "false"}" aria-label="${t("es_pause_label")}"><span class="toggle-thumb"></span></button>
          </div>`
        : ""
    }
    ${st.pause?.paused ? `<div class="es-problem es-paused">${t("es_paused_note")}</div>` : ""}
    <p class="muted health-note" id="es-state" role="status" hidden></p>
    ${stopped ? `<p class="muted health-note">${escapeHtml(t("xst_sync_refused"))}</p>` : ""}
    <button type="button" class="btn btn-primary health-update-btn" id="es-sync-now" ${st.pause?.paused || stopped ? "disabled" : ""}>${t("es_sync_now")}</button>`;
}

// Fills `container` (a .card) and keeps itself current; returns nothing.
export async function renderErpSyncCard(container) {
  container.classList.add("health-card");
  container.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
  const paint = (st) => {
    container.innerHTML = cardHtml(st);
    container.querySelector("#es-hint").addEventListener("click", () => openInfoPopup(`<p>${t("es_hint")}</p>`));
    container.querySelector("#es-sync-now").addEventListener("click", () => syncNow(container, paint));
    // "Accept the next sync" after a big-drop refusal: asks once, then the card redraws from the server's answer
    container.querySelectorAll("[data-accept]").forEach((acceptBtn) => acceptBtn.addEventListener("click", async () => {
      if (!window.confirm(t("es_accept_confirm"))) return;
      acceptBtn.disabled = true;
      try {
        await api.acceptErpSyncDrop();
        paint(await api.getErpSyncStatus());
      } catch (err) {
        acceptBtn.disabled = false;
        showToast(err.message, { ms: 4000 });
      }
    }));
    // the pause switch (owner, 2026-11-07): one tap each way, the card redraws from the server's answer
    const pauseBtn = container.querySelector("#es-pause");
    pauseBtn?.addEventListener("click", async () => {
      pauseBtn.disabled = true;
      try {
        await api.setErpSyncPaused(pauseBtn.getAttribute("aria-checked") !== "true");
        paint(await api.getErpSyncStatus());
      } catch (err) {
        pauseBtn.disabled = false;
        showToast(err.message, { ms: 4000 });
      }
    });
  };
  try {
    paint(await api.getErpSyncStatus());
  } catch (err) {
    container.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

async function syncNow(container, paint) {
  const btn = container.querySelector("#es-sync-now");
  const state = container.querySelector("#es-state");
  const say = (text) => {
    state.textContent = text;
    state.hidden = !text;
  };
  btn.disabled = true;
  say(t("es_waiting"));
  try {
    const { id } = await api.requestErpSync();
    const started = Date.now();
    while (Date.now() - started < 100000) {
      await sleep(3000);
      if (!container.isConnected) return;
      const st = await api.getErpSyncStatus();
      const r = st.request;
      if (r && r.id === id) {
        if (r.finished_at) {
          showToast(t(r.ok ? "es_done_ok" : "es_done_fail").replace("{m}", r.message ?? ""), { ms: 5000 });
          paint(st);
          return;
        }
        if (r.picked_at) say(t("es_running"));
      }
    }
    say(t("es_timeout"));
  } catch (err) {
    say(err.message);
  }
  btn.disabled = false;
}

// One line for the admin's Home screen; taps through to System health (admin only, like the Sync now button).
export async function renderErpSyncHomeLine(slot, navigate) {
  let st;
  try {
    st = await api.getErpSyncStatus();
  } catch {
    return;
  }
  if (!slot.isConnected) return;
  const bad = syncNeedsAttention(st);
  const last = st.last_success;
  const text = st.excel_stopped
    ? t("xst_stopped_on").replace("{d}", formatDateDMY(st.excel_stopped.day))
    : last
    ? `${t("es_home_label")}: ${formatDateTime(last.at)}${last.workbook_modified_at ? ` · ${t("es_home_file").replace("{d}", formatDateDMY(last.workbook_modified_at))} (${fileAgeText(st.workbook_age_hours)})` : ""}`
    : `${t("es_home_label")}: ${t("es_never")}`;
  slot.innerHTML = `<button type="button" class="card es-home ${bad ? "es-home-bad" : ""}" aria-label="${escapeHtml(t("es_title"))}"><span class="es-home-dot" aria-hidden="true"></span><span class="es-home-text">${st.pause?.paused ? `${escapeHtml(t("es_paused_short"))} · ` : ""}${escapeHtml(text)}${st.last_failure ? ` · ${escapeHtml(t("es_failed"))}` : ""}</span><span class="chevron">&#8250;</span></button>`;
  slot.querySelector(".es-home").addEventListener("click", () => navigate("#/settings?section=system-health"));
}
