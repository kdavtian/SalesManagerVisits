// A cash expense in Cashflow (docs/money-plan.md M4; server money/expenseRecording.js): what it is, the "Record" form (what kind of expense,
// from which desk), the question when the same sum was typed by hand, and the warning before taking it out. Accountant, CEO, admin.
import { api } from "./api.js";
import { getLang, hasText, t } from "./i18n.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, formatDateTime, labelColon, showToast } from "./util.js";
import { recordBadgeHtml, recordErrorText } from "./paymentRecordSheet.js";

const errorText = (err) => (hasText(`exp_err_${err.body?.code}`) ? t(`exp_err_${err.body.code}`) : recordErrorText(err));

const fill = (key, vars) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, () => String(v)), t(key));
const named = (c, base = "name") => (getLang() === "hy" ? c[`${base}_hy`] : null) || c[base];

/** The expense's own sheet. `can`: { record, modify }. onEdit opens the form of the screen; onChange repaints its list. */
export function openExpense(e, { can, onEdit, onChange }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  document.body.appendChild(overlay);
  overlay.innerHTML = `<div class="sheet"></div>`;
  const box = overlay.firstElementChild;
  activateDialog(overlay);
  overlay.addEventListener("click", (ev) => ev.target === overlay && overlay.remove());
  const amount = formatAmd(Number(e.amount_amd));
  const fail = (text) => {
    const el = box.querySelector(".form-error");
    el.textContent = text;
    el.hidden = false;
  };
  const done = (text) => {
    overlay.remove();
    showToast(text);
    onChange();
  };
  const head = `<div class="rec-line"><span>${escapeHtml(e.purpose)}<span class="muted exp-sub">${escapeHtml(e.user_name)} · ${formatDateTime(e.created_at)}</span></span><strong>${amount}</strong></div>`;
  const lock = (on) => box.querySelectorAll("button").forEach((b) => (b.disabled = on));

  function card() {
    box.innerHTML = `<h2>${t("cash_expense")}</h2><p>${recordBadgeHtml(e)}</p>${head}
      ${e.cash_entry_id ? `<p class="muted">${[`${t("rec_in")}${labelColon()}${escapeHtml(e.recorded_desk ?? "—")}`, escapeHtml(named(e, "category") ?? ""), formatDateTime(e.recorded_at), escapeHtml(e.recorded_by_name ?? "")].filter(Boolean).join(" · ")}</p>` : ""}
      ${e.cash_entry_id && can.modify ? `<p class="muted">${t(can.record ? "exp_locked_rec" : "exp_locked")}</p>` : ""}
      <p class="form-error" hidden></p>
      <div class="sheet-actions sheet-actions-stack">
        ${can.record && !e.recorded ? `<button type="button" class="btn btn-primary" data-record>${t("rec_do")}</button>` : ""}
        ${can.record && e.cash_entry_id ? `<button type="button" class="btn" data-unrecord>${t("rec_out")}</button>` : ""}
        ${can.modify && !e.cash_entry_id ? `<button type="button" class="btn" data-edit>${t("edit_expense")}</button>` : ""}
      </div>`;
    box.querySelector("[data-edit]")?.addEventListener("click", () => {
      overlay.remove();
      onEdit();
    });
    box.querySelector("[data-record]")?.addEventListener("click", async () => {
      lock(true);
      try {
        form(await api.getExpenseChoices(e.id));
      } catch (err) {
        lock(false);
        fail(errorText(err));
      }
    });
    box.querySelector("[data-unrecord]")?.addEventListener("click", takeOut);
  }

  function form(c) {
    const groups = [...new Set(c.categories.map((x) => named(x, "group_name") ?? ""))];
    box.innerHTML = `<h2>${t("rec_title")}</h2>${head}
      <label class="exp-field">${t("exp_kind")}<select data-category><option value="">${t("exp_choose")}</option>${groups
        .map((g) => {
          const options = c.categories
            .filter((x) => (named(x, "group_name") ?? "") === g)
            .map((x) => `<option value="${x.id}"${x.id === c.category_id ? " selected" : ""}>${escapeHtml(named(x))}</option>`)
            .join("");
          return g ? `<optgroup label="${escapeHtml(g)}">${options}</optgroup>` : options;
        })
        .join("")}</select></label>
      <label class="exp-field">${t("exp_desk")}<select data-desk><option value="">${escapeHtml(c.own_desk ?? "—")}</option>${c.desks.map((d) => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join("")}</select></label>
      <p class="muted">${t("exp_desk_hint")}</p>
      <p class="form-error" hidden></p>
      <div class="sheet-actions"><button type="button" class="btn" data-back>${t("cancel")}</button><button type="button" class="btn btn-primary" data-go>${t("rec_do")}</button></div>`;
    box.querySelector("[data-back]").addEventListener("click", card);
    box.querySelector("[data-category]").addEventListener("change", () => (box.querySelector(".form-error").hidden = true));
    box.querySelector("[data-go]").addEventListener("click", () => {
      const category = box.querySelector("[data-category]");
      if (!category.value) {
        fail(t("exp_choose_kind"));
        return category.focus();
      }
      send({ category_id: Number(category.value), desk_id: Number(box.querySelector("[data-desk]").value) || null });
    });
  }

  async function send(body) {
    lock(true);
    try {
      const r = await api.recordExpense(e.id, { ...body, amount: Number(e.amount_amd) });
      done(fill("rec_done", { desk: r.desk ?? "" }));
    } catch (err) {
      lock(false);
      if (err.body?.code === "held") return same(err.body.rows, err.body.excel ?? [], body);
      fail(errorText(err));
    }
  }

  // the same sum typed by hand around the day: is it this expense?
  // (one that pays a purchase or belongs to a tender is only shown; so are the old Excel's rows, for an expense from its time)
  function same(rows, excel, body) {
    const shown = (r, sub) => `<div class="rec-row rec-row-excel"><span class="rec-row-main">${formatDateDMY(r.date)}<span class="muted">${escapeHtml([sub, r.category, r.account, r.info].filter(Boolean).join(" · "))}</span></span><strong class="text-amount">${formatAmd(r.amount)}</strong></div>`;
    const fits = rows.filter((r) => r.fits);
    const others = rows.filter((r) => !r.fits);
    box.innerHTML = `<h2>${t("rec_same_title")}</h2>${head}<p>${t(fits.length ? "exp_same_text" : "exp_same_seen")}</p>
      <div class="rec-rows">${fits
        .map((r) => `<button type="button" class="rec-row exp-same" data-row="${r.id}"><span class="rec-row-main">${formatDateDMY(r.date)}<span class="muted">${escapeHtml([r.category, r.account, r.info].filter(Boolean).join(" · "))}</span></span><strong class="text-amount">${formatAmd(r.amount)}</strong></button>`)
        .join("")}${others.map((r) => shown(r, t("exp_same_other"))).join("")}${excel.map((r) => shown(r, t("rec_same_excel"))).join("")}</div>
      ${others.length || excel.length ? `<p class="muted">${t("exp_same_counted")}</p>` : ""}
      <p class="form-error" hidden></p>
      <div class="sheet-actions sheet-actions-stack"><button type="button" class="btn" data-other>${t("rec_same_no")}</button><button type="button" class="btn" data-back>${t("cancel")}</button></div>`;
    box.querySelectorAll("[data-row]").forEach((b) => b.addEventListener("click", () => send({ answer: "in_cashflow", row_id: Number(b.dataset.row) })));
    box.querySelector("[data-other]").addEventListener("click", () => send({ ...body, answer: "add_row" }));
    box.querySelector("[data-back]").addEventListener("click", card);
  }

  function takeOut() {
    box.innerHTML = `<h2>${t("rec_out_title")}</h2><p>${t(e.row_made ? "exp_out_text" : "exp_out_stays")}</p>${head}
      <div class="rec-line"><span class="muted">${t("rec_desk")}</span><strong>${escapeHtml(e.recorded_desk ?? "—")}</strong></div>
      <label class="rec-reason">${t("rec_reason")}${labelColon()}<input maxlength="300" autocomplete="off" /></label>
      <p class="form-error" hidden></p>
      <div class="sheet-actions"><button type="button" class="btn" data-back>${t("cancel")}</button><button type="button" class="btn btn-danger" data-go>${t("rec_out")}</button></div>`;
    const reason = box.querySelector("input");
    box.querySelector("[data-back]").addEventListener("click", card);
    box.querySelector("[data-go]").addEventListener("click", async () => {
      if (reason.value.trim().length < 3) {
        fail(t("payment_reason_required"));
        return reason.focus();
      }
      lock(true);
      try {
        await api.unrecordExpense(e.id, { reason: reason.value.trim(), amount: Number(e.amount_amd) });
        done(t("rec_out_done"));
      } catch (err) {
        lock(false);
        fail(errorText(err));
      }
    });
  }
  card();
}
