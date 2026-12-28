// The opening stock on the stock count's Month tab (plan step X4, owner decisions 2026-12-26): for admin, CEO and the accountant
// (roles.js canApplyStockCount), every product of the opening month's count with the app's stock it was counted against, the difference
// in pieces and money, "recount needed" and "applied"; "Apply to stock" (the ticked products or every ready one) after a confirm that
// shows the total value difference. The counter never sees this (he counts blind). Rules: server/src/orders/stockBaseline.js.
// Renders only inside the container it is given.
import { api } from "../api.js";
import { t } from "../i18n.js";
import { getLang } from "../i18n.js";
import { activateDialog, escapeHtml, groupDigits, monthLong, monthShort } from "../util.js";

const fill = (key, vars) => Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), t(key));
const signed = (n) => (n > 0 ? `+${groupDigits(n)}` : n < 0 ? `−${groupDigits(-n)}` : "0");
const shortDate = (day) => (day ? `${day.slice(8, 10)}.${day.slice(5, 7)}` : "");
const monthName = (month) => `${monthShort(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1))} ${month.slice(0, 4)}`;

// the month after `month` ("YYYY-MM-01") written out, for "Counted in February" (Armenian mid-sentence: lower case)
const nextMonthName = (month) => {
  const name = monthLong(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1));
  return getLang() === "hy" ? name.toLowerCase() : name;
};

// the carry-over (server stockCount.js, owner 2026-12-28): first counted in the next month's first 7 days, or not counted at all
function carryBadge(i, month) {
  if (!i.counted) return i.count_by
    ? `<span class="badge badge-warning">${escapeHtml(fill("sco_count_by", { d: shortDate(i.count_by) }))}</span>`
    : `<span class="badge">${t("sco_not_counted")}</span>`;
  return i.counted_next_month ? `<span class="badge badge-info">${escapeHtml(fill("sco_counted_in", { m: nextMonthName(month) }))}</span>` : "";
}

function stateBadge(i) {
  if (!i.counted) return "";
  if (i.applied_at) return `<span class="badge badge-success">${t("sco_applied")}</span>`;
  if (i.recount_needed) return `<span class="badge badge-warning">${t("sco_recount")}</span>`;
  if (i.changed_after_count) return `<span class="badge badge-warning">${t("sco_changed")}</span>`;
  if (!i.day_closed) return `<span class="badge">${t("sco_day_open")}</span>`;
  return "";
}

function rowHtml(i, picked, month) {
  const sub = [i.brand, i.size].filter(Boolean).map(escapeHtml).join(" · ");
  if (!i.counted) {
    return `
    <li class="sc-row sco-row is-locked is-not-counted" data-id="${i.product_id}">
      <span class="sco-pick" aria-hidden="true"></span>
      <div class="sc-name">
        <strong>${escapeHtml(i.name)}</strong>
        <span class="muted">${sub}</span>
        <span class="sc-chips">${carryBadge(i, month)}</span>
      </div>
      <div class="sc-month-diff sco-nums"><span class="sc-excel">${t("stock_count_counted")} –</span></div>
    </li>`;
  }
  const cls = i.diff_qty === 0 ? "sc-diff-ok" : "sc-diff-bad";
  const amd = i.diff_amd == null ? `<span class="sc-excel">${t("sco_no_cost")}</span>` : `<span class="sc-diff ${cls}">${signed(i.diff_amd)} ${t("amd")}</span>`;
  return `
    <li class="sc-row sco-row${i.eligible ? "" : " is-locked"}" data-id="${i.product_id}">
      <label class="sco-pick">
        <input type="checkbox" data-sco-pick="${i.product_id}" ${i.eligible ? "" : "disabled"} ${picked ? "checked" : ""} aria-label="${escapeHtml(fill("sco_pick_for", { name: i.name }))}">
      </label>
      <div class="sc-name">
        <strong>${escapeHtml(i.name)}</strong>
        <span class="muted">${sub}${i.counted_day ? ` · ${shortDate(i.counted_day)}` : ""}${i.applied_by_name ? ` · ${escapeHtml(i.applied_by_name)}` : ""}</span>
        <span class="sc-chips">${carryBadge(i, month)}${stateBadge(i)}</span>
      </div>
      <div class="sc-month-diff sco-nums">
        <span class="sc-excel">${t("stock_count_excel")} ${i.expected_qty ?? "–"} · ${t("stock_count_counted")} ${i.counted_qty}</span>
        <span class="sc-diff ${cls}">${signed(i.diff_qty)} ${t("sco_pcs")}</span>
        ${amd}
      </div>
    </li>`;
}

/** Paints the opening list into `container`; returns nothing. Reloads itself after an apply. */
export async function renderStockOpening(container) {
  // painted again on every visit of the Month tab: the previous paint's listeners go first (Codex review: Month -> Day -> Month added a
  // second click handler, one tap opened two confirms and sent two requests)
  container.__scoAbort?.abort();
  const listeners = new AbortController();
  container.__scoAbort = listeners;
  const on = { signal: listeners.signal };
  let busy = false; // a confirm is open or the request is on its way: a second tap does nothing
  const picked = new Set();
  let data = null;
  container.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;

  const paint = () => {
    const ready = data.items.filter((i) => i.eligible);
    for (const id of [...picked]) if (!ready.some((i) => i.product_id === id)) picked.delete(id);
    const tot = data.totals;
    container.innerHTML = `
      <section class="sco" aria-labelledby="sco-title">
        <h2 class="section-title" id="sco-title">${escapeHtml(fill("sco_title", { m: monthName(data.month) }))}</h2>
        <p class="muted sco-hint">${escapeHtml(data.can_apply ? fill("sco_hint", { pcs: data.recount_pcs, amd: groupDigits(data.recount_amd) }) : data.refusal_code === "excel_live" ? t("sco_excel_live") : t("sco_not_opening"))}</p>
        <p class="sco-totals">${escapeHtml(fill("sco_totals", { counted: tot.counted, planned: data.planned, applied: tot.applied, recount: tot.recount, ready: tot.eligible }))}${tot.counted_next_month ? ` · ${escapeHtml(fill("sco_totals_next", { m: nextMonthName(data.month), n: tot.counted_next_month }))}` : ""}${tot.not_counted ? ` · ${escapeHtml(fill("sco_totals_not_counted", { n: tot.not_counted }))}` : ""}</p>
        <p class="form-error" id="sco-error" role="alert" hidden></p>
        ${data.items.length ? `<ul class="sc-list sco-list">${data.items.map((i) => rowHtml(i, picked.has(i.product_id), data.month)).join("")}</ul>` : `<p class="empty-state">${t("sco_none")}</p>`}
        ${data.can_apply && ready.length ? `
          <div class="sco-actions">
            <button type="button" class="btn" id="sco-apply-picked" ${picked.size ? "" : "disabled"}>${escapeHtml(fill("sco_apply_picked", { n: picked.size }))}</button>
            <button type="button" class="btn btn-primary" id="sco-apply-all">${escapeHtml(fill("sco_apply_all", { n: ready.length }))}</button>
          </div>` : ""}
      </section>`;
  };

  const load = async () => {
    try {
      const fresh = await api.getStockOpening();
      if (listeners.signal.aborted) return; // painted again meanwhile: that paint owns the container
      data = fresh;
      paint();
    } catch (err) {
      container.innerHTML = `<p class="form-error" role="alert">${escapeHtml(err.message)}</p>`;
    }
  };

  // the confirm: how many products, the pieces and the money the stock moves by; resolves true / false
  const confirmApply = (items) =>
    new Promise((resolve) => {
      const pcs = items.reduce((n, i) => n + i.diff_qty, 0);
      const amd = items.reduce((n, i) => n + (i.diff_amd ?? 0), 0);
      const noCost = items.filter((i) => i.diff_amd == null).length;
      const overlay = document.createElement("div");
      overlay.className = "sheet-overlay";
      overlay.innerHTML = `
        <div class="sheet sco-sheet" role="dialog" aria-modal="true" aria-labelledby="sco-confirm-title">
          <h2 id="sco-confirm-title">${escapeHtml(items.length === 1 ? t("sco_confirm_title_one") : fill("sco_confirm_title", { n: items.length }))}</h2>
          <p class="sco-confirm-total"><span>${t("sco_total_pcs")}</span> <strong class="text-amount">${signed(pcs)}</strong></p>
          <p class="sco-confirm-total"><span>${t("sco_total_amd")}</span> <strong class="text-amount">${signed(amd)} ${t("amd")}</strong></p>
          ${noCost ? `<p class="muted">${escapeHtml(noCost === 1 ? t("sco_confirm_no_cost_one") : fill("sco_confirm_no_cost", { n: noCost }))}</p>` : ""}
          <p>${escapeHtml(t("sco_confirm_text"))}</p>
          <div class="sheet-actions">
            <button type="button" class="btn" data-act="no">${t("cancel")}</button>
            <button type="button" class="btn btn-primary" data-act="yes">${t("sco_apply_btn")}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      const done = (v) => {
        overlay.remove();
        resolve(v);
      };
      activateDialog(overlay, { onEscape: () => done(false) });
      overlay.addEventListener("click", (e) => {
        const act = e.target.closest("[data-act]")?.dataset.act;
        if (act) done(act === "yes");
        else if (e.target === overlay) done(false);
      });
    });

  const apply = async (ids) => {
    const items = data.items.filter((i) => i.eligible && (!ids || ids.includes(i.product_id)));
    if (busy || !items.length) return;
    busy = true;
    try {
      if (!(await confirmApply(items))) return;
      await send(ids);
    } finally {
      busy = false;
    }
  };
  const send = async (ids) => {
    const errorEl = container.querySelector("#sco-error");
    for (const b of container.querySelectorAll(".sco-actions .btn")) b.disabled = true;
    try {
      const r = await api.applyStockOpening(data.month.slice(0, 7), ids);
      picked.clear();
      data = r.list;
      paint();
      window.dispatchEvent(new Event("warehouse-changed"));
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      for (const b of container.querySelectorAll(".sco-actions .btn")) b.disabled = false;
    }
  };

  container.addEventListener("change", (e) => {
    const box = e.target.closest("[data-sco-pick]");
    if (!box) return;
    const id = Number(box.dataset.scoPick);
    if (box.checked) picked.add(id);
    else picked.delete(id);
    const btn = container.querySelector("#sco-apply-picked");
    if (btn) {
      btn.disabled = !picked.size;
      btn.textContent = fill("sco_apply_picked", { n: picked.size });
    }
  }, on);
  container.addEventListener("click", (e) => {
    if (e.target.closest("#sco-apply-all")) apply(null);
    else if (e.target.closest("#sco-apply-picked") && picked.size) apply([...picked]);
  }, on);
  await load();
}
