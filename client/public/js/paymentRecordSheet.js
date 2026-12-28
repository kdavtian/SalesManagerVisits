// Record a payment in Cashflow / take it out again (owner, 2026-12-28; docs/money-plan.md M2; accountant, CEO, admin). The mark every payment
// carries, the "record these" sheet, the question when the same money may be in Cashflow already, and the warning before taking it out.
// Server: money/paymentRecording.js.
import { api } from "./api.js";
import { hasText, t } from "./i18n.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, labelColon, showToast } from "./util.js";

const fill = (key, vars) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, () => String(v)), t(key));
export const recordErrorText = (err) => (hasText(`rec_err_${err.body?.code}`) ? t(`rec_err_${err.body.code}`) : err.message);

/** "Recorded" / "Not recorded". An older server does not say it: its Excel answer stands. */
export function recordBadgeHtml(p) {
  if (p.status === "rejected") return "";
  const on = p.recorded ?? (p.in_excel || p.approved_from_erp);
  return ` <span class="badge ${on ? "badge-success" : "badge-neutral"}">${t(on ? "rec_yes" : "rec_no")}</span>`;
}

function sheet(html) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay rec-overlay";
  overlay.innerHTML = `<div class="sheet">${html}</div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  overlay.querySelector("[data-cancel]")?.addEventListener("click", () => overlay.remove());
  const errorEl = overlay.querySelector(".form-error");
  return {
    overlay,
    fail(text) {
      errorEl.textContent = text;
      errorEl.hidden = false;
    },
    clear: () => (errorEl.hidden = true),
  };
}

/** One payment, from its card: recorded at once (it can be taken out again); asks only when Cashflow may hold the same money already. */
export async function recordOne(p, onDone) {
  const done = (r) => {
    showToast(fill("rec_done", { desk: r.recorded[0].desk ?? "" }));
    return onDone();
  };
  try {
    return await done(await api.recordPayments([p.id]));
  } catch (err) {
    if (err.body?.code !== "held") throw err;
    askSameMoney(p, err.body.rows ?? [], err.body.excel ?? [], done);
  }
}

// Rows of this customer around the day: is it one (or several) of them, or other money?
// The old Excel's rows (money from before it stopped) are only shown: if it is one of them, there is nothing to record.
function askSameMoney(p, rows, excel, done) {
  const amount = Math.round(Number(p.amount_amd));
  const { overlay, fail, clear } = sheet(`
    <h2>${t("rec_same_title")}</h2>
    <p>${fill("rec_same_text", { name: escapeHtml(p.customer_name_snapshot), amount: formatAmd(amount) })}</p>
    <div class="rec-rows">${rows
      .map((r) => `<label class="rec-row"><input type="checkbox" value="${r.id}" data-free="${r.free}" /><span class="rec-row-main">${formatDateDMY(r.date)}<span class="muted">${escapeHtml([r.account, r.info].filter(Boolean).join(" · "))}</span></span><strong class="text-amount">${formatAmd(r.free)}</strong></label>`)
      .join("")}${excel.map((r) => `<div class="rec-row rec-row-excel"><span class="rec-row-main">${formatDateDMY(r.date)}<span class="muted">${t("rec_same_excel")}</span></span><strong class="text-amount">${formatAmd(r.amount)}</strong></div>`).join("")}</div>
    ${excel.length ? `<p class="muted">${t("rec_same_excel_hint")}</p>` : ""}
    <p class="form-error" hidden></p>
    <div class="sheet-actions sheet-actions-stack">
      <button type="button" class="btn btn-primary" data-same disabled ${rows.length ? "" : "hidden"}>${t("rec_same_yes")}</button>
      <button type="button" class="btn" data-other>${t("rec_same_no")}</button>
      <button type="button" class="btn" data-cancel>${t("cancel")}</button>
    </div>`);
  const same = overlay.querySelector("[data-same]");
  const picked = () => [...overlay.querySelectorAll(".rec-row input:checked")];
  overlay.querySelector(".rec-rows").addEventListener("change", () => {
    clear();
    same.disabled = picked().reduce((s, el) => s + Math.round(Number(el.dataset.free)), 0) < amount;
  });
  const send = async (answer) => {
    const buttons = overlay.querySelectorAll("button");
    buttons.forEach((b) => (b.disabled = true));
    try {
      const r = await api.recordPayments([p.id], { answer, row_ids: answer === "in_cashflow" ? picked().map((el) => Number(el.value)) : undefined });
      overlay.remove();
      await done(r);
    } catch (err) {
      buttons.forEach((b) => (b.disabled = false));
      fail(recordErrorText(err));
    }
  };
  same.addEventListener("click", () => send("in_cashflow"));
  overlay.querySelector("[data-other]").addEventListener("click", () => send("add_row"));
}

/** Several ticked payments: one sheet with the total, one button. Those that need an answer are said, and are done from their card. */
/** The server records at most this many in one go (APPROVE_MANY_MAX); more = the first ones, the sheet says how many. */
export const RECORD_MAX = 200;
export function openRecordMany(all, onDone) {
  const rows = all.slice(0, RECORD_MAX);
  const total = rows.reduce((s, p) => s + Number(p.amount_amd), 0);
  const { overlay, fail } = sheet(`
    <h2>${t("rec_title")}</h2>
    <p class="handover-sheet-total"><strong>${fill("handoff_items_n", { n: rows.length })}</strong> <strong class="text-amount">${formatAmd(total)}</strong></p>
    <p class="muted">${t("rec_hint")}</p>
    <p class="form-error" hidden></p>
    <div class="sheet-actions"><button type="button" class="btn" data-cancel>${t("cancel")}</button><button type="button" class="btn btn-primary" data-go>${fill("rec_n", { n: rows.length })}</button></div>`);
  overlay.querySelector("[data-go]").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const r = await api.recordPayments(rows.map((p) => p.id)).catch((err) => {
        if (rows.length === 1 && err.body?.code === "held") return { recorded: [], failed: [err.body] };
        throw err;
      });
      overlay.remove();
      const ask = r.failed.filter((f) => f.code === "held").length;
      const other = r.failed.length - ask;
      showToast([fill("rec_done_n", { n: r.recorded.length }), ask ? fill("rec_ask_n", { n: ask }) : "", other ? fill("rec_failed_n", { n: other }) : ""].filter(Boolean).join(" "), { ms: r.failed.length ? 7000 : 3000 });
      onDone();
    } catch (err) {
      btn.disabled = false;
      fail(recordErrorText(err));
    }
  });
}

/** The warning: what leaves which desk, what it does to the rep's collected money, a reason, and an explicit button. */
export async function openUnrecord(p, onDone) {
  const w = await api.getUnrecord(p.id);
  const line = (label, value) => `<div class="rec-line"><span class="muted">${label}</span><strong>${value}</strong></div>`;
  const { overlay, fail, clear } = sheet(`
    <h2>${t("rec_out_title")}</h2>
    <p>${t(w.stays ? "rec_out_stays" : "rec_out_text")}</p>
    <div class="rec-lines">
      ${line(t("rec_amount"), formatAmd(w.amount))}
      ${w.desk ? line(t("rec_desk"), escapeHtml(w.desk)) : ""}
      ${w.rep && w.collected_before !== null && w.collected_after !== w.collected_before ? line(`${t("rec_collected")} · ${escapeHtml(w.rep)} · ${w.month.slice(5)}.${w.month.slice(0, 4)}`, `${formatAmd(w.collected_before)} → ${formatAmd(w.collected_after)}`) : ""}
    </div>
    <label class="rec-reason">${t("rec_reason")}${labelColon()}<input maxlength="300" autocomplete="off" /></label>
    <p class="form-error" hidden></p>
    <div class="sheet-actions"><button type="button" class="btn" data-cancel>${t("cancel")}</button><button type="button" class="btn btn-danger" data-go>${t("rec_out")}</button></div>`);
  const reason = overlay.querySelector(".rec-reason input");
  reason.addEventListener("input", clear);
  overlay.querySelector("[data-go]").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (reason.value.trim().length < 3) {
      fail(t("payment_reason_required"));
      return reason.focus();
    }
    btn.disabled = true;
    try {
      await api.unrecordPayment(p.id, { reason: reason.value.trim(), amount: w.amount });
      overlay.remove();
      showToast(t("rec_out_done"));
      await onDone();
    } catch (err) {
      btn.disabled = false;
      fail(recordErrorText(err));
    }
  });
}
