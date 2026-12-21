// The opening of a product's cost ledger in "How this cost was built" (plan step C4, owner decision C-2, 2026-12-21; server
// products/costOpening.js, PUT /api/products/:id/cost-opening): the average the stock before the first purchase is valued at, the pieces it
// values, where it came from (Excel's snapshot of the day the ledger got its base, the first purchase, or a correction: who, when, why), and
// for admin, CEO and accountant (roles.js canEditCostModel) "Correct" / "Set the opening": an amount and the reason, required. The server
// replays the product's chain from it and sends the sheet again; this module only shows and sends. Every change is listed under "Opening
// changes", folded like the average's "Changes".
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { bindAmdInput, escapeHtml, formatAmd, formatDateTime, formatDayMonth } from "../../util.js";
import { state } from "../../state.js";
import { canEditCostModel } from "../../shared/roles.js";

const NOTE_MAX = 500;
const KINDS = ["snapshot", "first_receipt", "corrected"];
const amd = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : formatAmd(Math.round(Number(v))));
const pieces = (v) => `${Number(v).toLocaleString("en-US", { maximumFractionDigits: 3 })} ${t("pcs_short")}`;
const dayOf = (iso) => (iso ? formatDayMonth(new Date(iso), { year: true }) : "");
const SOURCE_WORD = { workbook: "pc_src_excel", calculated: "pc_src_calculated", estimated: "pc_src_estimated", purchases: "pc_src_purchases", opening: "pc_src_opening" };
const sourceWord = (s) => t(SOURCE_WORD[s] ?? "pc_src_excel");
const row = (label, value) => `<div class="pch-row"><span class="pch-label">${label}</span><span class="pch-value">${value}</span></div>`;

/** The person may correct the opening (the server says so too: can_edit_opening). */
export const editsOpening = (h) => canEditCostModel(state.user?.role) && h.can_edit_opening !== false;

function originText(o) {
  if (o.source === "corrected") {
    return t("pch_opening_corrected").replace("{name}", o.set_by_name ?? t("pch_by_app")).replace("{date}", dayOf(o.set_at ?? o.taken_at));
  }
  if (o.source === "snapshot") return t("pch_opening_snapshot").replace("{source}", sourceWord(o.landing_source)).replace("{date}", dayOf(o.taken_at));
  return t("pch_opening_from").replace("{source}", sourceWord(o.landing_source)).replace("{date}", dayOf(o.taken_at));
}

function formHtml(has) {
  return `<form class="pch-op-form" data-pch-op-form hidden novalidate>
    <label>${escapeHtml(t(has ? "pch_op_new_value" : "pch_op_value"))}
      <input name="avg_amd" data-pch-op-amount aria-describedby="pch-op-err-amount" required />
      <small class="form-error pcost-in-err" id="pch-op-err-amount" role="alert" hidden></small></label>
    <label>${escapeHtml(t("pch_op_note"))}
      <textarea name="note" rows="2" maxlength="${NOTE_MAX}" data-pch-op-note aria-describedby="pch-op-err-note" placeholder="${escapeHtml(t("pch_op_note_hint"))}" required></textarea>
      <small class="form-error pcost-in-err" id="pch-op-err-note" role="alert" hidden></small></label>
    <p class="muted pch-small">${escapeHtml(t("pch_op_effect"))}</p>
    <p class="form-error pch-op-error" data-pch-op-error role="alert" hidden></p>
    <div class="sheet-actions">
      <button type="button" class="btn" data-pch-op-cancel>${escapeHtml(t("cancel"))}</button>
      <button type="submit" class="btn btn-primary" data-pch-op-save>${escapeHtml(t("save"))}</button>
    </div>
  </form>`;
}

function logHtml(log) {
  if (!log?.length) return "";
  return `<details class="pch-changes pch-op-log" data-pch-op-log>
    <summary>${escapeHtml(t("pch_op_changes").replace("{n}", String(log.length)))}</summary>
    <ul class="pch-change-list">${log
      .map(
        (c) => `<li>
          <div class="pch-row"><span class="pch-label">${escapeHtml(t(`pch_op_kind_${KINDS.includes(c.kind) ? c.kind : "corrected"}`))}</span>
            <span class="pch-value">${c.avg_before === null || c.avg_before === undefined ? "" : `${amd(c.avg_before)} → `}<strong>${amd(c.avg_after)}</strong></span></div>
          ${c.qty_after !== null && c.qty_after !== undefined ? `<div class="muted pch-small">${escapeHtml(t("pch_op_qty"))}: ${escapeHtml(pieces(c.qty_after))}</div>` : ""}
          ${c.note && c.kind === "corrected" ? `<div class="pch-small pch-op-note">${escapeHtml(c.note)}</div>` : ""}
          <div class="muted pch-small">${escapeHtml(formatDateTime(c.changed_at, { year: true }))} · ${escapeHtml(c.changed_by_name ?? t("pch_by_app"))}</div>
        </li>`
      )
      .join("")}</ul>
  </details>`;
}

/** The "Start" block of the sheet (always shown: a product with no purchase yet has its opening too, or says it has none). */
export function openingHtml(h) {
  const o = h.opening;
  const has = Boolean(o && o.avg_amd !== null && o.avg_amd !== undefined);
  const edit = editsOpening(h);
  const lines = [];
  if (has) {
    lines.push(row(escapeHtml(t("pch_opening_avg")), `<strong data-pch-op-value>${amd(o.avg_amd)}</strong>`));
    if (o.qty !== null && o.qty !== undefined) lines.push(row(escapeHtml(t("pch_op_qty")), escapeHtml(pieces(o.qty))));
    lines.push(`<p class="muted pch-small" data-pch-op-origin="${escapeHtml(o.source ?? "")}">${escapeHtml(originText(o))}</p>`);
    if (o.source === "corrected" && o.note) lines.push(`<p class="pch-small pch-op-note" data-pch-op-note-shown>“${escapeHtml(o.note)}”</p>`);
  } else {
    lines.push(`<p class="muted pch-small" data-pch-op-none>${escapeHtml(t(h.layers?.length ? "pch_opening_none" : "pch_op_missing"))}</p>`);
  }
  const button = edit
    ? `<button type="button" class="btn pch-op-btn" data-pch-op-open aria-expanded="false">${escapeHtml(t(has ? "pch_op_correct" : "pch_op_set"))}</button>`
    : "";
  return `<div class="pch-opening" data-pch-opening>
    <h3 class="pch-sub">${escapeHtml(t("pch_opening"))}</h3>
    ${lines.join("")}
    ${button}
    ${edit ? formHtml(has) : ""}
    ${logHtml(h.opening_log)}
  </div>`;
}

/**
 * Wires the block's "Correct" form inside `root` (the sheet's body). h: the sheet's data; onSaved(newSheet): the server's sheet after the
 * correction (the caller renders it again).
 */
export function wireOpening(root, h, productId, onSaved) {
  const open = root.querySelector("[data-pch-op-open]");
  const form = root.querySelector("[data-pch-op-form]");
  if (!open || !form) return;
  const amountInput = form.querySelector("[data-pch-op-amount]");
  const amount = bindAmdInput(amountInput);
  const note = form.querySelector("[data-pch-op-note]");
  const errorEl = form.querySelector("[data-pch-op-error]");
  const save = form.querySelector("[data-pch-op-save]");
  // the value the person saw: the server refuses the save if someone changed it since (409 opening_changed)
  let seen = h.opening && h.opening.avg_amd !== null && h.opening.avg_amd !== undefined ? Math.round(Number(h.opening.avg_amd)) : null;
  const fieldError = (input, id, text) => {
    const el = form.querySelector(`#${id}`);
    el.textContent = text ?? "";
    el.hidden = !text;
    if (text) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  };
  const showError = (text) => {
    errorEl.textContent = text ?? "";
    errorEl.hidden = !text;
  };
  const toggle = (show) => {
    form.hidden = !show;
    open.hidden = show;
    open.setAttribute("aria-expanded", String(show));
    if (show) {
      if (seen !== null && amount.get() === null) amount.set(seen);
      amountInput.focus();
      form.scrollIntoView({ block: "nearest" });
    } else open.focus();
  };
  // a field's error goes as soon as the person types in it
  amountInput.addEventListener("input", () => fieldError(amountInput, "pch-op-err-amount", null));
  note.addEventListener("input", () => fieldError(note, "pch-op-err-note", null));
  open.addEventListener("click", () => toggle(true));
  form.querySelector("[data-pch-op-cancel]").addEventListener("click", () => {
    showError("");
    toggle(false);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    showError("");
    const value = amount.get();
    const why = note.value.trim();
    fieldError(amountInput, "pch-op-err-amount", value && value > 0 ? null : t("pch_op_err_amount"));
    fieldError(note, "pch-op-err-note", why ? null : t("pch_op_err_note"));
    if (!(value > 0) || !why) return;
    save.disabled = true;
    save.setAttribute("aria-busy", "true");
    try {
      const next = await api.correctCostOpening(productId, { avg_amd: value, note: why, seen_avg: seen });
      onSaved(next);
    } catch (err) {
      // the typing stays; a change made by someone else since shows the value now (saving again replaces it knowingly)
      if (err?.body?.code === "opening_changed") {
        try {
          const now = await api.getProductCostHistory(productId);
          seen = now.opening && now.opening.avg_amd !== null ? Math.round(Number(now.opening.avg_amd)) : null;
          showError(t("pch_op_err_changed").replace("{amd}", amd(seen)));
        } catch {
          showError(t("pch_op_err_changed").replace("{amd}", "—"));
        }
      } else if (err?.body?.code === "note_required") fieldError(note, "pch-op-err-note", t("pch_op_err_note"));
      else if (err?.body?.code === "bad_amount") fieldError(amountInput, "pch-op-err-amount", t("pch_op_err_amount"));
      else showError(err instanceof TypeError ? t("pch_op_err_offline") : err?.message || t("pch_op_err_offline"));
    } finally {
      save.disabled = false;
      save.removeAttribute("aria-busy");
    }
  });
}
