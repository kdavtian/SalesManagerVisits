// Purchases > Suggestions (owner, 2026-11-25: "smart purchase suggestion for each supplier"). One card per supplier (the one each product was
// last bought from; a transporter's goods under the real supplier, "via" the transporter), each product with: stock now and its days, on the
// way, the order in whole steps (− / + by one step: 5 boxes of bottles, 5 pieces of a 20 L canister, 1 drum above 20 L), the stock and days
// left after receiving (counted from the arrival: today + lead time).
// Compact list (owner, 2026-11-26 audit, step 2): one short row per product (name, how long it lasts now and after receiving, the order with
// − / +); a tap on the row opens its details (the numbers, back to the suggestion, the product card, the supplier). Each supplier's name,
// totals and "Create purchase" stay pinned at the top of its card while its products scroll. The arrival / cover days line is a chip that
// opens a "what if" (other lead time or cover days for this screen only; the settings stay).
// "Create purchase" opens the purchase form filled: that supplier, Ordered, expected on the arrival day, the products and their last price.
// Server: GET /api/purchases/suggestions (products/purchaseSuggestionsData.js); the formulas: shared/purchaseSuggestion.js -- the same file
// recomputes a line here when its quantity changes, so the screen and the server can never disagree.
import { api } from "../api.js";
import { t } from "../i18n.js";
import { escapeHtml, saveBlob, showToast } from "../util.js";
import { icons } from "../icons.js";
import { normalizeUnitLabel, compareProducts } from "../productSort.js";
import { purchaseLine, fitToBudget, truckLoad, fillTruck } from "../shared/purchaseSuggestion.js";
import { state } from "../state.js";
import { addsProductsInPurchases } from "../shared/roles.js";
import { createLiveDraft } from "./purchases/liveDraft.js";
import { nameWithoutSize, groupFamilies, familyKey } from "../shared/purchaseFamily.js";
import { familyCardHtml, familyTotalHtml, sizeMoneyHtml, stepperHtml } from "./purchases/productCards.js";

// dollars as the owner writes them: 4,500$ (whole) and 12.7$ (a piece's price, up to 2 decimals)
const usd = (n) => `${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}$`;
const usdPiece = (n) => `${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })}$`;
const whole = (n) => Math.round(Number(n || 0)).toLocaleString("en-US");
const num = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 1 });
const addDays = (day, n) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.round(n));
  return d.toISOString().slice(0, 10);
};
// one date format on the whole screen: 10.01.27
// a weight as the owner reads it: 640 kg under a tonne, 6.2 t above
const weight = (kg) => (Math.round(Number(kg)) < 1000 ? `${whole(kg)} ${t("ps_kg")}` : `${(Math.round(Number(kg) / 100) / 10).toLocaleString("en-US")} ${t("ps_t")}`);
const shortDate = (day) => (day ? `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(2, 4)}` : "");

export async function renderPurchaseSuggestions(root, navigate, what = {}) {
  // New purchase (owner, 2026-11-27): "New -> choose the supplier -> all products of that supplier; an AI button fills the quantities
  // smartly, which can be changed; can be saved as a draft". The same screen, for one supplier, every product it sells us, all at 0.
  const builder = Boolean(what.all && what.supplier);
  // draft: a shared draft to open at once (the Purchases page's Drafts button; owner 2026-12-10)
  const keep = { ...(builder ? { supplier: what.supplier, all: true } : {}), ...(what.draft ? { draft: what.draft } : {}) };
  root.innerHTML = `
    <div class="detail-view ps-view">
      <div class="detail-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <div class="detail-header-title"><h1>${t(builder ? "pn_title" : "ps_title")}</h1></div>
        <div class="detail-header-actions"><button type="button" class="settings-hint-icon" id="ps-hint" aria-label="${t("more_info")}" aria-expanded="false">!</button></div>
      </div>
      <p class="muted ps-hint" id="ps-hint-text" hidden></p>
      <div class="ps-plan" id="ps-plan"></div>
      <div class="ps-drafts-panel" id="ps-drafts-panel" hidden></div>
      <div class="segmented ps-sort" id="ps-sort" role="group" aria-label="${t("ps_sort")}">
        ${["products", "urgency", "price"].map((k) => `<button type="button" class="chip" data-sort="${k}">${t(`ps_sort_${k}`)}</button>`).join("")}
      </div>
      <div class="segmented ps-view-mode" id="ps-view" role="group" aria-label="${t("pc_view_label")}">
        ${["list", "cards"].map((k) => `<button type="button" class="chip" data-view="${k}">${t(`pc_view_${k}`)}</button>`).join("")}
      </div>
      <div class="segmented ps-per" id="ps-per" role="group" aria-label="${t("pc_per_label")}" hidden>
        ${["day", "month", "year"].map((k) => `<button type="button" class="chip" data-per="${k}">${t(`pc_per_${k}`)}</button>`).join("")}
      </div>
      <div class="segmented ps-together" id="ps-group" role="group" aria-label="${t("pc_group_label")}" hidden>
        ${["apart", "all"].map((k) => `<button type="button" class="chip" data-group-mode="${k}">${t(`pc_group_${k}`)}</button>`).join("")}
      </div>
      <div id="ps-body"><p class="loading-state" role="status">${t("loading")}</p></div>
    </div>`;
  root.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/purchases"));
  const hintBtn = root.querySelector("#ps-hint");
  const hintText = root.querySelector("#ps-hint-text");
  hintBtn.addEventListener("click", () => {
    hintText.hidden = !hintText.hidden;
    hintBtn.setAttribute("aria-expanded", String(!hintText.hidden));
  });
  const body = root.querySelector("#ps-body");
  const plan = root.querySelector("#ps-plan");

  let data;
  let suppliers = [];
  let drafts = [];
  try {
    [data, suppliers, drafts] = await Promise.all([
      api.getPurchaseSuggestions(what),
      api.listSuppliers().then((s) => [...(s.suppliers ?? []).filter((x) => x.active !== false), ...(s.excel_suppliers ?? [])].map((x) => x.name)).catch(() => []),
      api.listSuggestionDrafts().then((r) => r.drafts ?? []).catch(() => []),
    ]);
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }
  if (!body.isConnected) return;
  const lead = data.lead_time_days;
  const cover = data.cover_days;
  const fill = (s) => s.replace("{lead}", lead).replace("{cover}", cover).replace("{date}", shortDate(data.arrival_date));
  // the sentence that sat under the title lives in the "!" now (owner: explanations under the "!" icon, never a paragraph over the content)
  hintText.textContent = `${fill(t("ps_sub"))}\n\n${fill(t("ps_hint"))}`;

  // ---- the arrival / cover chip and its "what if" ---------------------------------------------------------------------------------------
  const trying = (data.settings_lead_days != null && lead !== data.settings_lead_days) || (data.settings_cover_days != null && cover !== data.settings_cover_days);
  plan.innerHTML = `
    <button type="button" class="ps-plan-chip ${trying ? "ps-plan-trying" : ""}" id="ps-plan-chip" aria-expanded="false" aria-controls="ps-plan-edit">
      <span>${escapeHtml(t("ps_plan_chip").replace("{date}", shortDate(data.arrival_date)).replace("{lead}", lead).replace("{cover}", cover))}</span>
      <span aria-hidden="true" class="ps-plan-pen">✎</span>
    </button>
    ${trying ? `<span class="ps-plan-note">${escapeHtml(t("ps_plan_trying"))}</span>` : ""}
    <button type="button" class="ps-plan-chip ps-urgent-chip" id="ps-urgent" aria-pressed="false" hidden></button>
    <button type="button" class="ps-plan-chip" id="ps-chosen" aria-pressed="false" hidden></button>
    <button type="button" class="ps-plan-chip" id="ps-budget-chip" aria-expanded="false" aria-controls="ps-budget-edit"></button>
    <button type="button" class="ps-plan-chip" id="ps-drafts-chip" aria-expanded="false" aria-controls="ps-drafts-panel" hidden></button>
    <form class="ps-plan-edit ps-budget-edit" id="ps-budget-edit" hidden>
      <label><span>${escapeHtml(t("ps_budget_label"))}</span><input type="number" inputmode="decimal" min="1" step="any" name="budget" required></label>
      <div class="ps-plan-actions">
        <button type="submit" class="btn btn-primary">${escapeHtml(t("ps_budget_apply"))}</button>
        <button type="button" class="btn" id="ps-budget-clear">${escapeHtml(t("ps_budget_clear"))}</button>
      </div>
    </form>
    <form class="ps-plan-edit" id="ps-plan-edit" hidden>
      <label><span>${escapeHtml(t("ps_plan_lead"))}</span><input type="number" inputmode="numeric" min="1" max="365" step="1" name="lead" value="${lead}" required></label>
      <label><span>${escapeHtml(t("ps_plan_cover"))}</span><input type="number" inputmode="numeric" min="1" max="365" step="1" name="cover" value="${cover}" required></label>
      <div class="ps-plan-actions">
        <button type="submit" class="btn btn-primary">${escapeHtml(t("ps_plan_apply"))}</button>
        ${trying ? `<button type="button" class="btn" id="ps-plan-reset">${escapeHtml(t("ps_plan_reset"))}</button>` : ""}
      </div>
    </form>`;
  const chip = plan.querySelector("#ps-plan-chip");
  const editor = plan.querySelector("#ps-plan-edit");
  chip.addEventListener("click", () => {
    editor.hidden = !editor.hidden;
    chip.setAttribute("aria-expanded", String(!editor.hidden));
    if (!editor.hidden) editor.querySelector("input").focus();
  });
  editor.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = new FormData(editor);
    const ok = (v) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 365;
    if (!ok(f.get("lead")) || !ok(f.get("cover"))) return editor.reportValidity();
    renderPurchaseSuggestions(root, navigate, { ...keep, lead_days: Number(f.get("lead")), cover_days: Number(f.get("cover")) });
  });
  plan.querySelector("#ps-plan-reset")?.addEventListener("click", () => renderPurchaseSuggestions(root, navigate, keep));

  // every line once, by product; `group` = the supplier it sits under now (the owner can move it)
  // urgency_rank = the server's order inside a card (runs out before the goods come first, then the fewest days left)
  const lines = data.suppliers.flatMap((g) => g.lines.map((l, i) => ({ ...l, group: g.supplier, group_original: g.supplier, urgency_rank: i })));

  // ---- sort (owner, 2026-11-26): by products (as in Stock), by urgency, by price; products by default, remembered on this phone --------
  const SORT_KEY = "fieldvisits_ps_sort";
  let sortBy = "products";
  try {
    const saved = localStorage.getItem(SORT_KEY);
    if (["products", "urgency", "price"].includes(saved)) sortBy = saved;
  } catch {
    // private mode: the default
  }
  const SORTS = {
    products: compareProducts,
    // the server's urgency, for every line alike (a line moved to another card sorts right too): runs out before the goods come first,
    // then the fewest days left
    urgency: (a, b) => Number(b.runs_out_before_arrival) - Number(a.runs_out_before_arrival) || (a.days_now ?? Infinity) - (b.days_now ?? Infinity) || a.urgency_rank - b.urgency_rank,
    // the most money first; products without a last price after the priced ones
    price: (a, b) => (b.order > 0) - (a.order > 0) || (b.cost_usd != null) - (a.cost_usd != null) || (b.cost_usd ?? 0) * b.order - (a.cost_usd ?? 0) * a.order || compareProducts(a, b),
  };
  const sortBar = root.querySelector("#ps-sort");
  const paintSort = () =>
    sortBar.querySelectorAll("[data-sort]").forEach((b) => {
      b.classList.toggle("chip-active", b.dataset.sort === sortBy);
      b.setAttribute("aria-pressed", String(b.dataset.sort === sortBy));
    });
  paintSort();
  sortBar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sort]");
    if (!b || b.dataset.sort === sortBy) return;
    sortBy = b.dataset.sort;
    try {
      localStorage.setItem(SORT_KEY, sortBy);
    } catch {
      // not remembered: fine
    }
    paintSort();
    render();
  });
  // a transporter's goods are grouped under the real supplier (owner, 2026-11-26: Sole Trans brings Castrol): the card says "via ...",
  // from the lines the card holds now (a line moved to another card takes its transporter along; review 2026-11-26)
  const viaOf = (list) => [...new Set(list.map((l) => l.via).filter(Boolean))];
  // every supplier once, however its name was typed (the cards are grouped the same way on the server)
  const byKey = new Map();
  for (const n of [...data.suppliers.map((g) => g.supplier).filter(Boolean), ...suppliers]) {
    const key = String(n).replace(/\s+/g, " ").trim().toLowerCase();
    if (key && !byKey.has(key)) byKey.set(key, n);
  }
  const names = [...byKey.values()].sort((a, b) => a.localeCompare(b));
  const open = new Set(); // the rows whose details are open (kept through − / + and moves)
  const keyOf = (n) => String(n ?? "").replace(/\s+/g, " ").trim().toLowerCase();

  // ---- shared, live drafts (owner 2026-12-10; views/purchases/liveDraft.js): the supplier cards whose draft is open here. Every change of
  // such a card's quantities saves by itself, and the other person's changes come onto the screen with their name and old -> new.
  const meId = state.user?.id ?? null;
  const live = new Map(); // supplier key -> { sync, state }
  const liveOf = (group) => live.get(keyOf(group));
  const orderUsd = (group) => lines.filter((l) => l.group === group).reduce((a, l) => a + (l.cost_usd ?? 0) * l.order, 0);
  /** A line's quantity (or price) changed on this phone: sent to its card's draft, when that draft is open. */
  function touch(l) {
    l.stamp = null; // my own change now: no longer "changed by ..."
    liveOf(l.group)?.sync.change(l.product_id, { qty: l.order, ...(l.cost_usd != null ? { cost_usd: l.cost_usd } : {}) });
  }
  // a draft line's "who changed it last" onto the screen's line
  const stampOf = (dl) => (dl?.by != null ? { by: dl.by, by_name: dl.by_name ?? "", at: dl.at ?? null, prev: dl.prev ?? null } : null);

  const recompute = (l) =>
    // from the server's exact inputs (not the rounded numbers shown), so the phone and the server agree to the piece
    Object.assign(l, purchaseLine({ stockNow: l.free_raw ?? l.stock_now, coming: l.coming, comingLots: l.coming_lots ?? null, wanted: l.wanted, daily: l.daily_raw ?? l.daily_demand, leadTimeDays: lead, coverDays: cover, safetyStock: l.safety_stock, stepPieces: l.step_pieces, trend: l.trend, wished: l.wish_qty ?? l.wished ?? 0, order: l.order }));
  // a new purchase starts empty: the AI button (or − / +) fills it; the suggestion stays on each line for "AI" and "Back to the suggestion"
  if (builder) for (const l of lines) Object.assign(l, recompute({ ...l, order: 0 }), { order: 0 });

  const pcs = t("warehouse_pcs_suffix");
  const d = t("ps_d");
  // the − / + section (owner 2026-11-26): boxes (or pieces) on top, the line's money under it
  function qtyHtml(l) {
    const boxes = l.kind === "pack" && l.pack_size > 1;
    const big = boxes ? `${l.order / l.pack_size} ${t("ps_boxes")}` : `${l.order} ${pcs}`;
    const money = l.cost_usd != null ? usd(l.cost_usd * l.order) : "—";
    return `<strong>${big}</strong><span class="muted">${money}</span>`;
  }
  // the why of the suggested order (owner 2026-11-26 audit, step 3): cover days' sales + safety + still owed − left on arrival = need,
  // then whole steps, and why one step less when it was
  function whyHtml(l) {
    if (!l.suggested) return "";
    const parts = [`${cover} ${d} × ${num(l.daily_raw ?? l.daily_demand)} = ${whole(l.cover_need)}`];
    if (l.safety_used) parts.push(`+ ${t("ps_why_safety")} ${whole(l.safety_used)}`);
    if (l.backlog) parts.push(`+ ${t("ps_why_owed")} ${whole(l.backlog)}`);
    if (l.wished) parts.push(`+ ${t("ps_why_wished")} ${whole(l.wished)}`);
    if (l.stock_at_arrival) parts.push(`− ${t("ps_why_left")} ${whole(l.stock_at_arrival)}`);
    const steps = l.step_pieces ? l.suggested / l.step_pieces : 0;
    // the total is the sum of the parts as shown (each part is rounded), so the line always adds up (review 2026-11-27)
    const shownNeed = Math.max(0, l.cover_need + (l.safety_used || 0) + (l.backlog || 0) + (l.wished || 0) - (l.stock_at_arrival || 0));
    const note = l.rounding === "down_covers" ? t("ps_why_down_covers") : l.rounding === "down_trend" ? t("ps_why_down_trend") : "";
    return `<p class="muted ps-why"><strong>${t("ps_why")}:</strong> ${parts.join(" ")} = ${whole(shownNeed)} ${pcs} → ${whole(steps)} × ${whole(l.step_pieces)} = ${whole(l.suggested)} ${pcs}${note ? `. ${escapeHtml(note)}` : ""}</p>`;
  }
  // what is left the day the goods come and how long the shelf then lasts ("left on arrival: 12 pcs · lasts until 03.02.27")
  function arrivalHtml(l) {
    const until = l.days_after_receiving != null ? shortDate(addDays(data.arrival_date, l.days_after_receiving)) : "";
    return [`${t("ps_at_arrival")}: ${whole(l.stock_at_arrival)} ${pcs}`, until ? `${t("ps_lasts_until")} ${until}` : ""].filter(Boolean).join(" · ");
  }
  // the reasons behind a suggested quantity: the sum, the weeks left out as out of stock, the sales lost before the goods come.
  // The list row's details and the product card's "Why this quantity" show the same (owner 2026-12-11).
  function reasonsHtml(l) {
    return `${whyHtml(l)}
        ${l.stockout_weeks > 0 ? `<p class="muted ps-stockout">${escapeHtml(t(l.stockout_guessed > 0 ? "ps_why_stockout_est" : "ps_why_stockout").replace("{n}", whole(l.stockout_weeks)))}</p>` : ""}
        ${l.lost_before_arrival > 0 ? `<p class="ps-lost">${escapeHtml(t("ps_lost").replace("{pcs}", whole(l.lost_before_arrival)).replace("{days}", whole(l.lost_days)))}${l.price_amd ? ` ≈ ${whole(l.lost_before_arrival * l.price_amd)} ֏` : ""}</p>` : ""}`;
  }
  // a product card size's folded "Why this quantity": the reasons, what is left on arrival, and the product's own page
  const whyOpen = new Set(); // the sizes whose "why" is unfolded (kept through − / + and the other person's changes)
  function cardWhyHtml(l) {
    return `<details class="pc-why" data-why="${l.product_id}"${whyOpen.has(l.product_id) ? " open" : ""}>
      <summary>${escapeHtml(t("pc_why"))}</summary>
      <div class="pc-why-body">
        <p class="muted ps-rate">${arrivalHtml(l)}</p>
        ${reasonsHtml(l)}
        <a class="ps-open" href="#/product/${l.product_id}">${escapeHtml(t("ps_open_product"))}</a>
      </div>
    </details>`;
  }
  // the badges of a line (the list's row and the product card's size row show the same ones)
  function flagsHtml(l) {
    const out = l.stock_now <= 0;
    // changed by somebody else in the shared draft: "Anna: 60 → 120"
    const byOther = l.stamp && l.stamp.by !== meId && l.stamp.prev != null && liveOf(l.group);
    return [
      byOther ? `<span class="badge badge-info ps-by">${escapeHtml(t("ps_by_change").replace("{who}", () => l.stamp.by_name || "—").replace("{old}", whole(l.stamp.prev)).replace("{new}", whole(l.order)))}</span>` : "",
      // an empty shelf already says "Out of stock" on the row; the badge is for a shelf that empties before the goods come
      out && l.daily_demand > 0 ? `<span class="badge badge-danger">${t("ps_out")}</span>` : l.runs_out_before_arrival ? `<span class="badge badge-danger">${t("ps_runs_out")}</span>` : "",
      // bought only for wishes, no regular sales: whatever is left after the wishes has no buyer yet (review 2026-11-27)
      l.wished && !(l.daily_demand > 0) ? `<span class="badge badge-warning">${t("ps_wish_only")}</span>` : "",
      l.wished ? `<span class="badge badge-info">${t("ps_wished").replace("{pcs}", whole(l.wished)).replace("{n}", whole(l.wished_customers || 1))}</span>` : "",
      l.next_order ? `<span class="badge badge-neutral">${t(l.order ? "ps_budget_less" : "ps_next_order")}</span>` : "",
      l.too_much ? `<span class="badge badge-warning">${t(l.order <= l.step_pieces ? "ps_too_much_step" : "ps_too_much").replace("{days}", Math.round(l.days_after_receiving))}</span>` : "",
      l.pack_size_guessed ? `<span class="badge badge-neutral">${t("ps_pack_guessed")}</span>` : "",
      l.trend === "up" ? `<span class="badge badge-info">${t("ps_trend_up")}</span>` : l.trend === "down" ? `<span class="badge badge-neutral">${t("ps_trend_down")}</span>` : "",
    ].join("");
  }
  function lineHtml(l) {
    const size = l.unit ? normalizeUnitLabel(l.unit) : "";
    const out = l.stock_now <= 0;
    const flags = flagsHtml(l);
    // row 2 (owner 2026-11-26): "Առկա 4 հատ • 23 օր → 43 հատ • 143 օր" -- after receiving = what is left on the arrival day (the free stock
    // minus the sales of the delivery days) + the order, and how long that lasts from the arrival day
    const days = (n) => (n != null ? ` • ${whole(n)} ${d}` : "");
    // with the goods already ordered / on the way (owner 2026-12-10; shared rule days_with_coming, display only)
    const withComing = l.days_with_coming != null ? ` ${t("ps_with_coming").replace("{days}", `${whole(l.days_with_coming)} ${d}`)}` : "";
    const now = `<span class="${out ? "ps-out" : ""}">${t("ps_have")} ${whole(l.stock_now)} ${pcs}${days(l.days_now)}${withComing}</span>`;
    const after = l.order ? ` <span aria-hidden="true">→</span><span class="visually-hidden">${t("ps_after")}</span> ${whole(l.after_receiving)} ${pcs}${days(l.days_after_receiving)}` : "";
    // row 3: the order in pieces x the last price of a piece
    const price = `${whole(l.order)} ${pcs}${l.cost_usd != null ? ` x ${usdPiece(l.cost_usd)}` : ""}`;
    const isOpen = open.has(l.product_id);
    return `<div class="ps-line ${l.order > 0 ? "ps-chosen" : builder ? "" : "ps-line-off"}" data-line="${l.product_id}">
      <button type="button" class="ps-row" data-toggle="${l.product_id}" aria-expanded="${isOpen}">
        <span class="ps-row-name">${escapeHtml(size ? nameWithoutSize(l.name, l.unit) : l.name)}${size ? ` <span class="inventory-row-size-chip">${escapeHtml(size)}</span>` : ""}</span>
        <span class="ps-row-sub">${now}${after}</span>
        ${flags ? `<span class="ps-flags">${flags}</span>` : ""}
      </button>
      <span class="ps-price">${price}</span>
      ${stepperHtml(l, qtyHtml(l))}
      <div class="ps-details" ${isOpen ? "" : "hidden"}>
        <p class="muted ps-rate">${[
          `${num(l.daily_demand)} ${pcs} ${t("ps_per_day")}`,
          l.coming ? `${t("ps_coming")}: ${whole(l.coming)} ${pcs}` : "",
          arrivalHtml(l),
        ].filter(Boolean).join(" · ")}</p>
        ${reasonsHtml(l)}
        <div class="ps-detail-actions">
          ${l.order !== l.suggested ? `<button type="button" class="ps-reset" data-reset="${l.product_id}">${t("ps_suggested")}: ${l.suggested} ${pcs}</button>` : ""}
          <a class="ps-open" href="#/product/${l.product_id}">${t("ps_open_product")}</a>
        </div>
        <label class="ps-move"><span class="muted">${t("ps_supplier")}</span>
          <select data-move="${l.product_id}"><option value="${escapeHtml(l.group)}" selected>${escapeHtml(l.group || t("ps_no_supplier"))}</option></select>
        </label>
      </div>
    </div>`;
  }
  // the supplier list is put into a line's select only when it is opened: hundreds of lines x every supplier on each redraw was slow on phones
  function fillSelect(sel) {
    if (sel.dataset.filled) return;
    const l = lines.find((x) => x.product_id === Number(sel.dataset.move));
    sel.innerHTML = ["", ...names].map((n) => `<option value="${escapeHtml(n)}" ${n === l?.group ? "selected" : ""}>${escapeHtml(n || t("ps_no_supplier"))}</option>`).join("");
    sel.dataset.filled = "1";
  }
  function totals(list) {
    const on = list.filter((l) => l.order > 0);
    return {
      products: on.length,
      pieces: on.reduce((a, l) => a + l.order, 0),
      liters: on.reduce((a, l) => a + (l.liters_per_piece || 0) * l.order, 0),
      usd: on.reduce((a, l) => a + (l.cost_usd ?? 0) * l.order, 0),
      unpriced: on.filter((l) => l.cost_usd == null).length,
      // the weight (owner 2026-12-10, idea 3): Excel Pack Netto kg / Items per Pack, else litres x 0.9 (counted in kgEstimated)
      kg: on.reduce((a, l) => a + (l.kg_per_piece || 0) * l.order, 0),
      kgEstimated: on.filter((l) => l.kg_estimated).length,
      // no Excel weight and no size (merchandise): not in the weight at all, said under the "!" (review 2026-12-10)
      kgMissing: on.filter((l) => !(l.kg_per_piece > 0)).length,
    };
  }
  // ---- Fill the truck (owner 2026-12-10, idea 3): how full a truck each supplier's order makes, so each order fills the transport and its
  // cost per litre goes down. On/Off, truck and pallet kg and the threshold are App-configuration settings (data.truck).
  const truck = data.truck ?? { enabled: false };
  const truckOn = Boolean(truck.enabled && truck.capacity_kg > 0);
  const loadOf = (tot) => truckLoad(tot.kg, { capacityKg: truck.capacity_kg, palletKg: truck.pallet_kg, hintBelowPct: truck.hint_below_pct });
  // the head line: "6.2 t · 31% of a truck · 8 pallets" and a thin bar; "!" when some weights are estimated (owner taste: hints behind "!")
  function truckHtml(tot, noteOpen) {
    if (!truckOn || !(tot.kg > 0)) return "";
    const load = loadOf(tot);
    const pct = load.trucks > 1 ? t("ps_trucks").replace("{n}", load.trucks).replace("{pct}", load.pct) : t("ps_truck_pct").replace("{pct}", load.pct);
    const parts = [weight(load.kg), pct, load.pallets ? t("ps_pallets").replace("{n}", whole(load.pallets)) : ""].filter(Boolean);
    const bang = tot.kgEstimated || tot.kgMissing
      ? `<button type="button" class="settings-hint-icon ps-truck-bang" data-truck-note aria-label="${escapeHtml(t("more_info"))}" aria-expanded="${noteOpen}">!</button>`
      : "";
    return `<span class="ps-truck-bar" aria-hidden="true"><i style="width:${Math.min(100, load.pct)}%"></i></span><span class="ps-truck-text">${parts.map((x) => escapeHtml(x).replace(/ /g, "\u00a0")).join(" · ")}</span>${bang}`;
  }
  // under the head (not pinned): "Room for 13.8 t more" and "Fill the truck" while the last truck is under the threshold
  function roomHtml(g, tot) {
    if (!truckOn) return "";
    const load = loadOf(tot);
    if (!load.hint) return "";
    return `<span class="muted">${escapeHtml(t("ps_truck_room").replace("{kg}", weight(load.roomKg ?? truck.capacity_kg)))}</span>
      <button type="button" class="btn ps-truck-fill" data-truck-fill="${escapeHtml(g)}">${escapeHtml(t("ps_truck_fill"))}</button>`;
  }
  const noteText = (tot) =>
    [tot.kgEstimated ? t("ps_truck_estimated").replace("{n}", tot.kgEstimated) : "", tot.kgMissing ? t("ps_truck_no_weight").replace("{n}", tot.kgMissing) : ""].filter(Boolean).join(" ");
  // the weight with the other totals when the truck line is off
  const kgPart = (tot) => (!truckOn && tot.kg > 0 ? ` · ${weight(tot.kg)}` : "");
  const totalsHtml = (tot) =>
    `${tot.products} ${t("warehouse_reorder_products")} · ${whole(tot.pieces)} ${pcs} · ${whole(tot.liters)} L${kgPart(tot)} · <strong>${usd(tot.usd)}</strong>${tot.unpriced ? ` · ${tot.unpriced} ${t("ps_unpriced")}` : ""}`;
  // ---- the two views (owner 2026-12-10): the list, or product by product -- large cards, a product's sizes together (purchases/productCards.js).
  // Remembered on this phone, as the sort is; "sales per day / month / year" is the cards' own setting.
  const VIEW_KEY = "fieldvisits_ps_view";
  const PER_KEY = "fieldvisits_ps_per";
  const GROUP_KEY = "fieldvisits_ps_group";
  const remembered = (key, allowed, fallback) => {
    try {
      const v = localStorage.getItem(key);
      return allowed.includes(v) ? v : fallback;
    } catch {
      return fallback; // private mode: the default
    }
  };
  let viewMode = remembered(VIEW_KEY, ["list", "cards"], "list");
  let per = remembered(PER_KEY, ["day", "month", "year"], "month");
  // product cards per supplier (as before) or one card per product across all suppliers (owner 2026-12-11)
  let groupMode = remembered(GROUP_KEY, ["apart", "all"], "apart");
  const across = () => viewMode === "cards" && groupMode === "all";
  const viewBar = root.querySelector("#ps-view");
  const perBar = root.querySelector("#ps-per");
  const groupBar = root.querySelector("#ps-group");
  const paintView = () => {
    for (const [bar, attr, key, value] of [[viewBar, "view", "view", viewMode], [perBar, "per", "per", per], [groupBar, "group-mode", "groupMode", groupMode]]) {
      bar.querySelectorAll(`[data-${attr}]`).forEach((b) => {
        b.classList.toggle("chip-active", b.dataset[key] === value);
        b.setAttribute("aria-pressed", String(b.dataset[key] === value));
      });
    }
    perBar.hidden = viewMode !== "cards";
    groupBar.hidden = viewMode !== "cards";
    body.classList.toggle("ps-body-cards", viewMode === "cards");
  };
  const choose = (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // not remembered: fine
    }
  };
  viewBar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-view]");
    if (!b || b.dataset.view === viewMode) return;
    viewMode = b.dataset.view;
    choose(VIEW_KEY, viewMode);
    paintView();
    render();
  });
  perBar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-per]");
    if (!b || b.dataset.per === per) return;
    per = b.dataset.per;
    choose(PER_KEY, per);
    paintView();
    render();
  });
  groupBar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-group-mode]");
    if (!b || b.dataset.groupMode === groupMode) return;
    groupMode = b.dataset.groupMode;
    choose(GROUP_KEY, groupMode);
    paintView();
    render();
  });
  paintView();
  const cardCtx = () => ({
    months: data.months ?? [], landing: data.landing ?? null, per, builder, flagsOf: flagsHtml, whyOf: cardWhyHtml,
    across: across(), supplierName: (g) => g || t("ps_no_supplier"),
  });
  // a supplier card's products: rows, or one card per product with its sizes; with all suppliers together the products are above the
  // supplier cards, which keep only their heads (totals, truck, Create, Share, the shared draft)
  function linesHtml(list) {
    if (across()) return "";
    if (viewMode !== "cards") return [...list].filter(rowShown).sort(SORTS[sortBy]).map(lineHtml).join("");
    // a card is the WHOLE product: "urgent only" shows the products with an urgent size, each with all its sizes (review 2026-12-10)
    const ctx = cardCtx();
    return familiesOf(list).map((fam) => familyCardHtml(fam, ctx)).join("");
  }
  // the suppliers of the sizes on the product cards of all suppliers together
  const shownGroups = () => new Set(familiesOf(lines).flatMap((fam) => fam.lines.map((l) => l.group)));
  const familiesOf = (list) => groupFamilies([...list].sort(SORTS[sortBy]), { across: across() }).filter((fam) => fam.lines.some(rowShown));
  // the family (product card) a line belongs to, and its element on the screen
  function familyOf(l) {
    const opts = { across: across() };
    const key = familyKey(l, opts);
    const el = [...body.querySelectorAll("[data-family]")].find((x) => x.dataset.family === key);
    const fam = groupFamilies(opts.across ? lines : lines.filter((x) => x.group === l.group), opts).find((x) => x.key === key);
    return { el, fam };
  }
  // − / + redraws only that line and its card's totals (the whole list was rebuilt on every tap)
  function redrawLine(l) {
    // "Chosen" on: a line hidden by it that gets a quantity (the other person's change in a shared draft) is not on the screen to redraw,
    // and the last chosen line back at 0 turns the chip off: the whole list is drawn again (review 2026-12-11)
    if (chosenOnly && (!body.querySelector(`[data-line="${l.product_id}"]`) || !lines.some((x) => x.order > 0))) {
      render();
      return;
    }
    if (viewMode === "cards") {
      // the product's card as a whole: its totals, months and after-receiving figures all hang on the size that changed
      const { el, fam } = familyOf(l);
      if (el && fam) {
        // a price being typed in this card (the other person's change of another size just came in) keeps its text and the cursor
        const typing = el.contains(document.activeElement) && document.activeElement.matches("[data-price]") ? document.activeElement : null;
        const kept = typing && Number(typing.dataset.price) !== l.product_id ? { id: typing.dataset.price, value: typing.value } : null;
        el.outerHTML = familyCardHtml(fam, cardCtx());
        if (kept) {
          const again = body.querySelector(`[data-price="${kept.id}"]`);
          if (again) {
            again.value = kept.value;
            again.focus();
          }
        }
      }
    } else {
      const el = body.querySelector(`[data-line="${l.product_id}"]`);
      if (el) el.outerHTML = lineHtml(l);
    }
    redrawSupplierTotals(l.group);
    paintChosen();
  }
  function redrawSupplierTotals(group) {
    const card = [...body.querySelectorAll(".ps-supplier")].find((c) => c.dataset.group === group);
    if (!card) return;
    const tot = totals(lines.filter((x) => x.group === group));
    card.querySelector(".ps-totals").innerHTML = totalsHtml(tot);
    paintTruck(card, group, tot);
    card.querySelector(".ps-create").disabled = !tot.products;
    paintBudget();
  }
  // a price typed on a product card: only the numbers that hang on it are rewritten -- the card itself stays, so the field tapped next
  // (the next size's price, − / +) is still there when the tap lands (review 2026-12-10)
  function redrawPrice(l) {
    const { el, fam } = familyOf(l);
    if (el && fam) {
      const ctx = cardCtx();
      const money = el.querySelector(`[data-line="${l.product_id}"] .pc-size-money`);
      if (money) money.innerHTML = sizeMoneyHtml(l, ctx);
      el.querySelector(".pc-total").innerHTML = familyTotalHtml(fam, ctx);
    }
    redrawSupplierTotals(l.group);
  }
  // the truck line, the "!" note and the room row of one card, written only when they change (rule 41: the rows stay, nothing else moves)
  function paintTruck(card, g, tot) {
    const note = card.querySelector(".ps-truck-note");
    const noteOpen = Boolean(note && !note.hidden && (tot.kgEstimated || tot.kgMissing));
    const line = card.querySelector(".ps-truck");
    const html = truckHtml(tot, noteOpen);
    if (line.dataset.sig !== html) {
      line.innerHTML = html;
      line.dataset.sig = html;
      line.hidden = !html;
    }
    if (note) {
      if (!tot.kgEstimated && !tot.kgMissing) note.hidden = true;
      if (note.textContent !== noteText(tot)) note.textContent = noteText(tot);
    }
    const room = card.querySelector(".ps-truck-room");
    const roomMarkup = roomHtml(g, tot);
    if (room.dataset.sig !== roomMarkup) {
      room.innerHTML = roomMarkup;
      room.dataset.sig = roomMarkup;
      room.hidden = !roomMarkup;
    }
  }
  // ---- budget (owner 2026-11-26 audit, step 4): the orders filled by priority until the money runs out (shared fitToBudget); what does not
  // fit is marked "next order". For this screen only; "Clear" gives the suggestions back. A − / + afterwards is the owner's own choice.
  let budget = null;
  const budgetChip = root.querySelector("#ps-budget-chip");
  const budgetEdit = root.querySelector("#ps-budget-edit");
  function paintBudget() {
    const spent = lines.reduce((a, l) => a + (l.cost_usd ?? 0) * l.order, 0);
    budgetChip.textContent = budget == null ? t("ps_budget_chip") : t("ps_budget_on").replace("{budget}", usd(budget)).replace("{spent}", usd(spent));
    budgetChip.classList.toggle("chip-active", budget != null);
    budgetChip.classList.toggle("ps-budget-over", budget != null && spent > budget + 0.5);
  }
  function applyBudget(value) {
    budget = value;
    const before = new Map(lines.map((l) => [l.product_id, l.order]));
    if (value == null) {
      for (const l of lines) {
        // no budget: back to the suggestions -- in a new purchase, back to empty (the AI button fills it; review 2026-11-27)
        l.order = builder ? 0 : l.suggested;
        l.next_order = false;
        recompute(l);
      }
    } else {
      const { orders, cut } = fitToBudget(
        lines.map((l) => ({ id: l.product_id, suggested: l.suggested, step: l.step_pieces, cost: l.cost_usd, stockNow: l.stock_now, runsOut: l.runs_out_before_arrival, daysNow: l.days_now, priceAmd: l.price_amd })),
        value
      );
      for (const l of lines) {
        l.order = orders.get(l.product_id) ?? l.order;
        l.next_order = cut.has(l.product_id);
        recompute(l);
      }
    }
    for (const l of lines) if (before.get(l.product_id) !== l.order) touch(l);
    render();
  }
  budgetChip.addEventListener("click", () => {
    budgetEdit.hidden = !budgetEdit.hidden;
    budgetChip.setAttribute("aria-expanded", String(!budgetEdit.hidden));
    if (!budgetEdit.hidden) {
      const input = budgetEdit.querySelector("input");
      input.value = budget ?? "";
      input.focus();
    }
  });
  budgetEdit.addEventListener("submit", (e) => {
    e.preventDefault();
    const value = Number(String(new FormData(budgetEdit).get("budget") ?? "").replace(/[, ]/g, ""));
    if (!(value > 0)) return budgetEdit.reportValidity();
    budgetEdit.hidden = true;
    budgetChip.setAttribute("aria-expanded", "false");
    applyBudget(value);
  });
  root.querySelector("#ps-budget-clear").addEventListener("click", () => {
    budgetEdit.hidden = true;
    budgetChip.setAttribute("aria-expanded", "false");
    applyBudget(null);
  });

  // "only urgent" (owner 2026-11-26 audit, step 3): out of stock now, or runs out before the goods could come. It only hides rows: the
  // totals, Create and Share still take the whole order of a supplier.
  // a product nobody buys (a new purchase lists every product of the supplier) is not urgent however empty its shelf (review 2026-11-27)
  const isUrgent = (l) => l.daily_demand > 0 && (l.stock_now <= 0 || l.runs_out_before_arrival);
  let urgentOnly = false;
  const urgentChip = root.querySelector("#ps-urgent");
  function paintUrgent() {
    const n = lines.filter(isUrgent).length;
    urgentChip.hidden = !n;
    urgentChip.textContent = t("ps_only_urgent").replace("{n}", n);
    urgentChip.classList.toggle("chip-active", urgentOnly);
    urgentChip.setAttribute("aria-pressed", String(urgentOnly));
  }
  urgentChip.addEventListener("click", () => {
    urgentOnly = !urgentOnly;
    paintUrgent();
    render();
  });
  // "Chosen (N)" (owner 2026-12-11): only the products with a quantity, to check the order before Create. Like "only urgent" it only
  // hides rows; a row set back to 0 stays on the screen until the next redraw, so it never jumps away under the finger.
  let chosenOnly = false;
  const chosenChip = root.querySelector("#ps-chosen");
  function paintChosen() {
    const n = lines.filter((l) => l.order > 0).length;
    if (!n) chosenOnly = false;
    chosenChip.hidden = !n;
    chosenChip.textContent = t("ps_only_chosen").replace("{n}", n);
    chosenChip.classList.toggle("chip-active", chosenOnly);
    chosenChip.setAttribute("aria-pressed", String(chosenOnly));
  }
  chosenChip.addEventListener("click", () => {
    chosenOnly = !chosenOnly;
    paintChosen();
    render();
  });
  // a row is on the screen unless a chip hides it
  function rowShown(l) {
    return (!urgentOnly || isUrgent(l)) && (!chosenOnly || l.order > 0);
  }
  function render() {
    paintUrgent();
    paintChosen();
    paintBudget();
    const groups = new Map();
    for (const l of lines) {
      if (!groups.has(l.group)) groups.set(l.group, []);
      groups.get(l.group).push(l);
    }
    // the server's supplier order (by money) stays; a card a line was moved to comes after them, "no supplier" last (review 2026-11-26)
    const rank = new Map(data.suppliers.map((s, i) => [s.supplier, i]));
    const shown = across() && (urgentOnly || chosenOnly) ? shownGroups() : null;
    const order = [...groups.entries()]
      .map(([g, list]) => ({ g, list, tot: totals(list) }))
      // "urgent only": a supplier with no urgent product is left out (its card would be empty; review 2026-11-27)
      // all suppliers together: a supplier selling any size of a product on the screen stays (its size can be changed there; review 2026-12-11)
      .filter(({ g, list }) => list.some(rowShown) || shown?.has(g))
      .sort((a, b) => (a.g ? 0 : 1) - (b.g ? 0 : 1) || (rank.get(a.g) ?? 1e6) - (rank.get(b.g) ?? 1e6));
    if (!order.length) {
      // the wished, not-carried products show even when nothing needs ordering (Codex review 2026-11-27)
      // a supplier whose list is empty (opened from a draft or a link; the supplier chooser lists only suppliers with products): its first
      // product can be added right here (owner 2026-12-11)
      const firstNew = builder && addsProductsInPurchases(state.user.role)
        ? `<button type="button" class="btn btn-block btn-has-icon ps-new-product" data-new-product="${escapeHtml(what.supplier)}">${icons.plus}<span>${escapeHtml(t("pn_new_product"))}</span></button>`
        : "";
      body.innerHTML = `<p class="empty-state">${t(builder ? "pn_none" : "ps_none")}</p>${firstNew}${builder ? "" : candidatesHtml()}`;
      return;
    }
    // all suppliers together: every product once, then the supplier cards (their heads) to create each supplier's purchase
    const allHtml = across()
      ? `<section class="card ps-all">${familiesOf(lines).map((fam) => familyCardHtml(fam, cardCtx())).join("")}</section>
         <h2 class="ps-orders-title">${escapeHtml(t("pc_orders_by_supplier"))}</h2>`
      : "";
    body.innerHTML = allHtml + order
      .map(
        ({ g, list, tot }, k) => `<section class="card ps-supplier" data-group="${escapeHtml(g)}">
          <div class="ps-supplier-head">
            <div class="ps-supplier-title">
              <h2>${escapeHtml(g || t("ps_no_supplier"))}</h2>
              ${viaOf(list).length ? `<p class="muted ps-via">${escapeHtml(t("ps_via").replace("{names}", viaOf(list).join(", ")))}</p>` : ""}
              <p class="muted ps-totals">${totalsHtml(tot)}</p>
            </div>
            <div class="ps-head-actions">
              ${builder ? `<button type="button" class="btn ps-ai" data-ai-fill="${escapeHtml(g)}" aria-label="${escapeHtml(t("pn_ai_fill"))}">${icons.sparkles}<span>AI</span></button>` : ""}
              <button type="button" class="btn ${k === 0 ? "btn-primary" : ""} btn-has-icon ps-create" data-create="${escapeHtml(g)}" aria-label="${escapeHtml(`${t("ps_create")}: ${g || t("ps_no_supplier")}`)}" ${tot.products ? "" : "disabled"}>${icons.plus}<span>${escapeHtml(t("ps_create_short"))}</span></button>
              <button type="button" class="icon-btn ps-share-btn" data-share-menu="${escapeHtml(g)}" aria-label="${escapeHtml(`${t("ps_share")}: ${g || t("ps_no_supplier")}`)}" aria-expanded="false">${icons.share}</button>
            </div>
            <p class="ps-truck"${truckHtml(tot, false) ? "" : " hidden"}>${truckHtml(tot, false)}</p>
            <div class="ps-share-menu" hidden>
              <button type="button" class="btn" data-share-excel="${escapeHtml(g)}">${escapeHtml(t("ps_share_excel"))}</button>
              <button type="button" class="btn" data-save-draft="${escapeHtml(g)}">${escapeHtml(t("ps_save_draft"))}</button>
            </div>
            <p class="ps-truck-note muted" hidden>${escapeHtml(noteText(tot))}</p>
            <div class="ps-live" data-live="${escapeHtml(g)}"${liveHtml(g) ? "" : " hidden"}>${liveHtml(g)}</div>
            <p class="ps-card-msg muted" role="status" hidden></p>
          </div>
          <div class="ps-truck-room"${roomHtml(g, tot) ? "" : " hidden"}>${roomHtml(g, tot)}</div>
          ${linesHtml(list)}
          ${builder && g && addsProductsInPurchases(state.user.role) ? `<button type="button" class="btn btn-block btn-has-icon ps-new-product" data-new-product="${escapeHtml(g)}">${icons.plus}<span>${escapeHtml(t("pn_new_product"))}</span></button>` : ""}
        </section>`
      )
      .join("") + (builder ? "" : candidatesHtml());
  }
  // the shared-draft line of a card: while its draft is open here -- "Shared draft · saved · Anna 14:32" and Changes; otherwise, when the
  // supplier has a draft, who saved it and Continue
  const clock = (iso) => {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return "";
    const day = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    const time = `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
    return day === data.today ? time : `${shortDate(day)} ${time}`;
  };
  function liveHtml(g) {
    const lv = liveOf(g);
    if (lv) {
      const dr = lv.sync.draft;
      const who = dr.updated_by_name ? `${dr.updated_by_name}, ${clock(dr.updated_at)}` : clock(dr.updated_at);
      return `<span class="ps-live-dot ps-live-${lv.state}" aria-hidden="true"></span>
        <span class="ps-live-text"><strong>${escapeHtml(t("ps_live_on"))}</strong> · <span data-live-state>${escapeHtml(t(`ps_live_${lv.state}`))}</span>${who ? ` · <span class="muted">${escapeHtml(who)}</span>` : ""}</span>
        ${hereHtml(lv.sync.here)}
        <button type="button" class="btn btn-sm" data-draft-changes="${dr.id}">${escapeHtml(t("ps_live_changes"))}</button>`;
    }
    const dr = drafts.find((x) => keyOf(x.supplier) === keyOf(g));
    if (!dr) return "";
    return `<span class="ps-live-text muted">${escapeHtml(t("ps_draft_exists").replace("{who}", () => dr.updated_by_name || dr.saved_by || "—").replace("{date}", clock(dr.updated_at)))}</span>
      <button type="button" class="btn btn-sm btn-primary" data-draft-open="${dr.id}">${escapeHtml(t("ps_draft_continue"))}</button>`;
  }
  // who else has this draft open now (owner 2026-12-11): "Here now: Anna, Narek"; nothing when alone
  function hereHtml(list) {
    const names = (list ?? []).map((p) => p.name || "—");
    if (!names.length) return "";
    return `<span class="ps-live-here" data-live-here><span class="ps-live-here-dot" aria-hidden="true"></span>${escapeHtml(t("ps_live_here").replace("{names}", () => names.join(", ")))}</span>`;
  }
  function paintLive(g) {
    const el = [...body.querySelectorAll("[data-live]")].find((x) => x.dataset.live === g);
    if (!el) return;
    const html = liveHtml(g);
    el.innerHTML = html;
    el.hidden = !html;
  }
  // only the "Here now" line is redrawn (a focused Changes button keeps its focus: review 2026-12-11)
  function paintHere(g) {
    const el = [...body.querySelectorAll("[data-live]")].find((x) => x.dataset.live === g);
    const lv = liveOf(g);
    if (!el || !lv) return;
    el.querySelector("[data-live-here]")?.remove();
    const html = hereHtml(lv.sync.here);
    if (html) el.insertAdjacentHTML("afterbegin", html);
  }
  /** Opens a draft live on its supplier's card (stops an earlier one of that card). */
  function startLive(group, draft) {
    liveOf(group)?.sync.stop();
    const entry = { state: "saved", sync: null };
    entry.sync = createLiveDraft({
      api,
      draft,
      total: () => orderUsd(group),
      alive: () => body.isConnected,
      onHere: () => paintHere(group),
      onState: (st) => {
        if (st === "gone") {
          // deleted or made into a purchase by the other person: the quantities stay on the screen, only the sharing ends
          live.delete(keyOf(group));
          drafts = drafts.filter((x) => x.id !== draft.id);
          paintDrafts();
          paintLive(group);
          cardMessage(group, t("ps_live_gone"), true);
          return;
        }
        entry.state = st;
        paintLive(group);
      },
      onRemote: (changed) => {
        for (const dl of changed) {
          const l = find(dl.product_id);
          if (!l || keyOf(l.group) !== keyOf(group)) continue;
          l.order = Number(dl.qty) || 0;
          if (dl.cost_usd != null) l.cost_usd = Number(dl.cost_usd);
          l.stamp = stampOf(dl);
          l.next_order = false;
          recompute(l);
          redrawLine(l);
        }
        // marked once every changed line is drawn (two sizes of one product redraw the same card)
        for (const dl of changed) body.querySelector(`[data-line="${Number(dl.product_id)}"]`)?.classList.add("ps-line-remote");
        paintLive(group);
      },
    });
    live.set(keyOf(group), entry);
    paintLive(group);
  }
  // back in front (the phone was locked, another app): ask at once instead of waiting for the next round
  const onVisible = () => {
    if (!body.isConnected) return document.removeEventListener("visibilitychange", onVisible);
    if (!document.hidden) for (const lv of live.values()) lv.sync.refresh();
  };
  document.addEventListener("visibilitychange", onVisible);

  // products we do not carry that customers asked for (owner 2026-11-26, plan step 10): for the assortment decision, not orderable here
  function candidatesHtml() {
    const list = data.new_candidates ?? [];
    if (!list.length) return "";
    return `<section class="card ps-candidates">
      <h2>${escapeHtml(t("ps_candidates"))}</h2>
      <p class="muted">${escapeHtml(t("ps_candidates_hint"))}</p>
      ${list
        .map(
          (c) => `<div class="ps-candidate"><span class="ps-candidate-name">${escapeHtml(c.name)}</span><span class="muted">${escapeHtml(
            t("ps_candidate_line").replace("{n}", whole(c.customers)).replace("{pcs}", whole(c.qty)).replace("{date}", shortDate(c.last_day))
          )}</span></div>`
        )
        .join("")}
    </section>`;
  }
  render();

  const find = (id) => lines.find((l) => l.product_id === Number(id));
  // a card size's "Why this quantity" stays unfolded when its card is redrawn (toggle does not bubble: caught on the way down)
  body.addEventListener(
    "toggle",
    (e) => {
      const why = e.target.closest?.("[data-why]");
      if (!why) return;
      const id = Number(why.dataset.why);
      if (why.open) whyOpen.add(id);
      else whyOpen.delete(id);
    },
    true
  );
  body.addEventListener("click", async (e) => {
    const toggle = e.target.closest("[data-toggle]");
    const minus = e.target.closest("[data-minus]");
    const plus = e.target.closest("[data-plus]");
    const add = e.target.closest("[data-add]");
    const reset = e.target.closest("[data-reset]");
    const create = e.target.closest("[data-create]");
    if (toggle) {
      const id = Number(toggle.dataset.toggle);
      if (open.has(id)) open.delete(id);
      else open.add(id);
      toggle.closest(".ps-line").querySelector(".ps-details").hidden = !open.has(id);
      toggle.setAttribute("aria-expanded", String(open.has(id)));
      return;
    }
    if (minus || plus || add || reset) {
      const btn = minus ?? plus ?? add ?? reset;
      const l = find(btn.dataset.minus ?? btn.dataset.plus ?? btn.dataset.add ?? btn.dataset.reset);
      if (!l) return;
      // Add on a line at 0: the suggested quantity, or one step when nothing is suggested (owner 2026-12-11)
      l.order = reset ? l.suggested : add ? (l.suggested > 0 ? l.suggested : l.step_pieces) : Math.max(0, l.order + (plus ? l.step_pieces : -l.step_pieces));
      // back to the full suggestion by hand: no longer cut by the budget (review 2026-11-27)
      l.next_order = Boolean(l.next_order) && l.order < l.suggested;
      recompute(l);
      touch(l);
      redrawLine(l);
      // focus stays on the button pressed; a line back at 0 shows Add, a line just added shows + (review 2026-11-26)
      const again = !l.order ? "[data-add]" : plus || add ? "[data-plus]" : reset ? "[data-toggle], [data-plus]" : "[data-minus]";
      body.querySelector(`[data-line="${l.product_id}"] ${again}`)?.focus();
      return;
    }
    if (create) {
      const supplier = create.dataset.create;
      const list = lines.filter((l) => l.group === supplier && l.order > 0);
      // every product ordered comes via one transporter: the invoice is written under it, as the Excel writes it (so the two match)
      const via = viaOf(list);
      const invoiceSupplier = via.length === 1 && list.every((l) => l.via) ? via[0] : supplier;
      // what waits to be sent goes first; the draft's version now is the one the purchase is made from
      await liveOf(supplier)?.sync.flush();
      const formVersion = liveOf(supplier)?.sync.draft.version ?? null;
      const { openPurchaseForm } = await import("./purchases/form.js");
      openPurchaseForm(
        {
          supplier: invoiceSupplier,
          status: "ordered",
          expected_date: data.arrival_date,
          // a draft per supplier and DAY: yesterday's draft never replaces today's suggestion (review 2026-11-25)
          // a what-if keeps its own draft: it never replaces the day's draft made from the settings (review 2026-11-26)
          draft_tag: `suggest:${supplier.toLowerCase()}:${data.today}${trying ? `:w${lead}-${cover}` : ""}`,
          lines: list.map((l) => ({ product_id: l.product_id, product_name: l.name, brand: l.brand, size_l: l.liters_per_piece, qty: l.order, cost_usd: l.cost_usd })),
        },
        {
          onSaved: async () => {
            // the order is made: its shared draft is done with, so the other person does not go on editing (and ordering) it
            // (review 2026-12-10); their screen says the draft was made into a purchase
            // ... but only the draft this purchase was made from: when the other person changed it while the form was open, their lines
            // are in no purchase, so the draft stays and is shown again (Codex review 2026-12-10)
            const lv = liveOf(supplier);
            let kept = null;
            if (lv) {
              lv.sync.stop();
              live.delete(keyOf(supplier));
              try {
                await api.deleteSuggestionDraft(lv.sync.draft.id, formVersion);
              } catch (err) {
                if (err?.status === 409) kept = lv.sync.draft.id;
              }
            }
            if (kept) renderPurchaseSuggestions(root, navigate, { ...what, draft: kept, draftKept: true });
            else if (builder) navigate("#/purchases");
            else renderPurchaseSuggestions(root, navigate, { ...what, draft: undefined, draftKept: undefined });
          },
        }
      );
    }
  });
  body.addEventListener("focusin", (e) => {
    const sel = e.target.closest("[data-move]");
    if (sel) fillSelect(sel);
  });
  body.addEventListener("pointerdown", (e) => {
    const sel = e.target.closest("[data-move]");
    if (sel) fillSelect(sel);
  });
  body.addEventListener("change", (e) => {
    const sel = e.target.closest("[data-move]");
    if (!sel) return;
    const l = find(sel.dataset.move);
    if (!l) return;
    // a line moved by hand is bought from the supplier chosen: its transporter (via) no longer names the invoice (Codex review 2026-11-26);
    // moved back to the card it came from, it is the transporter's again
    if (l.via_original === undefined) l.via_original = l.via ?? null;
    // moved off a card whose shared draft is open: taken off that draft; onto one: added to it
    liveOf(l.group)?.sync.change(l.product_id, { qty: 0 });
    l.group = sel.value;
    l.via = l.group === l.group_original ? l.via_original : null;
    l.stamp = null;
    touch(l);
    render();
  });

  // ---- share (owner, 2026-11-26/27): on each supplier's card, a menu: Excel (SKU, product, packs of that supplier's order, in the order
  // shown) or Save as draft (the quantities kept on the server, one draft per supplier, opened later from the Drafts chip)
  const cardOf = (supplier) => [...body.querySelectorAll(".ps-supplier")].find((c) => c.dataset.group === supplier);
  function cardMessage(supplier, text, isError = false) {
    const el = cardOf(supplier)?.querySelector(".ps-card-msg");
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("form-error", isError);
    el.hidden = !text;
  }
  async function shareSupplier(supplier) {
    // the file follows the rows as they are on the screen: − / + never moves a row under the finger (the sort applies when it is chosen
    // or the list is drawn again), and the file keeps that same order (Codex review 2026-11-27)
    const shown = new Map([...body.querySelectorAll("[data-line]")].map((el, i) => [Number(el.dataset.line), i]));
    const list = lines.filter((l) => l.group === supplier && l.order > 0).sort((a, b) => (shown.get(a.product_id) ?? 1e9) - (shown.get(b.product_id) ?? 1e9));
    if (!list.length) return cardMessage(supplier, t("ps_share_none"));
    // what is ordered: whole boxes for a product bought by the box when its box size is known (the Excel "Items per Pack"), pieces
    // otherwise -- a guessed box size never goes to the supplier as a fact (review 2026-12-10)
    const perUnit = (l) => (l.kind === "pack" && l.pack_size > 1 && !l.pack_size_guessed ? l.pack_size : 1);
    const qty = (l) => l.order / perUnit(l);
    // the same price the card, the budget and the draft use (the last price paid, else the Excel's Pack Cost USD); the total from the
    // unrounded piece price, rounded once
    const unitPrice = (l) => (l.cost_usd == null ? null : Math.round(l.cost_usd * perUnit(l) * 100) / 100);
    const total = (l) => (l.cost_usd == null ? null : Math.round(l.cost_usd * l.order * 100) / 100);
    // the weight from the Excel (Pack Netto kg / Items per Pack) only: an estimate (litres x 0.9) never goes to the supplier as a fact,
    // like a guessed box size (owner 2026-12-10, idea 3)
    const kg = (l) => (l.kg_per_piece && !l.kg_estimated ? Math.round(l.kg_per_piece * l.order * 10) / 10 : null);
    const columns = [
      { header: t("ps_x_sku"), width: 14 },
      { header: t("ps_x_product"), width: 40 },
      { header: t("ps_x_size"), width: 10 },
      { header: t("ps_x_pack_size"), type: "number", decimals: 0, width: 12 },
      { header: t("ps_x_qty"), type: "number", decimals: 0, width: 10 },
      { header: t("ps_x_unit"), width: 9 },
      { header: t("ps_x_weight"), type: "number", decimals: 1, width: 12 },
      { header: t("ps_x_price_usd"), type: "number", decimals: 2, width: 14 },
      { header: t("ps_x_total_usd"), type: "number", decimals: 2, width: 14 },
    ];
    const rows = list.map((l) => [
      l.sku ?? "", l.name, l.unit ? normalizeUnitLabel(l.unit) : "",
      l.pack_size_guessed ? null : l.kind === "pack" ? l.pack_size : null,
      qty(l), perUnit(l) > 1 ? t("ps_x_unit_box") : t("ps_x_unit_pc"), kg(l), unitPrice(l), total(l),
    ]);
    // a total line under the products; it says how many products have no price (their total is not in the sum)
    const sum = Math.round(list.reduce((a, l) => a + (total(l) ?? 0), 0) * 100) / 100;
    const unpriced = list.filter((l) => total(l) == null).length;
    // a total weight only when every row has one: a partial sum would look complete to the supplier (review 2026-12-10)
    const kgSum = list.every((l) => kg(l) != null) ? Math.round(list.reduce((a, l) => a + (kg(l) ?? 0), 0) * 10) / 10 : null;
    rows.push(["", unpriced ? `${t("ps_x_total")} (${t("ps_x_unpriced").replace("{n}", unpriced)})` : t("ps_x_total"), "", null, null, "", kgSum, null, sum]);
    const safe = String(supplier || "order").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "order";
    const filename = `purchase-${safe}-${data.today}`;
    try {
      await saveBlob(await api.buildXlsx({ filename, sheet: String(supplier || t("ps_no_supplier")).slice(0, 31), columns, rows }), `${filename}.xlsx`);
    } catch (err) {
      cardMessage(supplier, err.message, true);
    }
  }
  async function saveSupplierDraft(supplier, btn) {
    const list = lines.filter((l) => l.group === supplier);
    // already the shared draft: every change saves by itself, a whole save would only undo the other person's newest lines
    const lv = liveOf(supplier);
    if (lv) {
      await lv.sync.flush();
      cardMessage(supplier, t("ps_draft_saved"));
      return;
    }
    // the supplier has a shared draft that is not open here: saving this screen over it would replace the other person's work
    // (review 2026-12-10). Continue opens it; the changes then go into it one by one.
    if (drafts.some((x) => keyOf(x.supplier) === keyOf(supplier))) {
      cardMessage(supplier, t("ps_draft_use_existing"), true);
      return;
    }
    btn.disabled = true;
    try {
      const saved = await api.saveSuggestionDraft({
        supplier,
        base_version: 0, // "I know of no draft for this supplier": refused when somebody made one meanwhile
        lines: list.map((l) => ({ product_id: l.product_id, qty: l.order, ...(l.cost_usd != null ? { cost_usd: l.cost_usd } : {}) })),
        lead_days: lead,
        cover_days: cover,
        total_usd: list.reduce((a, l) => a + (l.cost_usd ?? 0) * l.order, 0),
      });
      drafts = [saved, ...drafts.filter((d) => d.id !== saved.id)];
      paintDrafts();
      // from now on the card is the shared draft: every change saves by itself and the other person sees it
      startLive(supplier, saved);
      cardMessage(supplier, t("ps_draft_saved"));
    } catch (err) {
      if (err?.status === 409) {
        // somebody saved a draft for this supplier a moment ago: show it instead of replacing it
        drafts = await api.listSuggestionDrafts().then((r) => r.drafts ?? []).catch(() => drafts);
        paintDrafts();
        paintLive(supplier);
        cardMessage(supplier, t("ps_draft_use_existing"), true);
      } else cardMessage(supplier, err.message, true);
    } finally {
      btn.disabled = false;
    }
  }
  // the price of a piece typed on a product card (owner 2026-12-10: "can write purchase price directly there"): it is the price of this
  // order from then on -- the card's money, the budget, the shared draft and the purchase made from it
  body.addEventListener("change", (e) => {
    const input = e.target.closest("[data-price]");
    if (!input) return;
    const l = find(input.dataset.price);
    if (!l) return;
    const v = Number(String(input.value).replace(",", "."));
    if (!(v > 0) || v > 1000000) {
      // an empty or impossible price is not a price: the one before stays
      input.value = l.cost_usd != null ? Number(l.cost_usd) : "";
      return;
    }
    const price = Math.round(v * 10000) / 10000;
    // the same price again is no change: nothing is sent and the line keeps who changed it last
    if (l.cost_usd != null && Math.round(Number(l.cost_usd) * 10000) / 10000 === price) return;
    l.cost_usd = price;
    touch(l);
    redrawPrice(l);
  });
  body.addEventListener("click", (e) => {
    // New product (owner 2026-12-11): a product we never bought, added as a full product card with this supplier chosen; it joins this card
    // at 0 pieces, the quantities already typed stay as they are
    const newBtn = e.target.closest("[data-new-product]");
    if (newBtn) {
      // one sheet per tap: the sheet opens after its lists load, a second tap meanwhile would open another (review 2026-12-11)
      if (newBtn.dataset.busy) return;
      newBtn.dataset.busy = "1";
      const supplier = newBtn.dataset.newProduct;
      import("../productAddSheet.js").then(({ openAddProductSheet }) =>
        openAddProductSheet({
          prefill: { supplier },
          onSaved: async (saved) => {
            if (!saved?.id || !body.isConnected) return;
            try {
              const fresh = await api.getPurchaseSuggestions({ supplier, all: true, lead_days: lead, cover_days: cover });
              const line = (fresh.suppliers ?? []).flatMap((s) => s.lines).find((l) => l.product_id === saved.id);
              if (!line) {
                showToast(t("pn_new_product_elsewhere"));
                return;
              }
              // a new purchase starts at 0, as every line of it does (the suggestion stays for "AI")
              if (!lines.some((l) => l.product_id === saved.id)) lines.push(Object.assign(recompute({ ...line, order: 0 }), { order: 0, group: supplier, group_original: supplier, urgency_rank: lines.length }));
              render();
              showToast(t("pn_new_product_added"));
            } catch {
              showToast(t("pn_new_product_elsewhere"));
            }
          },
        })
      ).finally(() => delete newBtn.dataset.busy);
      return;
    }
    const ai = e.target.closest("[data-ai-fill]");
    if (ai) {
      // the AI fill (owner 2026-11-27): every product of the card gets its smart quantity (the suggestion: sales until the goods come and
      // the cover days after, safety, wishes, whole steps); each one can be changed with − / + afterwards
      const supplier = ai.dataset.aiFill;
      const own = lines.filter((l) => l.group === supplier);
      for (const l of own) {
        const was = l.order;
        l.order = l.suggested;
        l.next_order = false;
        recompute(l);
        if (was !== l.order) touch(l);
      }
      render();
      const filled = own.filter((l) => l.order > 0);
      cardMessage(
        supplier,
        filled.length
          ? t("pn_ai_done").replace("{n}", filled.length).replace("{usd}", usd(filled.reduce((a, l) => a + (l.cost_usd ?? 0) * l.order, 0)))
          : t("pn_ai_nothing")
      );
      return;
    }
    const bang = e.target.closest("[data-truck-note]");
    if (bang) {
      const note = bang.closest(".ps-supplier-head").querySelector(".ps-truck-note");
      note.hidden = !note.hidden;
      bang.setAttribute("aria-expanded", String(!note.hidden));
      return;
    }
    const fillBtn = e.target.closest("[data-truck-fill]");
    if (fillBtn) {
      // Fill the truck (owner 2026-12-10, idea 3): whole steps to the products that run out first after receiving until the truck(s) the
      // order needs are full (shared fillTruck; never "too much" for a product). Only the changed rows and the card's totals are redrawn.
      const supplier = fillBtn.dataset.truckFill;
      const own = lines.filter((l) => l.group === supplier);
      // with "only urgent" / "Chosen" on, only the rows on the screen are filled: nothing is added to a row the owner cannot see (review
      // 2026-12-10); a row just set back to 0 is still on the screen
      const visible = own.filter((l) => rowShown(l) || (chosenOnly && body.querySelector(`[data-line="${l.product_id}"]`)));
      const before = totals(own).kg;
      const { orders, added } = fillTruck(
        visible.map((l) => ({ id: l.product_id, order: l.order, step: l.step_pieces, kg: l.kg_per_piece, daily: l.daily_raw ?? l.daily_demand, afterPieces: (l.stock_at_arrival || 0) + l.order - (l.backlog || 0) - (l.wished || 0) })),
        { capacityKg: truck.capacity_kg, coverDays: cover, otherKg: before - totals(visible).kg }
      );
      for (const l of own) {
        if (!added.has(l.product_id)) continue;
        l.order = orders.get(l.product_id);
        l.next_order = Boolean(l.next_order) && l.order < l.suggested;
        recompute(l);
        touch(l);
        redrawLine(l);
      }
      const tot = totals(own);
      cardMessage(
        supplier,
        added.size
          ? t("ps_truck_filled").replace("{n}", added.size).replace("{kg}", weight(tot.kg - before)).replace("{pct}", loadOf(tot).pct)
          : t("ps_truck_nothing")
      );
      return;
    }
    const menuBtn = e.target.closest("[data-share-menu]");
    const excel = e.target.closest("[data-share-excel]");
    const save = e.target.closest("[data-save-draft]");
    if (menuBtn) {
      const menu = menuBtn.closest(".ps-supplier-head").querySelector(".ps-share-menu");
      menu.hidden = !menu.hidden;
      menuBtn.setAttribute("aria-expanded", String(!menu.hidden));
    } else if (excel) {
      excel.closest(".ps-share-menu").hidden = true;
      shareSupplier(excel.dataset.shareExcel);
    } else if (save) {
      saveSupplierDraft(save.dataset.saveDraft, save).then(() => {
        const menu = cardOf(save.dataset.saveDraft)?.querySelector(".ps-share-menu");
        if (menu) menu.hidden = true;
      });
    }
  });

  // ---- drafts (owner, 2026-11-27): the Drafts chip lists the saved drafts; Open puts a draft's quantities back on its supplier's card
  const draftsChip = root.querySelector("#ps-drafts-chip");
  const draftsPanel = root.querySelector("#ps-drafts-panel");
  // a new purchase shows only its supplier's draft
  if (builder) drafts = drafts.filter((d) => String(d.supplier).replace(/\s+/g, " ").trim().toLowerCase() === String(what.supplier).replace(/\s+/g, " ").trim().toLowerCase());
  function paintDrafts() {
    draftsChip.hidden = !drafts.length;
    draftsChip.textContent = t("ps_drafts_chip").replace("{n}", drafts.length);
    if (!drafts.length) draftsPanel.hidden = true;
    draftsPanel.innerHTML = drafts
      .map(
        (d) => `<div class="ps-draft">
          <div class="ps-draft-text">
            <strong>${escapeHtml(d.supplier || t("ps_no_supplier"))}</strong>
            <span class="muted">${escapeHtml(
              t("ps_draft_line")
                .replace("{n}", whole(d.products))
                .replace("{usd}", d.total_usd != null ? usd(d.total_usd) : "—")
                .replace("{date}", shortDate(String(d.updated_at).slice(0, 10)))
                .replace("{who}", d.saved_by || "")
            )}</span>
          </div>
          <div class="ps-draft-actions">
            <button type="button" class="btn btn-primary" data-draft-open="${d.id}">${escapeHtml(t("ps_draft_open"))}</button>
            <button type="button" class="btn" data-draft-delete="${d.id}" aria-label="${escapeHtml(`${t("ps_draft_delete")}: ${d.supplier || t("ps_no_supplier")}`)}">${escapeHtml(t("ps_draft_delete"))}</button>
          </div>
        </div>`
      )
      .join("");
  }
  paintDrafts();
  draftsChip.addEventListener("click", () => {
    draftsPanel.hidden = !draftsPanel.hidden;
    draftsChip.setAttribute("aria-expanded", String(!draftsPanel.hidden));
  });
  /** Puts a draft's quantities on its supplier's card and keeps the card in step with it from then on (shared, live). */
  async function openDraft(id, { kept = false } = {}) {
      const cached = drafts.find((x) => x.id === Number(id));
      // a change of this draft still waiting to be sent goes first, or the reopened draft would show the value before it
      for (const lv of live.values()) if (lv.sync.draft.id === Number(id)) await lv.sync.flush();
      // the newest version: the other person may have changed it since this screen was opened
      let d;
      try {
        d = await api.getSuggestionDraft(Number(id));
      } catch (err) {
        if (err?.status === 404) {
          drafts = drafts.filter((x) => x.id !== Number(id));
          paintDrafts();
          render();
          return;
        }
        // no signal: the copy from the list, without its old "who is here" (not known now: review 2026-12-11)
        d = cached && { ...cached, here: [] };
      }
      if (!d) return;
      drafts = drafts.map((x) => (x.id === d.id ? d : x));
      const byProduct = new Map((d.lines ?? []).map((l) => [Number(l.product_id), l]));
      const qty = new Map((d.lines ?? []).map((l) => [Number(l.product_id), Number(l.qty)]));
      // the draft's supplier card: every product on it gets the draft's quantity (0 when the draft did not have it); a drafted product the
      // owner moved to another card gets its quantity there too (review 2026-11-27)
      // a drafted product the owner had moved to this supplier goes back onto its card, as the move handler does (its transporter
      // follows: back on the card it came from it is the transporter's again, elsewhere not; Codex review 2026-11-27)
      const target = lines.find((l) => keyOf(l.group) === keyOf(d.supplier))?.group ?? lines.find((l) => keyOf(l.group_original) === keyOf(d.supplier))?.group_original ?? d.supplier;
      for (const l of lines) {
        // only what the draft really orders: a line left at 0 (a product moved away from this card) pulls nothing back (review 2026-12-10)
        if (!(qty.get(l.product_id) > 0) || l.group === target) continue;
        if (l.via_original === undefined) l.via_original = l.via ?? null;
        l.group = target;
        l.via = l.group === l.group_original ? l.via_original : null;
      }
      const own = lines.filter((l) => l.group === target);
      for (const l of own) {
        const dl = byProduct.get(l.product_id);
        l.order = qty.get(l.product_id) ?? 0;
        // the price chosen for this order travels with the draft
        if (dl?.cost_usd != null) l.cost_usd = Number(dl.cost_usd);
        l.stamp = stampOf(dl);
        l.next_order = false;
        recompute(l);
      }
      const missing = [...qty.entries()].filter(([id, q]) => q > 0 && !lines.some((l) => l.product_id === id)).length;
      if (!own.length) {
        // the supplier needs nothing today: its card is not on the screen, say so here (review 2026-11-27)
        draftsPanel.insertAdjacentHTML("afterbegin", `<p class="form-error">${escapeHtml(t("ps_draft_no_card"))}</p>`);
        draftsPanel.hidden = false; // also when the draft was opened from the Purchases page (the panel starts closed)
        render();
        return;
      }
      draftsPanel.hidden = true;
      draftsChip.setAttribute("aria-expanded", "false");
      urgentOnly = false; // the whole draft is shown, not only its urgent rows
      chosenOnly = false;
      const supplier = own[0]?.group ?? d.supplier;
      startLive(supplier, d);
      render();
      if (kept) cardMessage(supplier, t("ps_draft_kept"), true);
      else cardMessage(supplier, `${t("ps_draft_opened").replace("{date}", shortDate(String(d.updated_at).slice(0, 10)))}${missing ? ` ${t("ps_draft_missing").replace("{n}", missing)}` : ""}`);
      cardOf(supplier)?.scrollIntoView({ block: "start" });
  }
  // "Continue" on a supplier's card, and "Changes" of an open draft
  body.addEventListener("click", async (e) => {
    const cont = e.target.closest("[data-draft-open]");
    const changes = e.target.closest("[data-draft-changes]");
    if (cont) {
      cont.disabled = true;
      await openDraft(cont.dataset.draftOpen);
    } else if (changes) {
      const dr = drafts.find((x) => x.id === Number(changes.dataset.draftChanges));
      (await import("./purchases/draftChangesSheet.js")).openDraftChangesSheet({ draftId: Number(changes.dataset.draftChanges), supplier: dr?.supplier ?? "", meId });
    }
  });
  draftsPanel.addEventListener("click", async (e) => {
    const openBtn = e.target.closest("[data-draft-open]");
    const delBtn = e.target.closest("[data-draft-delete]");
    if (openBtn) {
      await openDraft(openBtn.dataset.draftOpen);
    } else if (delBtn) {
      delBtn.disabled = true;
      try {
        const gone = drafts.find((x) => x.id === Number(delBtn.dataset.draftDelete));
        await api.deleteSuggestionDraft(Number(delBtn.dataset.draftDelete));
        drafts = drafts.filter((x) => x.id !== Number(delBtn.dataset.draftDelete));
        paintDrafts();
        // its card stops sharing (the quantities stay on the screen)
        if (gone && liveOf(gone.supplier)?.sync.draft.id === gone.id) {
          liveOf(gone.supplier).sync.stop();
          live.delete(keyOf(gone.supplier));
        }
        render();
      } catch (err) {
        delBtn.disabled = false;
        draftsPanel.insertAdjacentHTML("afterbegin", `<p class="form-error">${escapeHtml(err.message)}</p>`);
      }
    }
  });
  // opened from the Purchases page's Drafts list: that draft at once
  if (what.draft) await openDraft(what.draft, { kept: Boolean(what.draftKept) });
}
