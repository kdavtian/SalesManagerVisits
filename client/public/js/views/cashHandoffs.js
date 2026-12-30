// Cash custody chain screen -- the hand-to-hand journey of the physical
// cash, layered on top of the Payments screen (see
// server/src/money/routes/cashHandoffs.js and migrations/059_cash_handoffs.sql).
//
// Two halves:
//   "Hand over"  -- what the signed-in user currently holds (or, for a
//                   director, what one of their reps is handing them), with
//                   the sum and a Submit-all button.
//   "To confirm" -- incoming handoffs awaiting this user's decision, each
//                   with its sum, to count the physical notes against
//                   before confirming.
import { moneyTabsHtml, wireMoneyTabs } from "../moneyPages.js";
import { api } from "../api.js";
import { escapeHtml, formatAmd, formatDateTime, formatDateDMY, activateDialog, customerNameLinkHtml, activateCustomerNameLinks, leaveSheetTo, bindAmdInput, downloadFromUrl, showToast } from "../util.js";
import { t } from "../i18n.js";
import { state } from "../state.js";
import { validHandoffRecipientRoles, offersHandoffOnBehalf, seesExcelBalance, setsExcelBalanceMode, decidesAnyHandoff, correctsCashHandoffs, confirmsOwnDeclaredHandoff } from "../shared/roles.js";
import { deskSelectChip } from "../deskTable.js";
import { openHandoverSheet, groupByDay, sumAmd } from "../handoverSheet.js";
import { showWhenReady } from "../firstPaint.js";
import { peekCache, refreshCache } from "../listCache.js";


const HANDOFF_STATUS_META = {
  pending: { key: "handoff_status_pending", cls: "badge-warning" },
  confirmed: { key: "handoff_status_confirmed", cls: "badge-success" },
  // "rejected" in the database = returned to its sender (owner, 2026-12-27)
  rejected: { key: "handoff_status_returned", cls: "badge-warning" },
};

function roleLabel(role) {
  return t(`role_${role}`) || role;
}

export async function renderCashHandoffs(root, navigate, focusHandoffId, { handover = false, old = false, change = 0 } = {}) {
  document.querySelectorAll(".sheet-overlay").forEach((el) => el.remove());

  const role = state.user.role;
  const canActForOthers = offersHandoffOnBehalf(role);
  const canSendOwn = validHandoffRecipientRoles(role).length > 0;

  root.innerHTML = `
    <div class="detail-view">
      <div class="detail-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <div class="detail-header-title"><h1>${t("payments_title")}</h1></div>
      </div>
      ${moneyTabsHtml("payments", "handovers")}

      <section id="handoff-incoming-section" hidden>
        <h2 class="list-group-heading">${t("handoff_pending_confirmations")}</h2>
        <div class="card-list" id="handoff-incoming"></div>
      </section>

      <section id="old-section" hidden>
        <h2 class="list-group-heading">${t("old_title")}</h2>
        <div id="old-handoffs"></div>
      </section>

      <section id="shortfalls-section" hidden>
        <h2 class="list-group-heading">${t("shortfall_title")}</h2>
        <div class="card-list" id="shortfalls"></div>
      </section>

      <section id="cash-sheets-section" hidden>
        <h2 class="list-group-heading">${t("cash_sheets_title")}</h2>
        <div class="card-list" id="cash-sheets"></div>
      </section>

      <section id="excel-balance-section" hidden>
        <h2 class="list-group-heading">${t("xb_title")}</h2>
        <div id="excel-balance"></div>
      </section>

      <section id="handoff-available-section" hidden>
        <h2 class="list-group-heading">${t("handoff_available_title")}</h2>
        <div id="handoff-available"></div>
      </section>

      <section>
        <h2 class="list-group-heading">${t("handoff_history_title")}</h2>
        <div class="card-list" id="handoff-history"><p class="loading-state" role="status">${t("loading")}</p></div>
      </section>
    </div>
  `;

  const container = root.querySelector(".detail-view");
  // Every part's answer, by name. The first time all of them come from the saved copy at once, only to be read (nothing on it can be tapped:
  // money is never handed over on an old list); the live answers then draw only what changed.
  const drawn = {};
  let saved = null; // the saved copies while they are being drawn
  const SAME = Symbol("the same as on screen");
  async function ask(name, fetcher) {
    if (saved) {
      if (!(name in saved)) throw new Error("no saved copy");
      return structuredClone(saved[name]);
    }
    const data = await fetcher();
    const same = firstRound && copyShown && JSON.stringify(drawn[name]) === JSON.stringify(data);
    drawn[name] = structuredClone(data);
    clearTimeout(keepTimer);
    if (state.user?.id === openedBy) keepTimer = setTimeout(() => state.user?.id === openedBy && refreshCache(COPY, async () => structuredClone(drawn), { force: true }).catch(() => {}), 300);
    return same ? SAME : data;
  }
  let firstRound = false;
  let copyShown = false;
  let keepTimer = null;
  const openedBy = state.user.id; // the copy is this person's, also when somebody else signs in on the phone meanwhile
  window.addEventListener("fv:cache-cleared", () => clearTimeout(keepTimer), { once: true });
  const COPY = "handoffs-page";
  container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/payments"));
  wireMoneyTabs(root, navigate);
  const incomingSection = container.querySelector("#handoff-incoming-section");
  const incomingEl = container.querySelector("#handoff-incoming");
  const availableSection = container.querySelector("#handoff-available-section");
  const availableEl = container.querySelector("#handoff-available");
  const historyEl = container.querySelector("#handoff-history");
  const sheetsSection = container.querySelector("#cash-sheets-section");
  const sheetsEl = container.querySelector("#cash-sheets");

  // Counting shortfalls (payments redesign, release 3; owner's answer 6): counted less than handed over -> on the sender's line until
  // the missing notes are paid in (the person who counted it, admin or CEO; never your own; with a note) or written off with a reason
  // (admin / CEO). A rep sees his own.
  const shortfallsSection = container.querySelector("#shortfalls-section");
  const shortfallsEl = container.querySelector("#shortfalls");
  async function loadShortfalls() {
    let data;
    try {
      data = await ask("shortfalls", () => api.getCashShortfalls());
    } catch {
      return;
    }
    if (data === SAME || !container.isConnected) return;
    shortfallsSection.hidden = !data.open.length && !data.closed.length;
    const when = (s) => formatDateDMY(s.confirmed_at || s.created_at);
    // per card (plan 0.15): never your own; paid in = the person who counted it or admin / CEO. An older server sends only the top-level flags.
    const canClose = (s) => (s.can_close ?? data.can_close) === true;
    const canWriteOff = (s) => (s.can_write_off ?? data.can_write_off) === true;
    const openHtml = data.open
      .map(
        (s) => `<div class="card shortfall-card" data-id="${s.id}">
          <div class="shortfall-main"><div><strong>${escapeHtml(s.user_name)}</strong>
            <div class="muted">${escapeHtml(t("shortfall_meta").replace("{date}", when(s)).replace("{name}", s.counted_by_name || ""))}${s.note ? ` · ${escapeHtml(s.note)}` : ""}</div></div>
            <span class="text-amount shortfall-amount">−${escapeHtml(formatAmd(s.amount_amd))}</span></div>
          ${
            canClose(s) || canWriteOff(s)
              ? `<div class="shortfall-actions">${canClose(s) ? `<button type="button" class="btn" data-sf="paid">${t("shortfall_paid_in")}</button>` : ""}${canWriteOff(s) ? `<button type="button" class="btn" data-sf="written_off">${t("shortfall_write_off")}</button>` : ""}</div>
                 <div class="shortfall-confirm" hidden><input class="shortfall-note" maxlength="300" autocomplete="off" /><button type="button" class="btn btn-primary" data-sf-save>${t("save")}</button></div>
                 <p class="form-error" hidden></p>`
              : ""
          }
        </div>`
      )
      .join("");
    const closedHtml = data.closed.length
      ? `<details class="shortfall-closed"><summary>${escapeHtml(t("shortfall_closed").replace("{n}", data.closed.length))}</summary>${data.closed
          .map((s) => `<div class="card shortfall-card shortfall-card-closed"><div class="shortfall-main"><div><strong>${escapeHtml(s.user_name)}</strong>
            <div class="muted">${escapeHtml(t(s.status === "paid" ? "shortfall_status_paid" : "shortfall_status_written_off"))} · ${escapeHtml(formatDateDMY(s.closed_at))}${s.closed_by_name ? ` · ${escapeHtml(s.closed_by_name)}` : ""}${s.close_note ? ` · ${escapeHtml(s.close_note)}` : ""}</div></div>
            <span class="text-amount">${escapeHtml(formatAmd(s.amount_amd))}</span></div></div>`)
          .join("")}</details>`
      : "";
    shortfallsEl.innerHTML = openHtml + closedHtml;
  }
  // Paid in / Write off: one tap opens the note field (a write-off needs the reason), Save closes it -- no "are you sure?" dialog.
  shortfallsEl.addEventListener("click", async (e) => {
    const card = e.target.closest(".shortfall-card[data-id]");
    if (!card) return;
    const confirmBox = card.querySelector(".shortfall-confirm");
    const errEl = card.querySelector(".form-error");
    const pick = e.target.closest("[data-sf]");
    if (pick) {
      card.dataset.how = pick.dataset.sf;
      card.querySelectorAll("[data-sf]").forEach((b) => b.classList.toggle("btn-primary", b === pick));
      confirmBox.hidden = false;
      const note = confirmBox.querySelector(".shortfall-note");
      note.placeholder = t(pick.dataset.sf === "paid" ? "shortfall_note_paid" : "shortfall_note_write_off");
      note.focus();
      return;
    }
    if (e.target.closest("[data-sf-save]")) {
      const note = confirmBox.querySelector(".shortfall-note").value.trim();
      // both ways need a note of 3+ letters (plan 0.15): how the missing money came in, or why it is written off
      if (note.length < 3) {
        errEl.textContent = t(card.dataset.how === "paid" ? "shortfall_note_needed" : "shortfall_reason_needed");
        errEl.hidden = false;
        return;
      }
      e.target.disabled = true;
      try {
        await api.closeCashShortfall(Number(card.dataset.id), card.dataset.how, note);
        showToast(t("cf_saved"));
        await loadShortfalls();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        e.target.disabled = false;
      }
    }
  });

  // Daily cash sheets (1.453.0): made when the director confirms a rep's cash; the bot posts each to the accounting Telegram group, the
  // accountant marks it "Recorded in Excel" (or the sync closes it when the Excel has every payment). Open ones first.
  async function loadSheets() {
    let data;
    try {
      data = await ask("sheets", () => api.listCashSheets());
    } catch {
      sheetsSection.hidden = true;
      return;
    }
    if (data === SAME) return;
    sheetsSection.hidden = !data.sheets.length;
    sheetsEl.innerHTML = data.sheets
      .map(
        (s) => `
      <div class="card cash-sheet-row" data-sheet="${s.id}">
        <div class="list-row-top">
          <strong>№${s.id} · ${escapeHtml(s.rep_name ?? "—")}</strong>
          <span class="list-row-trailing-text text-amount">${formatAmd(s.total_amd)}</span>
        </div>
        <div class="muted list-row-meta">${formatDateDMY(s.sheet_date)} · ${t("handoff_items_n").replace("{n}", s.item_count)} · ${escapeHtml(s.director_name ?? "")}${
          s.counted_amd !== s.total_amd ? ` · <span class="text-danger">${t("cash_sheet_counted").replace("{amount}", formatAmd(s.counted_amd))}</span>` : ""
        }</div>
        <div class="cash-sheet-status">
          <span class="badge ${s.posted_at ? "badge-success" : "badge-neutral"}">${t(s.posted_at ? "cash_sheet_posted" : "cash_sheet_not_posted")}</span>
          ${
            data.excel_stopped
              ? ""
              : `<span class="badge ${s.recorded_at ? "badge-success" : "badge-warning"}">${
                  s.recorded_at ? (s.recorded_auto ? t("cash_sheet_recorded_auto") : t("cash_sheet_recorded")) : t("cash_sheet_not_recorded")
                }</span>`
          }
        </div>
        <div class="cash-sheet-actions">
          <button type="button" class="btn btn-sm" data-sheet-xlsx="${s.id}">${t("cash_sheet_excel")}</button>
          ${
            // the sheet closes by itself when the Excel has its payments; the mark by hand is only the way out for one still open after 2 days
            data.can_record && s.late && !data.excel_stopped
              ? `<button type="button" class="btn btn-sm" data-sheet-record="${s.id}" data-on="1">${t("cash_sheet_mark")}</button>`
              : ""
          }
        </div>
      </div>`
      )
      .join("");
    sheetsEl.querySelectorAll("[data-sheet-xlsx]").forEach((b) =>
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          await downloadFromUrl(`/api/cash-sheets/${b.dataset.sheetXlsx}/xlsx`, `cash-sheet-${b.dataset.sheetXlsx}.xlsx`);
        } catch (err) {
          showToast(err.message);
        }
        b.disabled = false;
      })
    );
    sheetsEl.querySelectorAll("[data-sheet-record]").forEach((b) =>
      b.addEventListener("click", async () => {
        b.disabled = true;
        const on = b.dataset.on === "1";
        try {
          await api.markCashSheetRecorded(Number(b.dataset.sheetRecord), on);
          showToast(on ? t("cash_sheet_recorded") : t("cash_sheet_not_recorded"), {
            actionLabel: t("undo"),
            onAction: () => api.markCashSheetRecorded(Number(b.dataset.sheetRecord), !on).then(loadSheets),
          });
          await loadSheets();
        } catch (err) {
          showToast(err.message);
          b.disabled = false;
        }
      })
    );
  }

  // Whose cash the "Hand over" panel is showing: yourself, or (for a
  // director/CEO/accountant/admin) one of the reps who just handed you an
  // envelope. `null` means "my own".
  let actingFor = null;
  let revising = null; // the returned hand-over being changed
  let senders = [];
  let historyOffset = 0;
  let historyRows = [];
  let historyHasMore = false;

  async function loadInbox() {
    let result;
    try {
      result = await ask("inbox", () => api.listCashHandoffs(0));
    } catch (err) {
      if (saved || drawn.inbox) return; // what is on screen stays
      historyEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    if (result === SAME) return;
    historyRows = result.rows;
    historyHasMore = result.has_more;
    historyOffset = result.rows.length;

    incomingSection.hidden = result.incoming.length === 0;
    incomingEl.innerHTML = result.incoming.map(incomingRowHtml).join("");
    incomingEl.querySelectorAll("[data-open-handoff]").forEach((btn) => {
      btn.addEventListener("click", () => openHandoffSheet(Number(btn.dataset.openHandoff)));
    });

    paintHistory();
  }

  function incomingRowHtml(h) {
    return `
      <button type="button" class="card handoff-card-btn" data-open-handoff="${h.id}">
        <div class="list-row-top">
          <strong>${escapeHtml(h.from_user_name)}</strong>
          <span class="list-row-trailing-text text-amount">${formatAmd(Number(h.amount_amd))}</span>
        </div>
        <div class="muted list-row-meta">
          ${t("handoff_items_n").replace("{n}", h.item_count)} · ${formatDateTime(h.submitted_at)}
          ${h.submitted_by !== h.from_user_id ? ` · ${t("handoff_declared_by").replace("{name}", escapeHtml(h.submitted_by_name))}` : ""}
        </div>
        <div class="list-row-bottom"><span class="badge badge-warning">${t("handoff_tap_to_review")}</span></div>
      </button>
    `;
  }

  function historyRowHtml(h) {
    const meta = HANDOFF_STATUS_META[h.status] ?? HANDOFF_STATUS_META.pending;
    return `
      <button type="button" class="card handoff-card-btn" data-open-handoff="${h.id}">
        <div class="list-row-top">
          <strong>${escapeHtml(h.from_user_name)} → ${escapeHtml(h.to_user_name)}</strong>
          <span class="list-row-trailing-text text-amount">${formatAmd(Number(h.amount_amd))}</span>
        </div>
        <div class="muted list-row-meta">${t("handoff_items_n").replace("{n}", h.item_count)} · ${formatDateTime(h.submitted_at)}</div>
        <div class="list-row-bottom"><span class="badge ${meta.cls}">${t(meta.key)}</span>${h.from_excel ? ` <span class="badge badge-info">${t("xb_badge")}</span>` : ""}</div>
      </button>
    `;
  }

  // Excel "Balance" rows -> hand-overs (server money/excelBalanceHandoffs.js): the accountant, admin and CEO see what was done (or, in test mode,
  // what would be done) with each pair; admin and CEO switch it Off / Test / Live.
  async function loadExcelBalance() {
    if (!seesExcelBalance(role)) return;
    const section = container.querySelector("#excel-balance-section");
    const el = container.querySelector("#excel-balance");
    let data;
    try {
      data = await ask("excel", () => api.getExcelBalance());
      if (data === SAME) return;
      if (data.excel_stopped) return void (section.hidden = true); // the Excel writes no Balance any more: nothing to show
    } catch {
      return;
    }
    if (!root.isConnected) return;
    section.hidden = false;
    const test = data.mode !== "live";
    const outcome = (l) => t(`xb_${l.outcome}${test ? "_would" : ""}`);
    const cls = { created: "badge-success", confirmed_existing: "badge-success", already: "badge-info", task: "badge-warning" };
    // the server keeps the details as numbers ({ payments } / { in_hand, at_director } / { twin })
    const detailText = (raw) => {
      let d;
      try {
        d = JSON.parse(raw);
      } catch {
        return "";
      }
      if (d?.director) return t("xb_d_director").replace("{name}", () => d.director);
      if (d?.twin) return t("xb_d_twin");
      if (d?.payments != null) return t("xb_d_payments").replace("{n}", d.payments);
      if (d?.in_hand != null) return `${t("xb_d_in_hand").replace("{amount}", formatAmd(d.in_hand))}${d.at_director ? ` · ${t("xb_d_at_director")}` : ""}`;
      return "";
    };
    el.innerHTML = `
      <p class="muted xb-hint">${escapeHtml(t(`xb_hint_${data.mode}`))}</p>
      ${
        setsExcelBalanceMode(role)
          ? `<div class="xb-modes" role="radiogroup" aria-label="${escapeHtml(t("xb_title"))}">${["off", "shadow", "live"]
              .map((m) => `<button type="button" class="map-filter-chip${data.mode === m ? " chip-active" : ""}" data-xb-mode="${m}" role="radio" aria-checked="${data.mode === m}">${t(`xb_mode_${m}`)}</button>`)
              .join("")}</div>`
          : ""
      }
      ${
        data.mode === "off"
          ? ""
          : data.links.length
            ? `<div class="card-list">${data.links
                .map(
                  (l) => `<div class="card xb-row">
                    <div class="list-row-top"><strong>${escapeHtml(l.rep_name ?? "—")}</strong><span class="list-row-trailing-text text-amount">${formatAmd(l.amount_amd)}</span></div>
                    <div class="muted list-row-meta">${escapeHtml(formatDateDMY(l.entry_date))} · ${escapeHtml(l.from_account)} → ${escapeHtml(l.to_account)}${l.detail && detailText(l.detail) ? ` · ${escapeHtml(detailText(l.detail))}` : ""}</div>
                    <div class="list-row-bottom"><span class="badge ${cls[l.outcome] ?? ""}">${escapeHtml(outcome(l))}</span>${
                      l.handoff_id && !test ? ` <button type="button" class="link-btn" data-open-handoff="${l.handoff_id}">${t("xb_open")}</button>` : ""
                    }</div>
                  </div>`
                )
                .join("")}</div>`
            : `<p class="empty-state">${t("xb_none")}</p>`
      }`;
    el.querySelectorAll("[data-xb-mode]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (b.dataset.xbMode === data.mode) return;
        try {
          await api.setExcelBalanceMode(b.dataset.xbMode);
          showToast(t("xb_saved"));
          loadExcelBalance();
        } catch (err) {
          showToast(err.message);
        }
      })
    );
    el.querySelectorAll("[data-open-handoff]").forEach((b) => b.addEventListener("click", () => openHandoffSheet(Number(b.dataset.openHandoff))));
  }

  // Hand-overs nobody confirmed for more than a week (admin; server money/oldHandoffs.js): the ones the Excel holds completely are ticked and
  // closed together with one note; the others say what the Excel does not have.
  async function loadOld() {
    if (!correctsCashHandoffs(role)) return;
    const section = container.querySelector("#old-section");
    const el = container.querySelector("#old-handoffs");
    let list;
    try {
      const answer = await ask("old", () => api.getOldHandoffs());
      if (answer === SAME) return;
      list = answer.handoffs;
    } catch {
      return;
    }
    if (!root.isConnected) return;
    section.hidden = !list.length;
    if (!list.length) return;
    const ready = list.filter((h) => h.ready);
    el.innerHTML = `
      <p class="muted">${t("old_hint")}</p>
      ${ready.length ? `<button type="button" class="link-btn hc-many-btn" id="old-all">${t("old_all").replace("{n}", ready.length)}</button>` : ""}
      <div class="card-list">${list
        .map(
          (h) => `<div class="card old-row">
            ${h.ready ? `<label class="old-pick"><input type="checkbox" value="${h.id}" aria-label="${escapeHtml(`${h.from_name} → ${h.to_name} · ${formatAmd(h.amd)}`)}" /></label>` : `<span class="old-pick" aria-hidden="true"></span>`}
            <button type="button" class="old-main" data-open-handoff="${h.id}">
              <span class="list-row-top"><strong>${escapeHtml(h.from_name)} → ${escapeHtml(h.to_name)}</strong><span class="text-amount">${formatAmd(h.amd)}</span></span>
              <span class="muted">${escapeHtml(formatDateDMY(h.submitted_at))} · ${escapeHtml(t("cash_turn_payments_n").replace("{n}", h.n))}</span>
              <span><span class="badge ${h.ready ? "badge-success" : "badge-warning"}">${escapeHtml(h.ready ? t("old_ready") : h.own && !h.missing_n ? t("old_own") : t("old_missing").replace("{n}", h.missing_n).replace("{amount}", formatAmd(h.missing_amd)))}</span></span>
              ${h.ready ? "" : `<span class="muted old-missing">${h.missing.map((m) => escapeHtml(`${m.customer_name} · ${formatAmd(m.amd)}`)).join("<br>")}</span>`}
            </button>
          </div>`
        )
        .join("")}</div>
      ${
        ready.length
          ? `<form class="hc-form" id="old-form" novalidate hidden>
              <p class="hc-picked" role="status"></p>
              <label>${t("hc_reason")}<input class="hc-reason" maxlength="300" autocomplete="off" /></label>
              <p class="form-error hc-error" hidden></p>
              <button type="submit" class="btn btn-primary btn-block">${t("old_close")}</button>
            </form>`
          : ""
      }`;
    el.querySelectorAll("[data-open-handoff]").forEach((b) => b.addEventListener("click", () => openHandoffSheet(Number(b.dataset.openHandoff))));
    if (!ready.length) return;
    const form = el.querySelector("#old-form");
    const boxes = [...el.querySelectorAll(".old-pick input")];
    const picked = () => ready.filter((h) => boxes.some((b) => b.checked && Number(b.value) === h.id));
    const err = form.querySelector(".hc-error");
    const paint = () => {
      const p = picked();
      form.hidden = !p.length;
      form.querySelector(".hc-picked").textContent = t("old_sum").replace("{n}", p.length).replace("{amount}", formatAmd(p.reduce((s, h) => s + h.amd, 0)));
    };
    boxes.forEach((b) => b.addEventListener("change", paint));
    el.querySelector("#old-all").addEventListener("click", () => {
      const all = boxes.every((b) => b.checked);
      boxes.forEach((b) => (b.checked = !all));
      paint();
      if (!all) form.scrollIntoView({ block: "nearest" });
    });
    form.addEventListener("input", () => (err.hidden = true));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const reason = form.querySelector(".hc-reason");
      const say = (text) => Object.assign(err, { textContent: text, hidden: false });
      if (reason.value.trim().length < 3) return say(t("hc_reason_needed")), reason.focus();
      const btn = form.querySelector('[type="submit"]');
      btn.disabled = true;
      try {
        const { closed } = await api.closeOldHandoffs(picked().map((h) => h.id), reason.value.trim());
        window.dispatchEvent(new Event("payments-changed"));
        showToast(t("old_closed").replace("{n}", closed.length));
        await Promise.all([loadOld(), loadInbox(), loadAvailable()]);
      } catch (ex) {
        say(["changed", "not_all_in_excel"].includes(ex.body?.code) ? t(`old_err_${ex.body.code}`) : ex.message);
        btn.disabled = false;
      }
    });
  }

  function paintHistory() {
    if (!historyRows.length) {
      historyEl.innerHTML = `<p class="empty-state">${t("handoff_no_history")}</p>`;
      return;
    }
    historyEl.innerHTML = historyRows.map(historyRowHtml).join("");
    if (historyHasMore) {
      historyEl.insertAdjacentHTML(
        "beforeend",
        `<button type="button" class="btn btn-block" id="handoff-load-more">${t("load_more")}</button>`
      );
      historyEl.querySelector("#handoff-load-more").addEventListener("click", async (e) => {
        e.target.disabled = true;
        const more = await api.listCashHandoffs(historyOffset);
        historyRows = historyRows.concat(more.rows);
        historyHasMore = more.has_more;
        historyOffset += more.rows.length;
        paintHistory();
      });
    }
    historyEl.querySelectorAll("[data-open-handoff]").forEach((btn) => {
      btn.addEventListener("click", () => openHandoffSheet(Number(btn.dataset.openHandoff)));
    });
  }

  let availableSeq = 0;
  async function loadAvailable() {
    if (!canSendOwn && !canActForOthers) {
      availableSection.hidden = true;
      return;
    }
    availableSection.hidden = false;
    if (!availableEl.firstElementChild) availableEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;

    availableEl.classList.add("is-refreshing"); // the list of before is not to be tapped while another person's is on its way (Codex, 2026-12-30)
    const mine = ++availableSeq; // a slow answer about one person's cash is never drawn under another's name
    // whose cash, and what is there to hand over: asked together
    const asking = canActForOthers && (!senders.length || firstRound) ? ask("senders", () => api.getHandoffSenders()).catch(() => []) : null;

    let data;
    try {
      const whose = revising ? (revising.from_user_id === state.user.id ? undefined : revising.from_user_id) : actingFor?.id;
      const get = () => api.getHandoffAvailable(whose);
      const [list, answer] = await Promise.all([asking, whose ? get() : ask("available", get)]);
      if (mine !== availableSeq) return;
      availableEl.classList.remove("is-refreshing");
      if (list && list !== SAME) senders = list;
      if (answer === SAME && (!list || list === SAME)) return;
      data = answer === SAME ? structuredClone(drawn.available) : answer;
    } catch (err) {
      if (mine === availableSeq) availableEl.classList.remove("is-refreshing");
      if (mine !== availableSeq || saved || (copyShown && firstRound && drawn.available)) return;
      availableEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    paintAvailable(data);
  }

  function paintAvailable(data) {
    // The rep picker exists only for the first hop: a director declaring
    // "I have received this rep's collections". Everything past that is
    // strictly first-person, so the picker is hidden for those hops.
    const showSenderPicker = canActForOthers && !revising;
    // a returned hand-over being changed: its own payments are ticked, its receiver comes first
    const inIt = revising ? new Set(revising.payments.map((p) => p.id)) : null;
    if (revising) data.recipients = [...data.recipients].sort((a, b) => (b.id === revising.to_user_id) - (a.id === revising.to_user_id));
    // Declaring a rep's cash on their behalf is only legal into the actor's
    // OWN custody (server checkOnBehalf; admin and the CEO may pick anyone), so don't
    // offer the other receivers -- they would only produce an error.
    if ((actingFor || (revising && revising.from_user_id !== state.user.id)) && !decidesAnyHandoff(role)) data.recipients = data.recipients.filter((r) => r.id === state.user.id);
    const canSubmit = data.recipients.length > 0 && data.count > 0;

    // Wrapped in a <form> purely so the app's `form label`/`form select`
    // styling applies -- nothing here ever submits (the button is
    // type="button" and goes through the two-step sheet instead).
    availableEl.innerHTML = `
      <form id="handoff-form">
      ${
        revising
          ? `<div class="handoff-revise" id="handoff-revise"><strong>${t("handover_changing").replace("{id}", revising.id)}</strong>${revising.rejection_reason ? `<span>${escapeHtml(revising.rejected_by_name ?? "")}: ${escapeHtml(revising.rejection_reason)}</span>` : ""}
              <button type="button" class="link-btn" id="handoff-revise-cancel">${t("cancel")}</button></div>`
          : ""
      }
      ${
        showSenderPicker
          ? `<label for="handoff-sender-select">${t("handoff_whose_cash")}
              <select id="handoff-sender-select">
                <option value="">${t("handoff_my_own_cash")}</option>
                ${senders
                  .map(
                    (s) =>
                      `<option value="${s.id}" ${actingFor?.id === s.id ? "selected" : ""}>${escapeHtml(s.name)}${
                        s.available_count ? ` · ${formatAmd(s.available_amd)}` : ` · ${t("handoff_nothing_available")}`
                      }</option>`
                  )
                  .join("")}
              </select>
            </label>`
          : ""
      }
      ${
        actingFor
          ? `<p class="muted">${t("handoff_declaring_for").replace("{name}", escapeHtml(actingFor.name))}</p>`
          : ""
      }
      ${
        data.count === 0
          ? `<p class="empty-state" id="handoff-nothing">${t("handoff_nothing_available")}</p>`
          : `
            <div class="card" id="handoff-available-card">
              <p class="handover-sheet-total"><strong>${t("handoff_items_n").replace("{n}", data.count)}</strong> <strong class="text-amount">${formatAmd(data.total_amd)}</strong></p>
            </div>
            <div class="handoff-pick-head">
              <strong>${t("handoff_pick_title")}</strong>
              <button type="button" class="rps-link" id="handoff-pick-toggle"></button>
            </div>
            <div class="handoff-pick-list" id="handoff-pick-list">
              ${groupByDay([...(data.payments || [])].sort((a, b) => new Date(b.payment_date) - new Date(a.payment_date)))
                .map(
                  (g) => `<div class="handoff-pick-day"><span>${escapeHtml(g.label)}</span><span class="muted">${g.rows.length} &middot; ${formatAmd(sumAmd(g.rows))}</span></div>
                ${g.rows
                  .map(
                    (p) => `<label class="handoff-pick-row">
                      <input type="checkbox" data-pick="${p.id}" ${!inIt || inIt.has(p.id) ? "checked" : ""} />
                      <span class="handoff-pick-main"><strong>${escapeHtml(p.customer_name_snapshot || "")}</strong>${p.erp_customer_id_snapshot ? `<span class="muted">ID ${escapeHtml(p.erp_customer_id_snapshot)}</span>` : ""}${p.late ? `<span class="badge badge-warning">${t("pay_late")}</span>` : ""}</span>
                      <span class="text-amount">${formatAmd(Number(p.amount_amd))}</span>
                    </label>`
                  )
                  .join("")}`
                )
                .join("")}
            </div>
            ${
              data.recipients.length
                ? `<label for="handoff-recipient-select">${t("handoff_give_to")}
                    <select id="handoff-recipient-select">
                      ${data.recipients
                        .map((r) => `<option value="${r.id}">${escapeHtml(r.name)} · ${roleLabel(r.role)}</option>`)
                        .join("")}
                    </select>
                  </label>
                  ${
                    data.recipients.length === 1
                      ? `<p class="muted" id="handoff-single-recipient">${t("handoff_single_recipient").replace(
                          "{name}",
                          escapeHtml(data.recipients[0].name)
                        )}</p>`
                      : ""
                  }`
                : `<p class="form-error" style="position:static;">${t("handoff_no_recipients")}</p>`
            }
          `
      }
      <p class="form-error" id="handoff-submit-error" hidden></p>
      <button type="button" class="btn btn-primary btn-block desk-inline" id="handoff-submit-all" ${canSubmit ? "" : "disabled"}>
        ${t("handoff_submit_all")}
      </button>
      </form>
    `;
    availableEl.querySelector("#handoff-form").addEventListener("submit", (e) => e.preventDefault());
    // On a computer: the tables' dropdown chips instead of window-wide selects (desktop roadmap step 9).
    deskSelectChip(availableEl.querySelector("#handoff-sender-select"), "");
    deskSelectChip(availableEl.querySelector("#handoff-recipient-select"), "");

    availableEl.querySelector("#handoff-revise-cancel")?.addEventListener("click", () => {
      revising = null;
      loadAvailable();
    });

    const senderSelect = availableEl.querySelector("#handoff-sender-select");
    if (senderSelect) {
      senderSelect.addEventListener("change", () => {
        actingFor = senders.find((s) => String(s.id) === senderSelect.value) || null;
        loadAvailable();
      });
    }

    // Hand over one by one (owner, 2026-11-13): every payment is ticked at first; untick what stays with you. The button and the
    // total follow the ticks.
    const submitBtn = availableEl.querySelector("#handoff-submit-all");
    const boxes = [...availableEl.querySelectorAll("[data-pick]")];
    const picked = () => {
      const ids = new Set(boxes.filter((b) => b.checked).map((b) => Number(b.dataset.pick)));
      return (data.payments || []).filter((p) => ids.has(p.id));
    };
    const toggleBtn = availableEl.querySelector("#handoff-pick-toggle");
    function syncPicked() {
      const rows = picked();
      const all = rows.length === boxes.length;
      submitBtn.disabled = !canSubmit || rows.length === 0;
      submitBtn.textContent = all ? t("handoff_submit_all") : t("handoff_submit_selected").replace("{n}", String(rows.length)).replace("{amount}", formatAmd(sumAmd(rows)));
      if (toggleBtn) toggleBtn.textContent = all ? t("handoff_pick_none") : t("handoff_pick_all");
      boxes.forEach((b) => b.closest(".handoff-pick-row")?.classList.toggle("handoff-pick-off", !b.checked));
    }
    boxes.forEach((b) => b.addEventListener("change", syncPicked));
    toggleBtn?.addEventListener("click", () => {
      const all = picked().length === boxes.length;
      boxes.forEach((b) => (b.checked = !all));
      syncPicked();
    });
    if (boxes.length) syncPicked();
    submitBtn.addEventListener("click", () => {
      const recipientSelect = availableEl.querySelector("#handoff-recipient-select");
      const chosen = Number(recipientSelect?.value);
      // the receiver picked on the screen comes first in the sheet
      const recipients = [...data.recipients].sort((a, b) => (b.id === chosen) - (a.id === chosen));
      const reload = () => Promise.all([loadAvailable(), loadInbox(), loadSheets(), loadShortfalls(), loadOld()]);
      openHandoverSheet({
        payments: picked(),
        recipients,
        onBehalfOf: revising ? (revising.from_user_id === state.user.id ? undefined : revising.from_user_id) : actingFor?.id,
        revise: revising ? { id: revising.id, note: revising.note } : undefined,
        onDone: async () => {
          revising = null;
          await reload();
        },
        onStale: async (message) => {
          showToast(message, { ms: 6000 });
          await reload();
        },
      });
    });
  }

  // Change a returned hand-over: the same list and button as a new one, filled with what it held (owner, 2026-12-27).
  async function startChange(handoff) {
    revising = handoff;
    actingFor = null;
    await loadAvailable();
    availableSection.scrollIntoView({ block: "start" });
  }

  // The receiver's "count the cash against this" view.
  async function openHandoffSheet(id) {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.id = "handoff-detail-overlay";
    overlay.innerHTML = `<div class="sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

    let handoff;
    try {
      handoff = await api.getCashHandoff(id);
    } catch (err) {
      overlay.querySelector(".sheet").innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }

    // the receiver; admin and the CEO for anybody's, except one they sent or declared themselves (the server refuses both sides in one person)
    const isRecipient = handoff.to_user_id === state.user.id || (decidesAnyHandoff(state.user.role) && handoff.from_user_id !== state.user.id && handoff.submitted_by !== state.user.id);
    // admin: also one he declared for somebody else, with a note
    const ownDeclared = !isRecipient && confirmsOwnDeclaredHandoff(state.user, handoff);
    const canDecide = (isRecipient || ownDeclared) && handoff.status === "pending";
    // sent or declared by themselves and not theirs to confirm: said in words, and refusing it stays possible (the server allows it)
    const onlyReject = !canDecide && handoff.status === "pending" && decidesAnyHandoff(state.user.role);
    const canCorrect = correctsCashHandoffs(state.user.role) && handoff.status !== "rejected" && Array.isArray(handoff.corrections);
    const meta = HANDOFF_STATUS_META[handoff.status] ?? HANDOFF_STATUS_META.pending;

    overlay.querySelector(".sheet").innerHTML = `
      <h2>${t("handoff_detail_title")}</h2>
      <p><span class="badge ${meta.cls}">${t(meta.key)}</span></p>
      <p class="muted">
        ${escapeHtml(handoff.from_user_name)} (${roleLabel(handoff.from_user_role)})
        → ${escapeHtml(handoff.to_user_name)} (${roleLabel(handoff.to_user_role)})
      </p>
      <p class="muted">${formatDateTime(handoff.submitted_at)}${
        handoff.submitted_by !== handoff.from_user_id
          ? ` · ${t("handoff_declared_by").replace("{name}", escapeHtml(handoff.submitted_by_name))}`
          : ""
      }</p>
      ${
        // closed by the Excel while its receiver never confirmed the count: said in words, not hidden behind "Confirmed"
        handoff.status === "confirmed" && handoff.from_excel && handoff.confirmed_by !== handoff.to_user_id
          ? `<p class="handoff-diff-note">${t("handoff_from_excel_not_counted").replace("{name}", () => escapeHtml(handoff.to_user_name))}</p>`
          : ""
      }
      <p class="handover-sheet-total"><strong>${t("handoff_items_n").replace("{n}", handoff.payments.length)}</strong> <strong class="text-amount">${formatAmd(handoff.total_amd)}</strong></p>
      ${canDecide ? `<p class="muted">${t("handoff_count_hint")}</p>` : ""}
      ${onlyReject ? `<p class="handoff-diff-note">${t("handoff_own_blocked").replace("{name}", () => escapeHtml(handoff.to_user_name))}</p>` : ""}
      ${handoff.closed_old ? `<p class="handoff-diff-note">${t("old_closed_note").replace("{name}", () => escapeHtml(handoff.confirmed_by_name ?? "—"))}: ${escapeHtml(handoff.confirm_note ?? "")}</p>` : ""}
      ${handoff.confirm_note && !handoff.closed_old ? `<p class="handoff-diff-note">${t("handoff_confirmed_own").replace("{name}", () => escapeHtml(handoff.confirmed_by_name ?? "—"))}: ${escapeHtml(handoff.confirm_note)}</p>` : ""}
      <h3 class="list-group-heading">${t("handoff_items_title")}</h3>
      ${canCorrect && handoff.payments.length > 1 ? `<button type="button" class="link-btn hc-many-btn" id="handoff-return-many" aria-expanded="false">${t("hc_many")}</button>` : ""}
      <div class="card-list handoff-items" id="handoff-item-list" style="margin:8px 0 12px;">
        ${handoff.payments
          .map(
            (p) => `
          <div class="order-line-row">
            <div class="order-line-top">
              ${customerNameLinkHtml(p.customer_name_snapshot, p.customer_id, "span", "order-line-name")}
              <strong class="text-amount">${formatAmd(Number(p.amount_amd))}</strong>
            </div>
            <span class="order-line-meta">${escapeHtml(
              p.sales_manager_name_snapshot
            )} · ${formatDateTime(p.payment_date)}</span>
            ${p.late ? `<span class="badge badge-warning">${t("pay_late")}</span>` : ""}
            ${canCorrect && p.status !== "rejected" ? `<button type="button" class="link-btn hc-open" data-correct="${p.id}" aria-expanded="false">${t("hc_open")}</button>` : ""}
          </div>`
          )
          .join("")}
      </div>
      ${
        handoff.corrections?.length
          ? `<h3 class="list-group-heading">${t("hc_history")}</h3><ul class="hc-history">${handoff.corrections
              .map((k) => {
                const what =
                  k.action === "undo"
                    ? t("hc_did_undo")
                    : `${k.customer_name ?? ""} · ${k.action === "amount" ? `${formatAmd(k.old_amd)} → ${formatAmd(k.new_amd)}` : `${formatAmd(k.old_amd)} · ${t(`hc_${k.action}`)}`}`;
                return `<li><strong>${escapeHtml(what)}</strong><span class="muted">${escapeHtml(k.reason)} · ${escapeHtml(k.by_name ?? "—")} · ${formatDateTime(k.created_at)}</span></li>`;
              })
              .join("")}</ul>`
          : ""
      }
      ${handoff.note ? `<p class="muted">${escapeHtml(handoff.note)}</p>` : ""}
      ${handoff.status === "rejected" && handoff.rejection_reason ? `<p class="handoff-diff-note">${escapeHtml(handoff.rejected_by_name ?? "")}: ${escapeHtml(handoff.rejection_reason)}</p>` : ""}
      ${
        handoff.events?.length
          ? `<details class="handover-events"><summary>${t("handover_events")}</summary><ul class="hc-history">${handoff.events
              .map((e) => `<li><strong>${escapeHtml(t(`handover_ev_${e.kind}`))} · ${formatAmd(e.amount_amd)}${e.to_name && (e.kind === "sent" || e.kind === "sent_again") ? ` → ${escapeHtml(e.to_name)}` : ""}</strong><span class="muted">${e.note ? `${escapeHtml(e.note)} · ` : ""}${escapeHtml(e.by_name ?? "—")} · ${formatDateTime(e.created_at)}</span></li>`)
              .join("")}</ul></details>`
          : ""
      }
      ${
        handoff.status === "confirmed" && handoff.counted_amd !== null && handoff.counted_amd !== handoff.amount_amd
          ? `<p class="handoff-diff-note">${t("cash_sheet_counted").replace("{amount}", formatAmd(handoff.counted_amd))}${
              handoff.discrepancy_note ? ` — ${escapeHtml(handoff.discrepancy_note)}` : ""
            }</p>`
          : ""
      }
      ${
        handoff.cash_sheet
          ? `<p class="muted">${t("cash_sheet_line").replace("{id}", handoff.cash_sheet.id)} · ${t(handoff.cash_sheet.posted_at ? "cash_sheet_posted" : "cash_sheet_not_posted")}${handoff.cash_sheet.recorded_at ? ` · ${t("cash_sheet_recorded")}` : ""}</p>`
          : ""
      }
      ${
        canDecide
          ? `<form class="handoff-decide" id="handoff-decide" novalidate>
              ${ownDeclared ? `<label>${t("handoff_own_note")}<input id="handoff-own-note" maxlength="500" autocomplete="off" /></label>` : ""}
              <label id="handoff-reason-wrap" hidden>${t("handoff_reject_reason_label")}<input id="handoff-reason" maxlength="300" autocomplete="off" /></label>
            </form>`
          : onlyReject
            ? `<form class="handoff-decide" id="handoff-decide" novalidate><label id="handoff-reason-wrap" hidden>${t("handoff_reject_reason_label")}<input id="handoff-reason" maxlength="300" autocomplete="off" /></label></form>`
            : ""
      }
      <p class="form-error" id="handoff-detail-error" hidden></p>
      <div class="sheet-actions sheet-actions-stack">
        ${
          canDecide
            ? `<button type="button" class="btn btn-danger" id="handoff-reject-btn">${t("handoff_reject")}</button>
               <button type="button" class="btn btn-primary" id="handoff-confirm-btn">${t("handoff_confirm")}</button>`
            : onlyReject
              ? `<button type="button" class="btn btn-danger" id="handoff-reject-btn">${t("handoff_reject")}</button>`
              : ""
        }
        ${handoff.can_take_back && !canDecide && !onlyReject ? `<button type="button" class="btn" id="handoff-take-back">${t("handover_take_back")}</button>` : ""}
        ${
          handoff.can_change
            ? `<button type="button" class="btn btn-danger" id="handoff-delete">${t("handover_delete")}</button>
               <button type="button" class="btn btn-primary" id="handoff-change">${t("handover_change")}</button>`
            : ""
        }
        ${canCorrect && handoff.status === "confirmed" ? `<button type="button" class="btn btn-danger" id="handoff-undo-btn">${t("hc_undo")}</button>` : ""}
      </div>
    `;

    const errorEl = overlay.querySelector("#handoff-detail-error");
    activateCustomerNameLinks(overlay, (hash) => leaveSheetTo(overlay, navigate, hash));

    // ---- Corrections (owner, 2026-12-27: admin, with a note): one small form under the payment, or under the whole hand-over ----
    const fixForm = (choices) => `<form class="hc-form" novalidate>
        ${choices}
        <label>${t("hc_reason")}<input class="hc-reason" maxlength="300" autocomplete="off" /></label>
        <p class="form-error hc-error" hidden></p>
        <div class="sheet-actions"><button type="button" class="btn hc-cancel">${t("cancel")}</button><button type="submit" class="btn btn-primary">${t("hc_save")}</button></div>
      </form>`;
    function openFix(host, choices, send, opener) {
      overlay.querySelector(".hc-form")?.remove();
      overlay.querySelector(".hc-picking")?.classList.remove("hc-picking");
      overlay.querySelectorAll(".hc-pick").forEach((el) => el.remove());
      overlay.querySelectorAll(".hc-open, .hc-many-btn").forEach((b) => b.setAttribute("aria-expanded", String(b === opener)));
      host.insertAdjacentHTML("beforeend", fixForm(choices));
      const form = host.querySelector(".hc-form");
      const err = form.querySelector(".hc-error");
      form.querySelector(".hc-cancel").addEventListener("click", () => {
        form.remove();
        opener.setAttribute("aria-expanded", "false");
      });
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const reason = form.querySelector(".hc-reason");
        const say = (text, el) => {
          err.textContent = text;
          err.hidden = false;
          el?.focus();
        };
        if (reason.value.trim().length < 3) return say(t("hc_reason_needed"), reason);
        const btn = form.querySelector('[type="submit"]');
        btn.disabled = true;
        try {
          const sent = await send(form, reason.value.trim(), say);
          if (sent === false) return void (btn.disabled = false);
          overlay.remove();
          window.dispatchEvent(new Event("payments-changed"));
          showToast(t(sent?.record_again ? "rec_again" : "hc_saved"), { ms: sent?.record_again ? 7000 : 3000 });
          await Promise.all([loadInbox(), loadAvailable(), loadSheets(), loadShortfalls(), loadOld()]);
          openHandoffSheet(handoff.id);
        } catch (ex) {
          const known = ["in_stopped_excel", "shortfall_closed", "handed_on", "moved_on", "changed"].includes(ex.body?.code);
          say(known ? t(`hc_err_${ex.body.code}`) : ex.message);
          btn.disabled = false;
        }
      });
      form.addEventListener("input", () => (err.hidden = true));
      form.scrollIntoView({ block: "nearest" });
      return form;
    }
    overlay.querySelectorAll("[data-correct]").forEach((opener) =>
      opener.addEventListener("click", () => {
        const p = handoff.payments.find((x) => x.id === Number(opener.dataset.correct));
        const form = openFix(
          opener.closest(".order-line-row"),
          `<div class="hc-choices" role="radiogroup" aria-label="${t("hc_open")}">${["amount", "not_collected", "not_handed"]
            .map((a) => `<label class="hc-choice"><input type="radio" name="hc-action" value="${a}" /><span><strong>${t(`hc_${a}`)}</strong><span class="muted">${t(`hc_${a}_hint`)}</span></span></label>`)
            .join("")}</div>
          <label class="hc-amount-wrap" hidden>${t("hc_real_amount")}<input class="hc-amount" value="${formatAmd(p.amount_amd).replace(/[^\d,]/g, "")}" /></label>
          ${p.in_excel ? `<p class="handoff-diff-note hc-excel-note" hidden>${t("hc_in_excel")}</p>` : ""}`,
          async (f, reason, say) => {
            const action = f.querySelector('[name="hc-action"]:checked')?.value;
            if (!action) return say(t("hc_choose")), false;
            const amount = Number(f.querySelector(".hc-amount").value.replace(/\D/g, ""));
            if (action === "amount" && (!amount || amount === Number(p.amount_amd))) return say(t("hc_amount_needed"), f.querySelector(".hc-amount")), false;
            return await api.correctHandoffPayment(handoff.id, p.id, { action, reason, ...(action === "amount" ? { amount } : {}) });
          },
          opener
        );
        bindAmdInput(form.querySelector(".hc-amount"), () => {});
        form.addEventListener("change", (e) => {
          if (e.target.name !== "hc-action") return;
          form.querySelector(".hc-amount-wrap").hidden = e.target.value !== "amount";
          // a returned payment changes nothing in the Excel: the customer paid what it says
          const excelNote = form.querySelector(".hc-excel-note");
          if (excelNote) excelNote.hidden = e.target.value === "not_handed";
        });
      })
    );
    // several at once: tick the ones that are not of this hand-over, one note (owner, 2026-12-27: the groups must be as they were)
    overlay.querySelector("#handoff-return-many")?.addEventListener("click", (e) => {
      // open already: the ticks and the note stay
      if (e.currentTarget.getAttribute("aria-expanded") === "true") return overlay.querySelector(".hc-form")?.scrollIntoView({ block: "center" });
      const list = overlay.querySelector("#handoff-item-list");
      const rows = [...list.querySelectorAll("[data-correct]")].map((b) => ({ row: b.closest(".order-line-row"), p: handoff.payments.find((x) => x.id === Number(b.dataset.correct)) }));
      const host = document.createElement("div");
      list.after(host);
      const picked = () => rows.filter((r) => r.box.checked).map((r) => r.p);
      const form = openFix(
        host,
        `<p class="hc-picked" role="status"></p><p class="muted">${t("hc_many_hint").replace("{name}", () => escapeHtml(handoff.from_user_name))}</p>`,
        async (_f, reason, say) => {
          if (!picked().length) return say(t("hc_many_choose")), false;
          await api.returnHandoffPayments(handoff.id, picked().map((p) => p.id), reason);
        },
        e.currentTarget
      );
      list.classList.add("hc-picking");
      const sumEl = form.querySelector(".hc-picked");
      const paintSum = () => {
        const total = (ps) => ps.reduce((n, p) => n + Number(p.amount_amd), 0);
        const left = handoff.payments.filter((p) => !picked().includes(p));
        sumEl.textContent = t("hc_many_sum").replace("{n}", picked().length).replace("{amount}", formatAmd(total(picked()))).replace("{m}", left.length).replace("{left}", formatAmd(total(left)));
      };
      for (const r of rows) {
        const label = document.createElement("label");
        label.className = "hc-pick";
        r.box = Object.assign(document.createElement("input"), { type: "checkbox" });
        r.box.setAttribute("aria-label", `${r.p.customer_name_snapshot} · ${formatAmd(Number(r.p.amount_amd))}`);
        r.box.addEventListener("change", paintSum);
        label.append(r.box, t("hc_many_pick"));
        r.row.append(label);
      }
      paintSum();
      form.querySelector(".hc-cancel").addEventListener("click", () => {
        list.classList.remove("hc-picking");
        list.querySelectorAll(".hc-pick").forEach((el) => el.remove());
        host.remove();
      });
      rows[0]?.row.scrollIntoView({ block: "center" });
    });
    overlay.querySelector("#handoff-undo-btn")?.addEventListener("click", (e) =>
      openFix(
        overlay.querySelector("#handoff-item-list").parentElement,
        `<p class="muted">${t("hc_undo_hint")}</p>`,
        (_f, reason) => api.undoHandoffConfirm(handoff.id, reason),
        e.currentTarget
      )
    );

    async function act(fn) {
      overlay.querySelectorAll("button").forEach((b) => (b.disabled = true));
      errorEl.hidden = true;
      try {
        await fn();
        overlay.remove();
        window.dispatchEvent(new Event("payments-changed"));
        await Promise.all([loadInbox(), loadAvailable(), loadSheets(), loadShortfalls(), loadOld()]);
      } catch (err) {
        // its sender changed it while it was open here: show it as it is now
        if (err.body?.code === "changed") {
          overlay.remove();
          showToast(t("handover_changed_meanwhile"), { ms: 6000 });
          return openHandoffSheet(handoff.id);
        }
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        overlay.querySelectorAll("button").forEach((b) => (b.disabled = false));
      }
    }

    // Two answers (owner, 2026-12-27): approve = the money on the table is exactly this; anything else goes back with a note.
    overlay.querySelector("#handoff-decide")?.addEventListener("submit", (e) => e.preventDefault());
    overlay.querySelector("#handoff-confirm-btn")?.addEventListener("click", () => {
      const own = overlay.querySelector("#handoff-own-note");
      if (own && own.value.trim().length < 3) {
        errorEl.textContent = t("handoff_own_note_needed");
        errorEl.hidden = false;
        return own.focus();
      }
      // what is on this screen is what is approved: the server refuses it when the hand-over was changed meanwhile
      act(() => api.confirmCashHandoff(handoff.id, { counted_amd: Math.round(Number(handoff.amount_amd)), seen_at: handoff.submitted_at, ...(own ? { confirm_note: own.value.trim() } : {}) }));
    });
    // Its sender: take it back while it waits; a returned one is changed and sent again, or deleted (two taps, no pop-up).
    overlay.querySelector("#handoff-take-back")?.addEventListener("click", () => act(() => api.takeBackCashHandoff(handoff.id)));
    overlay.querySelector("#handoff-change")?.addEventListener("click", () => {
      overlay.remove();
      startChange(handoff);
    });
    overlay.querySelector("#handoff-delete")?.addEventListener("click", (e) => {
      if (e.currentTarget.dataset.armed) return act(() => api.deleteCashHandoff(handoff.id));
      e.currentTarget.dataset.armed = "1";
      e.currentTarget.textContent = t("pay_tap_confirm");
    });
    overlay.querySelector("#handoff-reject-btn")?.addEventListener("click", () => {
      const wrap = overlay.querySelector("#handoff-reason-wrap");
      const input = overlay.querySelector("#handoff-reason");
      if (wrap.hidden) {
        wrap.hidden = false;
        return input.focus();
      }
      if (!input.value.trim()) return input.focus();
      act(() => api.rejectCashHandoff(handoff.id, input.value.trim()));
    });
  }

  // Asked together and shown together (firstPaint.js). A saved copy of the page is drawn at once; then only what changed.
  const loadAll = () => Promise.all([loadInbox(), loadAvailable(), loadSheets(), loadShortfalls(), loadExcelBalance(), loadOld()]);
  async function open() {
    // a saved copy that is slow to come (an iPhone's storage can hang) does not hold the live answers back
    const copy = await Promise.race([peekCache(COPY), new Promise((resolve) => setTimeout(resolve, 250))]);
    if (copy) {
      saved = copy;
      await loadAll();
      saved = null;
      Object.assign(drawn, copy);
      copyShown = true;
      container.classList.add("is-copy");
    }
    return copyShown;
  }
  async function refresh() {
    firstRound = true;
    await loadAll();
    firstRound = false;
    container.classList.remove("is-copy");
  }
  const live = open().then((shown) => (shown ? { rest: refresh() } : refresh().then(() => ({ rest: null }))));
  if (focusHandoffId && !change) openHandoffSheet(Number(focusHandoffId)); // it asks for itself
  await showWhenReady(container, [live]);
  if (handover || change) await (await live).rest; // what is opened by itself is opened on the live answer
  if (!container.isConnected) return; // left meanwhile
  if (old) container.querySelector("#old-section:not([hidden])")?.scrollIntoView({ block: "start" });
  if (change) {
    const h = await api.getCashHandoff(change).catch(() => null);
    if (h?.can_change) await startChange(h);
  }
  // From the Home card "Hand over today's cash": straight to the one confirm step when there is cash and one place to give it.
  else if (handover && !focusHandoffId) availableEl.querySelector("#handoff-submit-all:not([disabled])")?.click();
}
