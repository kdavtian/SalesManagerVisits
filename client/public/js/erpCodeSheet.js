// "This customer has no Excel code. Give it 10256?" (plan step X3b, owner 2026-12-25: after an order is submitted for a customer without an
// ERP code the app suggests the next free code; the user accepts it or types their own; an order cannot be confirmed without a code).
// One sheet for every place that gives a code: the order screen right after saving, the draft's Submit / the confirm button in the order
// sheet, and the customer card's "No Excel code" chip. The caller says what saving does: save(code, { suggested, confirmOtherChannel })
// -> a promise of the code the SERVER saved (review L4b: the toast shows that one, not the typed text).
// Review M1: a code is suggested only while the Excel is stopped; while it runs the sheet asks for the Excel's own code (with the search of
// the Excel's customers no app customer has yet). A taken code (409 erp_id_taken) shows the fresh suggestion next to the buttons.
// Review L6: a typed code of an Excel customer of another channel asks "link anyway?" first (409 erp_id_other_channel).
import { api } from "./api.js";
import { activateCombobox, activateDialog, erpCustomerMatches, escapeHtml, formatAmd, channelDisplayLabel } from "./util.js";
import { t } from "./i18n.js";

// Resolves the code that was saved, or null for "Later" / closed.
export function openErpCodeSheet({ save }) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `
      <div class="sheet erp-code-sheet">
        <h2>${t("erp_code_sheet_title")}</h2>
        <p class="erp-code-q" id="erp-code-q">${escapeHtml(t("loading"))}</p>
        <p class="muted" id="erp-code-hint" hidden></p>
        <form id="erp-code-form" hidden>
          <label class="erp-suggest-wrap">${t("erp_code_input")}
            <input type="text" name="erp_code" id="erp-code-input" autocomplete="off" maxlength="32" />
            <div class="erp-suggest-list" id="erp-code-suggest" hidden></div>
          </label>
        </form>
        <p class="form-error" id="erp-code-error" role="alert" hidden></p>
        <div class="erp-code-actions">
          <button type="button" class="btn btn-primary btn-block" id="erp-code-give" disabled></button>
          <button type="button" class="btn btn-block" id="erp-code-other">${t("erp_code_type_other")}</button>
          <button type="submit" form="erp-code-form" class="btn btn-primary btn-block" id="erp-code-save" hidden>${t("erp_code_save")}</button>
          <button type="button" class="btn btn-block" id="erp-code-later">${t("erp_code_later")}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay, { onEscape: () => dismiss() });

    const $ = (sel) => overlay.querySelector(sel);
    const giveBtn = $("#erp-code-give");
    const otherBtn = $("#erp-code-other");
    const saveBtn = $("#erp-code-save");
    const form = $("#erp-code-form");
    const input = $("#erp-code-input");
    const errorEl = $("#erp-code-error");
    let suggestion = null;
    let busy = false;

    let done = false;
    function close(result) {
      if (done) return;
      done = true;
      overlay.remove();
      resolve(result);
    }
    // Later / Escape / a tap outside while a save is in flight would resolve "cancelled" although the code is being given and drafts may be
    // submitted (Codex on #830): dismissing waits for the save, whose result then reaches the caller.
    const dismiss = () => {
      if (!busy) close(null);
    };
    function openTyping() {
      form.hidden = false;
      saveBtn.hidden = false;
      otherBtn.hidden = true;
      giveBtn.classList.remove("btn-primary");
    }
    function showSuggestion(code) {
      suggestion = code;
      $("#erp-code-q").innerHTML = escapeHtml(t("erp_code_sheet_q")).replace("{next}", `<strong>${escapeHtml(code)}</strong>`);
      $("#erp-code-hint").textContent = t("erp_code_sheet_hint").replace("{next}", code);
      $("#erp-code-hint").hidden = false;
      giveBtn.textContent = t("erp_code_give").replace("{next}", code);
      giveBtn.hidden = false;
      giveBtn.disabled = false;
      if (!input.value) input.placeholder = code;
    }
    // The Excel runs (or no suggestion could be made): type the Excel's code, no Give button.
    function showTypeOnly() {
      suggestion = null;
      $("#erp-code-q").textContent = t("erp_code_type_excel");
      $("#erp-code-hint").hidden = true;
      giveBtn.hidden = true;
      openTyping();
    }
    function showError(message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    async function run(code, { confirmOtherChannel = false } = {}) {
      if (busy) return; // a double tap saves once
      const value = String(code ?? "").trim();
      if (!value) {
        showError(t("erp_customer_id_required"));
        input.focus();
        return;
      }
      busy = true;
      errorEl.hidden = true;
      overlay.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        const saved = await save(value, { suggested: suggestion, confirmOtherChannel });
        close(saved || value);
      } catch (err) {
        busy = false;
        overlay.querySelectorAll("button").forEach((b) => (b.disabled = false));
        // the Excel customer is another channel's: the person decides (the right stays theirs)
        if (err.body?.code === "erp_id_other_channel" && !confirmOtherChannel) {
          if (confirm(t("erp_code_other_channel").replace("{channel}", channelDisplayLabel(err.body.channel)))) return run(value, { confirmOtherChannel: true });
          return;
        }
        // taken meanwhile (or the reserved 10000): the server's fresh next free code becomes the one offered (only while the Excel is stopped)
        if (err.body?.suggestion) showSuggestion(err.body.suggestion);
        if (!suggestion) giveBtn.hidden = true;
        showError(err.message);
      }
    }

    api
      .getNextErpId()
      .then((r) => (r.erp_customer_id ? showSuggestion(r.erp_customer_id) : showTypeOnly()))
      .catch((err) => {
        // no suggestion (offline, a role without it): typing a code still works
        showTypeOnly();
        showError(err.message);
      });

    // "Type another" can also pick a customer the Excel already has: its name or code, as the old draft sheet did
    const suggestList = $("#erp-code-suggest");
    let excelOptions = null;
    function renderExcelOptions() {
      const q = input.value.trim().toLowerCase();
      const matches = q && excelOptions ? excelOptions.filter((r) => erpCustomerMatches(r, q)).slice(0, 30) : [];
      suggestList.innerHTML = matches
        .map((r) => `<div class="erp-suggest-item" data-id="${escapeHtml(r.erp_customer_id)}"><span>${escapeHtml(r.customer_name || r.erp_customer_id)} · ${escapeHtml(r.erp_customer_id)}</span>${r.debt_amd > 0 ? `<span class="muted">${formatAmd(r.debt_amd)}</span>` : ""}</div>`)
        .join("");
      suggestList.hidden = !matches.length;
    }
    input.addEventListener("focus", () => {
      excelOptions ??= [];
      api.getUnlinkedErpCustomers().then((rows) => (excelOptions = rows), () => {});
    }, { once: true });
    input.addEventListener("input", renderExcelOptions);
    input.addEventListener("blur", () => setTimeout(() => (suggestList.hidden = true), 150));
    activateCombobox(input, suggestList, (item) => {
      input.value = item.dataset.id;
    });

    giveBtn.addEventListener("click", () => run(suggestion));
    otherBtn.addEventListener("click", () => {
      openTyping();
      input.focus();
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      run(input.value);
    });
    $("#erp-code-later").addEventListener("click", dismiss);
    overlay.addEventListener("click", (e) => e.target === overlay && dismiss());
  });
}

// After a code was given: what happened to the customer's waiting drafts (review L3; X3b-final 1) -- [{ order_code, submitted, credit_status,
// approval_status, waiting_for_placer, error }]. Returns the text for a toast, and a popup (stayedHtml) whenever a draft stayed a draft or a
// submitted one still waits for a credit-limit / price-change approval.
export function draftsOutcome(drafts) {
  const list = Array.isArray(drafts) ? drafts : [];
  const sent = list.filter((d) => d.submitted);
  const stayed = list.filter((d) => !d.submitted);
  const waits = (d) => [d.credit_status === "pending" ? t("erp_code_draft_credit_pending") : "", d.approval_status === "pending" ? t("erp_code_draft_price_pending") : ""].filter(Boolean);
  const sentWaiting = sent.filter((d) => waits(d).length);
  const row = (d, why) => `<li><strong>${escapeHtml(d.order_code ?? `#${d.id}`)}</strong>: ${escapeHtml(why)}</li>`;
  return {
    text: sent.length ? t("erp_code_drafts_submitted").replace("{n}", sent.length) : "",
    stayedHtml:
      (stayed.length ? `<h3>${escapeHtml(t("erp_code_drafts_stayed"))}</h3><ul>${stayed.map((d) => row(d, d.waiting_for_placer ? t("erp_code_draft_waits_placer") : d.error ?? "")).join("")}</ul>` : "") +
      (sentWaiting.length ? `<h3>${escapeHtml(t("erp_code_drafts_sent_waiting"))}</h3><ul>${sentWaiting.map((d) => row(d, waits(d).join(" · "))).join("")}</ul>` : ""),
  };
}
