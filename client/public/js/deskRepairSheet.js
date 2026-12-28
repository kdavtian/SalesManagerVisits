// December's cash desks made right (docs/money-plan.md M3; server money/deskRepair.js): each desk before and after, the payments that change
// desk, a warning when somebody already typed moves between these desks, and one explicit button. Opened from Bank & cash desks > Cash desks.
import { api } from "./api.js";
import { t } from "./i18n.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, showToast } from "./util.js";

const fill = (key, vars) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, () => String(v)), t(key));

export const deskRepairCardHtml = (r) =>
  r?.count
    ? `<div class="bk-line dr-card"><strong>${escapeHtml(fill("dr_card", { n: r.count, amount: formatAmd(r.amount) }))}</strong>
        <div class="bk-actions"><button type="button" class="btn btn-primary" id="bd-repair">${t("dr_show")}</button></div></div>`
    : "";

/** The numbers are asked for again on the tap: what is agreed to is what stands now. */
export async function openDeskRepair(onDone) {
  const r = await api.getDeskRepair();
  if (!r.count) return onDone();
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  const line = (main, sub, amount) => `<div class="rec-row"><span class="rec-row-main">${main}<span class="muted">${sub}</span></span><strong class="text-amount">${amount}</strong></div>`;
  const warning = (key, moves, n) =>
    n
      ? `<div class="dr-warn"><strong>${t("dr_typed_title")} (${n})</strong><p>${t(key)}</p>${moves.map((x) => line(`${formatDateDMY(x.date)} · ${escapeHtml(x.desk)}`, escapeHtml([x.category, x.info].filter(Boolean).join(" · ")), formatAmd(x.amount))).join("")}${n > moves.length ? `<p class="muted">${escapeHtml(fill("dr_more", { n: n - moves.length }))}</p>` : ""}</div>`
      : "";
  overlay.innerHTML = `<div class="sheet">
    <h2>${t("dr_title")}</h2>
    <p>${t("dr_text")}</p>
    <div class="dr-desks">${r.desks
      .map((d) => `<div class="dr-desk"><strong>${escapeHtml(d.name)}</strong><span><span class="muted">${formatAmd(d.before)}</span> → <strong class="${d.after < 0 ? "dr-minus" : ""}">${formatAmd(d.after)}</strong></span></div>`)
      .join("")}</div>
    ${warning("dr_typed_text", r.typed, r.typed_n)}
    ${warning("dr_excel_text", r.in_excel, r.in_excel_n)}
    <details class="dr-list"><summary>${escapeHtml(fill("dr_rows", { n: r.count }))}</summary>${r.rows
      .map((x) => line(`${formatDateDMY(x.date)} · ${escapeHtml(x.customer)}`, `${escapeHtml(x.from ?? "—")} → ${escapeHtml(x.to)}`, formatAmd(x.amount)))
      .join("")}</details>
    <p class="form-error" hidden></p>
    <div class="sheet-actions"><button type="button" class="btn" data-cancel>${t("cancel")}</button><button type="button" class="btn btn-primary" data-go>${t("dr_go")}</button></div>
  </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  overlay.querySelector("[data-cancel]").addEventListener("click", () => overlay.remove());
  overlay.querySelector("[data-go]").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const { moved } = await api.repairDesks(r.seen);
      overlay.remove();
      showToast(fill("dr_done", { n: moved }));
      onDone();
    } catch (err) {
      const el = overlay.querySelector(".form-error");
      el.textContent = err.body?.code === "changed" ? t("dr_changed") : err.message;
      el.hidden = false;
      btn.disabled = err.body?.code === "changed"; // the numbers above are old: close and look again
      if (btn.disabled) onDone();
    }
  });
}
