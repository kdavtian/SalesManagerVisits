// "Propose this price" (owner, 2026-12-19; docs/data-simplification-plan.md step B6). Opened from the cost calculator with the product and
// the price chosen there as the new base (wholesale) price. Bronze / Silver / Gold start at TODAY's ratio of each to the base price (whole
// AMD), editable; the retail price only if typed. Every price shows old -> new, its margin and markup on the landing cost and on the net
// cost, red when it is below the net cost (allowed: the approver confirms it). The net cost is the COMPANY cost model's, no sales channel,
// as the server computes it (shared/priceProposal.js; a trial "what if" of the calculator is not used). Sent to the CEO and admin
// (POST /api/price-proposals; server/src/products/priceProposals.js); a proposal already waiting for the product is replaced. An approver's
// own (admin, the CEO: "approvers don't ask", owner 2026-11-19) is applied at once: the sheet then says so, and a changed price below its
// net cost needs their "I approve a price below net cost" tick here, before sending (the server checks it).
// The rows' figures are priceProposalView.js, which the request card shows the approver too (views/requests.js), so both read the same.
import { api } from "./api.js";
import { t } from "./i18n.js";
import { activateDialog, escapeHtml, formatDateTime, showToast } from "./util.js";
import { amd, figuresHtml, proposalFieldLabel } from "./priceProposalView.js";
import { companyRates, loadCompanyCostModel } from "./companyCostModel.js";
import { state } from "./state.js";
import { canApprovePriceProposals } from "./shared/roles.js";
import { PROPOSAL_NOTE_MAX, PROPOSAL_PRICE_FIELDS, PROPOSAL_TIER_FIELDS, analyseProposal, changedPrices, cleanProposalPrices, proposalNetCost, tierDefaults } from "./shared/priceProposal.js";

// The product as the shared rules read it: its prices, the landing cost and Excel's own net cost (a list row of a cost-seeing role carries
// net_cost_workbook_amd; net_cost_amd there is the computed one).
const costedProduct = (p) => ({ ...p, excel_net_cost_amd: p.net_cost_workbook_amd ?? null });

/** product: a catalogue row (cost-seeing roles), base: the price chosen in the calculator. */
export function openPriceProposalSheet({ product, base }) {
  const p = costedProduct(product);
  const startBase = Math.round(Number(base)) || "";
  // what each field holds as typed (text); the tiers follow the base price until the person types one of them
  const typed = { unit_price_amd: String(startBase), retail_price_amd: "" };
  const touched = new Set();
  const followBase = () => {
    const d = tierDefaults(p, cleanProposalPrices({ unit_price_amd: typed.unit_price_amd }).prices.unit_price_amd);
    for (const f of PROPOSAL_TIER_FIELDS) if (!touched.has(f)) typed[f] = d[f] === null ? "" : String(d[f]);
  };
  followBase();
  let note = "";
  let pending = null;
  let busy = false;
  let error = "";
  let closed = false;
  let confirmBelow = false;
  const appliesNow = canApprovePriceProposals(state.user?.role);

  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay pp-overlay";
  overlay.innerHTML = `
    <div class="sheet pp-sheet">
      <h2 class="pp-title">${escapeHtml(t("pp_title"))}</h2>
      <p class="pp-product"><strong>${escapeHtml([product.brand, product.name, product.unit].filter(Boolean).join(" "))}</strong></p>
      <p class="muted pp-intro">${escapeHtml(t(appliesNow ? "pp_intro_now" : "pp_intro"))}</p>
      <div id="pp-pending"></div>
      <div id="pp-fields"></div>
      <label class="pp-note-field"><span>${escapeHtml(t("pp_note"))}</span><textarea id="pp-note" rows="2" maxlength="${PROPOSAL_NOTE_MAX}" placeholder="${escapeHtml(t("pp_note_placeholder"))}"></textarea></label>
      <label class="pp-confirm" id="pp-confirm-row" hidden><input type="checkbox" id="pp-confirm" /> <span>${escapeHtml(t("pp_confirm_below"))}</span></label>
      <p class="form-error pp-error" id="pp-error" role="alert" hidden></p>
      <div class="pp-actions">
        <button type="button" class="btn" data-act="cancel">${escapeHtml(t("cancel"))}</button>
        <button type="button" class="btn btn-primary" data-act="send">${escapeHtml(t("pp_send"))}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const $ = (sel) => overlay.querySelector(sel);
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
  };
  activateDialog(overlay, { onEscape: close });
  // the dialog itself takes the focus, not its first field: a number field empties itself on focus (app.js "ghost") and the base price
  // chosen in the calculator should stay in view (runs after activateDialog's own focus, in the same frame)
  requestAnimationFrame(() => overlay.querySelector(".sheet")?.focus({ preventScroll: true }));
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.addEventListener("sheet-dismiss", (e) => {
    e.preventDefault();
    close();
  });
  $('[data-act="cancel"]').addEventListener("click", close);
  $("#pp-note").addEventListener("input", () => (note = $("#pp-note").value));
  $("#pp-confirm").addEventListener("change", () => {
    confirmBelow = $("#pp-confirm").checked;
    paint();
  });

  const fieldId = (f) => `pp-in-${f}`;
  // the input boxes are built once; the figures under them are repainted on every keystroke (the focus stays in the box)
  $("#pp-fields").innerHTML = `<ul class="pp-rows pp-rows-edit">${PROPOSAL_PRICE_FIELDS.map(
    (f) => `<li class="pp-row" data-row="${f}">
        <label class="pp-name" for="${fieldId(f)}">${escapeHtml(proposalFieldLabel(f))}</label>
        <span class="pp-values"><span class="pp-old" data-old="${f}"></span> <span aria-hidden="true">→</span>
          <input id="${fieldId(f)}" class="pp-input" type="text" inputmode="numeric" autocomplete="off" data-field="${f}" placeholder="${escapeHtml(f === "unit_price_amd" ? "" : t("pp_unchanged"))}" /></span>
        <span class="pp-fig-slot" data-figs="${f}"></span>
        <small class="form-error pp-in-err" data-err="${f}" role="alert" hidden></small>
      </li>`
  ).join("")}</ul>`;
  for (const f of PROPOSAL_PRICE_FIELDS) $(`#${fieldId(f)}`).value = typed[f] ?? "";
  $("#pp-fields").addEventListener("input", (e) => {
    const f = e.target.dataset?.field;
    if (!f) return;
    typed[f] = e.target.value;
    if (PROPOSAL_TIER_FIELDS.includes(f)) touched.add(f);
    if (f === "unit_price_amd") {
      followBase();
      for (const tier of PROPOSAL_TIER_FIELDS) if (!touched.has(tier)) $(`#${fieldId(tier)}`).value = typed[tier];
    }
    error = "";
    paint();
  });

  function paint() {
    const rates = companyRates();
    const { prices, errors } = cleanProposalPrices(typed);
    const a = analyseProposal(p, prices, (price) => proposalNetCost(p, price, rates));
    const byField = new Map(a.rows.map((r) => [r.field, r]));
    for (const f of PROPOSAL_PRICE_FIELDS) {
      const row = $(`[data-row="${f}"]`);
      const r = byField.get(f);
      row.classList.toggle("pp-row-below", Boolean(r?.below_net_cost));
      $(`[data-old="${f}"]`).textContent = amd(Number(product[f]) > 0 ? Number(product[f]) : null);
      $(`[data-figs="${f}"]`).innerHTML = r && !errors[f] ? figuresHtml(r) : "";
      const err = $(`[data-err="${f}"]`);
      err.textContent = errors[f] ? t(errors[f] === "required" ? "pp_err_required" : "pp_err_price") : "";
      err.hidden = !errors[f];
      $(`#${fieldId(f)}`).toggleAttribute("aria-invalid", Boolean(errors[f]));
    }
    const nothing = !errors.unit_price_amd && Object.keys(changedPrices(p, prices)).length === 1 && Math.round(Number(product.unit_price_amd)) === prices.unit_price_amd;
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    // an approver's own proposal applies at once: a changed price below its net cost needs the tick first
    const needsTick = appliesNow && a.any_below_net_cost;
    $("#pp-confirm-row").hidden = !needsTick;
    const send = $('[data-act="send"]');
    send.disabled = busy || offline || Object.keys(errors).length > 0 || nothing || (needsTick && !confirmBelow);
    send.textContent = t(busy ? "pp_sending" : appliesNow ? "pp_apply" : "pp_send");
    const shown = error || (offline ? t("pp_offline") : nothing ? t("pp_nothing") : "");
    $("#pp-error").textContent = shown;
    $("#pp-error").hidden = !shown;
    $("#pp-pending").innerHTML = pending
      ? `<p class="pp-waiting" role="status">${escapeHtml(t("pp_pending").replace("{who}", pending.proposed_by_name || "—").replace("{d}", formatDateTime(pending.proposed_at)).replace("{price}", amd(pending.unit_price_amd)))}</p>`
      : "";
  }

  $('[data-act="send"]').addEventListener("click", async () => {
    if (busy) return;
    const { prices, errors } = cleanProposalPrices(typed);
    if (Object.keys(errors).length) return paint();
    busy = true;
    error = "";
    paint();
    let applied = false;
    try {
      const res = await api.proposePrice({ product_id: product.id, ...changedPrices(p, prices), note: note.trim() || null, confirm_below_net_cost: appliesNow && confirmBelow });
      applied = res?.applied === true;
    } catch (err) {
      busy = false;
      error = err.message;
      if (!closed) paint();
      return;
    }
    busy = false;
    showToast(t(applied ? "pp_applied" : "pp_sent"));
    // the new prices are in the catalogue at once: the kept copies of the price lists are dropped
    if (applied) window.dispatchEvent(new Event("app-preferences-changed"));
    close();
  });

  paint();
  // the company values (fresh) and the proposal already waiting for this product
  loadCompanyCostModel()
    .then(() => !closed && paint())
    .catch(() => {});
  api
    .getPendingPriceProposal(product.id)
    .then((r) => {
      pending = r?.pending ?? null;
      if (!closed) paint();
    })
    .catch(() => {});
}
