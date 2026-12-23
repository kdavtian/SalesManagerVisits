// One rep per channel (owner, 2026-12-22; plan D1a): a 409 one_rep_per_channel lists the periods in the way (taken: row id, name, dates,
// left). Each gets a way out next to it: end it the day before the new start (one tap), or remove it when it only starts on or after that
// day (two taps) -- whoever manages Staff, through the usual Staff row change (logged in the person's History). Then the first button is
// tapped again. Shared by Staff (a person's "Channels & clients") and the "Channels & reps" screen (plan D1b).
import { api } from "../api.js";
import { t } from "../i18n.js";
import { escapeHtml, formatDayMonth } from "../util.js";
import { state } from "../state.js";
import { endsBlockingChannelRow } from "../shared/roles.js";
import { fill, ymdDate } from "./staffShared.js";

const ymdBefore = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const blockDay = (d) => formatDayMonth(ymdDate(d), { year: true });
export function blockersHtml(taken, from) {
  const end = ymdBefore(from);
  const may = endsBlockingChannelRow(state.user?.role);
  return `<div class="st-ch-block"><p class="st-small">${escapeHtml(t("st_ch_err_one_rep_per_channel"))}</p>
    ${taken.map((r) => `<div class="st-ch-block-row">
      <span class="st-small"><strong>${escapeHtml(r.name ?? "")}</strong>${r.inactive ? ` <small class="muted">${escapeHtml(t("st_inactive"))}</small>` : ""}
        <small class="muted">${escapeHtml(r.to_date ? fill("st_channel_dates", { a: blockDay(r.from_date), b: blockDay(r.to_date) }) : fill("st_channel_since", { a: blockDay(r.from_date) }))}</small></span>
      ${!may || !r.id ? "" : r.from_date <= end
        ? `<button type="button" class="btn btn-sm" data-block-end="${r.id}" data-to="${end}">${escapeHtml(fill("st_ch_block_end", { a: blockDay(end) }))}</button>`
        : `<button type="button" class="btn btn-sm" data-block-del="${r.id}">${escapeHtml(t("st_ch_block_remove"))}</button>`}
      <p class="form-error st-small" hidden></p>
    </div>`).join("")}
    ${may ? "" : `<p class="muted st-small">${escapeHtml(t("st_ch_block_ask"))}</p>`}</div>`;
}
// the buttons of blockersHtml inside `box`
export function wireBlockers(box) {
  box.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-block-end], [data-block-del]");
    if (!btn || btn.disabled) return;
    const errEl = btn.parentElement.querySelector(".form-error");
    errEl.hidden = true;
    if (btn.dataset.blockDel && !btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = t("st_channel_remove_confirm");
      return;
    }
    btn.disabled = true;
    try {
      if (btn.dataset.blockEnd) await api.endStaffAssignment(btn.dataset.blockEnd, btn.dataset.to);
      else await api.removeStaffAssignment(btn.dataset.blockDel);
      btn.outerHTML = `<span class="st-small">✓ ${escapeHtml(t("st_ch_block_done"))}</span>`;
    } catch (err) {
      btn.disabled = false;
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });
}
