// Box weights that cannot be right (owner, 2026-12-28): one bottle's weight on the card where the box's belongs makes the cost half of what it
// is. The sheet lists them with the cost before -> after and corrects the chosen ones together. Server: products/packWeights.js.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { packWeightProblem } from "../../shared/packWeight.js";
import { activateDialog, escapeHtml, formatAmd, showToast } from "../../util.js";
import { parseAmount } from "../../purchaseNumbers.js";

const kgText = (n) => `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 3 })} ${t("cc_kg")}`;
const amd = (n) => (n ? formatAmd(Math.round(n)) : "—");
const margin = (silver, cost) => (silver > 0 && cost > 0 ? `${Math.round((1 - cost / silver) * 100)} %` : "");

/** onChanged() once the sheet is closed, when something was corrected: the screen under it draws itself again. */
export async function openPackWeightsSheet({ onChanged } = {}) {
  let changed = false;
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet pw-sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  const sheet = overlay.firstElementChild;
  const closed = new MutationObserver(() => {
    if (overlay.isConnected) return;
    closed.disconnect();
    if (changed) onChanged?.();
  });
  closed.observe(document.body, { childList: true });
  const head = `<button type="button" class="icon-btn sheet-close-x" data-close aria-label="${escapeHtml(t("close"))}">${icons.close}</button><h2>${escapeHtml(t("pw_title"))}</h2>`;
  const wireClose = () => sheet.querySelector("[data-close]").addEventListener("click", () => overlay.remove());

  async function load() {
    let list;
    try {
      ({ products: list } = await api.listPackWeights());
    } catch (err) {
      sheet.innerHTML = `${head}<p class="form-error">${escapeHtml(err.message)}</p>`;
      return wireClose();
    }
    const known = list.filter((p) => p.suggested_kg && !p.excel_locked);
    const typed = list.filter((p) => !p.suggested_kg || p.excel_locked);
    const name = (p) => escapeHtml([p.brand, p.name, p.unit].filter(Boolean).join(" "));
    const row = (p) => {
      const loss = p.silver_price_amd > 0 && p.landing_new_amd >= p.silver_price_amd;
      return `<label class="pw-row"><input type="checkbox" data-id="${p.id}" data-kg="${p.suggested_kg}" checked />
        <span class="pw-main"><strong>${name(p)}</strong>
          <span class="muted">${kgText(p.pack_netto_kg)} → <b>${kgText(p.suggested_kg)}</b> · <span class="pw-n">${Number(p.items_per_pack)} ${escapeHtml(t("warehouse_pcs_suffix"))}</span></span></span>
        <span class="pw-cost"><span><span class="muted">${amd(p.landing_cost_amd)} →</span> <strong>${amd(p.landing_new_amd)}</strong></span>
          <span class="${loss ? "ppc-worse" : "muted"}">${escapeHtml(margin(p.silver_price_amd, p.landing_cost_amd))} → ${escapeHtml(margin(p.silver_price_amd, p.landing_new_amd))}</span></span></label>`;
    };
    sheet.innerHTML = `${head}
      ${list.length ? "" : `<p class="empty-state">${escapeHtml(t("pw_none"))}</p>`}
      ${known.length ? `<p class="muted pw-intro">${escapeHtml(t("pw_intro"))}</p><div class="pw-list">${known.map(row).join("")}</div>
        <div class="sheet-actions"><button type="button" class="btn btn-primary" data-fix></button></div>` : ""}
      ${typed.length ? `<h3 class="section-title section-title-tight">${escapeHtml(t("pw_check"))}</h3><div class="pw-list">${typed
        .map((p) => `<div class="pw-row pw-typed" data-typed="${p.id}"><span class="pw-main"><strong>${name(p)}</strong><span class="muted">${kgText(p.pack_netto_kg)} · <span class="pw-n">${Number(p.items_per_pack)} ${escapeHtml(t("warehouse_pcs_suffix"))}</span></span></span>
          ${p.excel_locked ? `<span class="muted pw-main">${escapeHtml(t("pw_excel"))}</span>` : `<input inputmode="decimal" autocomplete="off" placeholder="${escapeHtml(t("cc_kg"))}" aria-label="${escapeHtml(`${t("pw_box_kg")}: ${[p.brand, p.name, p.unit].filter(Boolean).join(" ")}`)}" />
          <button type="button" class="btn" data-save>${escapeHtml(t("save"))}</button>`}<button type="button" class="link-btn" data-right>${escapeHtml(t("pw_right"))}</button></div>`)
        .join("")}</div>` : ""}
      <p class="form-error" data-error role="alert" hidden></p>`;
    wireClose();
    const error = sheet.querySelector("[data-error]");
    const send = async (btn, items) => {
      btn.disabled = true;
      error.hidden = true;
      try {
        const { updated } = await api.correctPackWeights(items);
        showToast(t("pw_done").replace("{n}", updated));
        changed = true;
        await load();
      } catch (err) {
        btn.disabled = false;
        error.textContent = err?.body?.code === "weight_unlikely" ? t("pw_unlikely") : err.message;
        error.hidden = false;
      }
    };
    const fix = sheet.querySelector("[data-fix]");
    if (fix) {
      const chosen = () => [...sheet.querySelectorAll("[data-kg]:checked")].map((c) => ({ id: Number(c.dataset.id), kg: Number(c.dataset.kg) }));
      const paint = () => {
        const n = chosen().length;
        fix.textContent = t("pw_fix").replace("{n}", n);
        fix.disabled = !n;
      };
      paint();
      sheet.querySelector(".pw-list").addEventListener("change", paint);
      fix.addEventListener("click", () => send(fix, chosen()));
    }
    sheet.querySelectorAll("[data-typed]").forEach((r) => {
      const p = typed.find((x) => String(x.id) === r.dataset.typed);
      r.querySelector("[data-save]")?.addEventListener("click", (e) => {
        const kg = parseAmount(r.querySelector("input").value);
        if (!(kg > 0)) return r.querySelector("input").focus();
        send(e.currentTarget, [{ id: p.id, kg }]);
      });
      r.querySelector("[data-right]").addEventListener("click", (e) => send(e.currentTarget, [{ id: p.id, kg: p.pack_netto_kg }]));
    });
  }
  await load();
}

/** Under a box-weight field: a weight that cannot be right is said at once, with the likely one to tap. figures() -> the product's three figures. */
export function weightWarningHtml(figures, { locked = false } = {}) {
  const problem = packWeightProblem(figures);
  if (!problem) return "";
  return `<span class="pw-warn" role="note">${escapeHtml(t("pw_warn"))}${problem.suggested && !locked ? ` <button type="button" class="link-btn" data-kg-suggest="${problem.suggested}">${escapeHtml(kgText(problem.suggested))}</button>` : ""}</span>`;
}
