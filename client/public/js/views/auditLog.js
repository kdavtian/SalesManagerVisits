// The audit library (owner, 2026-12-28; admin and CEO): who did what, when, from what to what, in the whole app. Opened from Settings >
// Administration, read only when opened (server/src/system/auditLibrary.js). A line opens in place: before and after, the note, the record.
import { api } from "../api.js";
import { hasText, t } from "../i18n.js";
import { escapeHtml, formatAmd, showToast, downloadFromUrl, yerevanToday } from "../util.js";
import { groupByDay } from "../handoverSheet.js";
import { refreshOnPull } from "../pullRefresh.js";

const AREAS = ["", "money", "orders", "customers", "products", "team", "security", "settings", "files", "other"];
// where a line's record opens; the others are only named
const LINKS = { payment: (id) => `#/payments/${id}`, handover: (id) => `#/cash-handoffs/${id}`, order: (id) => `#/orders?open=${id}`, customer: (id) => `#/customers/${id}`, product: (id) => `#/product/${id}` };
const words = (key, raw) => (hasText(key) ? t(key) : String(raw ?? "").replace(/_/g, " "));
const clock = (iso) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Yerevan", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

const STATUS_KEYS = { payment: "payment_status_", order: "order_status_" };
function valueText(key, v, entity) {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return t(v ? "aud_yes" : "aud_no");
  if (key === "status" && STATUS_KEYS[entity] && hasText(STATUS_KEYS[entity] + v)) return t(STATUS_KEYS[entity] + v);
  if (/amd$|^amount|limit|price/.test(key) && Number.isFinite(Number(v))) return formatAmd(Number(v));
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
const changedKeys = (r) => [...new Set([...Object.keys(r.before ?? {}), ...Object.keys(r.after ?? {})])].filter((k) => JSON.stringify(r.before?.[k] ?? null) !== JSON.stringify(r.after?.[k] ?? null));
/** What changed, key by key: only the keys that differ when both sides are there. */
function diffHtml(r) {
  const keys = changedKeys(r);
  if (!keys.length) return "";
  return `<dl class="aud-diff">${keys
    .slice(0, 60)
    .map((k) => `<dt>${escapeHtml(words(`aud_f_${k}`, k))}</dt><dd>${r.before ? `<span class="aud-was">${escapeHtml(valueText(k, r.before[k], r.entity))}</span>` : ""}${r.before && r.after ? " → " : ""}${r.after ? `<strong>${escapeHtml(valueText(k, r.after[k], r.entity))}</strong>` : ""}</dd>`)
    .join("")}</dl>`;
}
/** The short change in the line itself: a status, a single value. */
function shortChange(r) {
  if (!r.before || !r.after) return "";
  const keys = changedKeys(r);
  if (keys.length !== 1) return "";
  const k = keys[0];
  const [a, b] = [valueText(k, r.before[k], r.entity), valueText(k, r.after[k], r.entity)];
  return a.length + b.length < 60 ? `${escapeHtml(a)} → ${escapeHtml(b)}` : "";
}

export function renderAuditLog(root, navigate) {
  const f = { area: "", user_id: "", from: "", to: "", q: "", automatic: false };
  let rows = [];
  let next = null;
  let seq = 0;
  let wait = null;
  root.innerHTML = `
    <div class="detail-view aud-view">
      <div class="detail-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg></button>
        <div class="detail-header-title"><h1>${t("aud_title")}</h1></div>
        <button type="button" class="btn aud-export" id="aud-export">Excel</button>
      </div>
      <div class="order-status-filter-row" id="aud-areas" role="group" aria-label="${t("aud_area")}">${AREAS.map((a) => `<button type="button" class="map-filter-chip${a ? "" : " chip-active"}" data-area="${a}" aria-pressed="${!a}">${t(a ? `aud_a_${a}` : "filter_all")}</button>`).join("")}</div>
      <div class="aud-filters">
        <input type="search" id="aud-q" placeholder="${t("aud_search")}" aria-label="${t("aud_search")}" autocomplete="off" />
        <select id="aud-user" aria-label="${t("aud_who")}"><option value="">${t("aud_everybody")}</option></select>
        <label>${t("date_from")}<input type="date" id="aud-from" /></label>
        <label>${t("date_to")}<input type="date" id="aud-to" /></label>
        <label class="aud-auto"><input type="checkbox" id="aud-auto" /> ${t("aud_automatic")}</label>
      </div>
      <div id="aud-list" class="aud-list"><p class="loading-state" role="status">${t("loading")}</p></div>
    </div>`;
  const $ = (id) => root.querySelector(id);
  const listEl = $("#aud-list");
  $("#back-btn").addEventListener("click", () => navigate.goBack("#/settings"));

  const params = () => Object.fromEntries(Object.entries({ ...f, automatic: f.automatic ? "1" : "" }).filter(([, v]) => v));
  function lineHtml(r, i) {
    const what = [words(`aud_e_${r.entity}`, r.entity), r.label || (r.entity_id ? `№ ${r.entity_id}` : "")].filter(Boolean).map(escapeHtml).join(" · ");
    const change = shortChange(r);
    return `<li class="aud-line">
      <button type="button" class="aud-row" data-line="${i}" aria-expanded="false">
        <span class="aud-time">${clock(r.at)}</span>
        <span class="aud-main"><strong>${escapeHtml(r.user_name ?? t("aud_nobody"))}</strong> · ${escapeHtml(words(`aud_do_${r.action}`, r.action))}<span class="aud-what">${what}</span>${change ? `<span class="aud-change">${change}</span>` : ""}</span>
        ${r.amount_amd === null ? "" : `<span class="aud-amd text-amount">${formatAmd(r.amount_amd)}</span>`}
      </button>
      <div class="aud-more" hidden></div>
    </li>`;
  }
  function paint() {
    if (!rows.length) {
      listEl.innerHTML = `<p class="empty-state">${t("aud_empty")}</p>`;
      return;
    }
    const at = new Map(rows.map((r, i) => [r, i]));
    listEl.innerHTML =
      groupByDay(rows, (r) => r.at)
        .map((d) => `<h2 class="aud-day">${escapeHtml(d.label)}</h2><ul class="card aud-card">${d.rows.map((r) => lineHtml(r, at.get(r))).join("")}</ul>`)
        .join("") + (next ? `<button type="button" class="btn btn-block" id="aud-more">${t("load_more")}</button>` : "");
    listEl.querySelectorAll("[data-line]").forEach((b) => b.addEventListener("click", () => toggle(b)));
    $("#aud-more")?.addEventListener("click", (e) => {
      e.currentTarget.disabled = true;
      load({ more: true });
    });
  }
  function toggle(btn) {
    const r = rows[Number(btn.dataset.line)];
    const box = btn.nextElementSibling;
    const open = box.hidden;
    btn.setAttribute("aria-expanded", String(open));
    box.hidden = !open;
    if (!open || box.innerHTML) return;
    const link = LINKS[r.entity] && r.entity_id && !r.gone && r.action !== "delete" ? LINKS[r.entity](r.entity_id) : null;
    box.innerHTML = `${diffHtml(r)}${r.note ? `<p class="aud-note">${escapeHtml(r.note)}</p>` : ""}<p class="muted aud-ref">${escapeHtml(words(`aud_a_${r.area}`, r.area))}${r.entity_id ? ` · № ${escapeHtml(r.entity_id)}` : ""}</p>${link ? `<button type="button" class="link-btn" data-open>${t("aud_open")}</button>` : ""}`;
    box.querySelector("[data-open]")?.addEventListener("click", () => navigate(link));
  }
  async function load({ more = false } = {}) {
    const mine = ++seq;
    if (!more) listEl.setAttribute("aria-busy", "true");
    try {
      const page = await api.getAudit({ ...params(), ...(more && next ? { cursor: JSON.stringify(next) } : {}) });
      if (mine !== seq || !listEl.isConnected) return;
      rows = more ? [...rows, ...page.rows] : page.rows;
      next = page.next;
      const y = window.scrollY;
      paint();
      if (more) window.scrollTo(0, y);
    } catch (err) {
      if (mine !== seq) return;
      if (more) {
        showToast(err.message);
        const b = $("#aud-more");
        if (b) b.disabled = false;
      } else listEl.innerHTML = `<p class="form-error" style="position:static;">${escapeHtml(err.message)}</p>`;
    } finally {
      if (mine === seq) listEl.removeAttribute("aria-busy");
    }
  }

  $("#aud-areas").querySelectorAll("[data-area]").forEach((b) =>
    b.addEventListener("click", () => {
      f.area = b.dataset.area;
      $("#aud-areas").querySelectorAll("[data-area]").forEach((x) => {
        x.classList.toggle("chip-active", x === b);
        x.setAttribute("aria-pressed", String(x === b));
      });
      load();
    })
  );
  $("#aud-q").addEventListener("input", (e) => {
    f.q = e.target.value.trim();
    clearTimeout(wait);
    wait = setTimeout(load, 350);
  });
  for (const [id, key] of [["#aud-user", "user_id"], ["#aud-from", "from"], ["#aud-to", "to"]]) $(id).addEventListener("change", (e) => ((f[key] = e.target.value), load()));
  $("#aud-auto").addEventListener("change", (e) => ((f.automatic = e.target.checked), load()));
  $("#aud-export").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await downloadFromUrl(`/api/audit/xlsx?${new URLSearchParams(params())}`, `audit-${yerevanToday()}.xlsx`);
    } catch (err) {
      showToast(err.message);
    }
    btn.disabled = false;
  });
  api.getAuditPeople().then(
    (people) => $("#aud-user")?.insertAdjacentHTML("beforeend", people.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")),
    () => {}
  );
  load();
  refreshOnPull(root.firstElementChild, () => load());
  return () => clearTimeout(wait);
}
