// Special pricelist of a Gold customer (Customer settings -> Special pricelist). The same product browser as the New
// order screen (chips: Frequent, Special prices, brands, Merch; search; categories), but every card has a
// price field instead of "Add". A field left empty means "the Gold list price"; the chip beside it is the difference to
// the SILVER price. Changed fields raise a bottom sheet: Cancel (drop the edits), Reset (every price to Silver),
// Submit (save). New orders for this customer pick these prices automatically.
import { api } from "../api.js";
import { t } from "../i18n.js";
import { escapeHtml, groupDigits, bindAmdInput, tierBadgeHtml, showToast, openInfoPopup, formatDateTime, noCostNoteHtml } from "../util.js";
import { compareProducts, sortedBrands } from "../productSort.js";
import { getProductCatalog } from "../productCatalog.js";
import { searchProducts, debounce } from "../productSearch.js";
import { tierPrice } from "../productPricing.js";
import { loadFrequentIds } from "../productFrequent.js";
import { NON_ENGINE_CATEGORIES, CATEGORY_LABEL_KEY, productCategory, priceDiffChipHtml } from "../productBrowse.js";
import { canSetCustomerPrices, state } from "../state.js";
import { reviewsSpecialPrices } from "../shared/roles.js";
import { installInlineClearButton } from "../searchBar.js";
import { sameName } from "../shared/nameKey.js";

const MERCH = "__merch__";
const REVIEW = "__review__";
// A review row the server lists only because its product has no cost data at all (no landing cost, so no net cost; plan steps B2, C5):
// nothing to check, the reviewer is only told "No cost data for: ...".
const onlyNoCost = (r) => Boolean(r.no_cost_data) && !r.below_net_cost && !r.above_list;
// The flags of a review row: a price above the list whose product has no cost data says both (it could not be checked against cost).
const reviewFlagTexts = (r) => [r.below_net_cost ? t("sp_flag_below_net") : null, r.above_list ? t("sp_flag_above_list") : null, r.no_cost_data ? t("sp_flag_no_cost") : null].filter(Boolean);

export async function renderSpecialPrices(root, navigate, customerId) {
  root.innerHTML = `<div class="detail-view"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  const container = root.querySelector(".detail-view");
  let customer, products, saved;
  try {
    [customer, products, saved] = await Promise.all([api.getCustomer(customerId), getProductCatalog(), api.getCustomerProductPrices(customerId)]);
  } catch (err) {
    container.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }
  if (customer.customer_tier !== "gold" || !canSetCustomerPrices()) {
    container.innerHTML = `<p class="empty-state">${t("sp_gold_only")}</p>`;
    return;
  }

  const byId = new Map(products.map((p) => [p.id, p]));
  const special = new Map(saved.map((r) => [r.product_id, Number(r.price_amd)])); // what is saved on the server
  let belowLanding = new Set(saved.filter((r) => r.below_landing).map((r) => r.product_id)); // saved prices under our landing cost
  const edits = new Map(); // product id -> new number, or null = back to the Gold list price
  const goldList = (p) => tierPrice(p, "gold");
  const silverOf = (p) => tierPrice(p, "silver");
  const currentSpecial = (p) => (edits.has(p.id) ? edits.get(p.id) : special.has(p.id) ? special.get(p.id) : null);
  const isDirty = (p) => {
    if (!edits.has(p.id)) return false;
    const now = edits.get(p.id);
    const before = special.has(p.id) ? special.get(p.id) : null;
    // saving the Gold list price itself is the same as having no special price
    const effective = now != null && now === goldList(p) ? null : now;
    return effective !== before;
  };

  const view = { chip: "frequent", category: null };
  // Management (admin, CEO, sales director; plan 1.2): the "To check" chip lists this customer's special prices below net cost or above the
  // current list price, and opens the same list for every Gold customer.
  const reviews = reviewsSpecialPrices(state.user?.role);
  let toReview = new Map(); // product id -> review row
  let noCostNames = []; // this customer's special prices that could not be checked against cost
  let searchQuery = "";
  let frequentIds = [];
  let everOrdered = [];

  container.innerHTML = `
    <div class="detail-header oc-header">
      <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
      </button>
      <div class="detail-header-title oc-title">
        <div class="sales-heading-with-hint"><button type="button" class="settings-hint-icon" id="sp-info" aria-label="${t("more_info")}">!</button><h1>${t("sp_title")}</h1></div>
        <span class="oc-customer">${escapeHtml(customer.name)} ${tierBadgeHtml("gold")}</span>
      </div>
    </div>
    <div class="oc-chips" id="oc-chips" role="group" aria-label="${t("oc_lists")}"></div>
    <div class="order-search-row">
      <input type="search" id="product-search" placeholder="${t("search_products_placeholder")}" aria-label="${t("search_products_placeholder")}" autocomplete="off" />
    </div>
    <div class="oc-chips oc-chips-small" id="oc-categories" hidden></div>
    <div class="order-product-list sp-list order-product-list-with-cart-bar" id="order-product-list"></div>
    <div class="order-cart-bar sp-bar" id="sp-bar" hidden>
      <div class="order-cart-summary"><span id="sp-count"></span></div>
      <div class="sp-bar-actions">
        <button type="button" class="btn" id="sp-cancel">${t("cancel")}</button>
        <button type="button" class="btn" id="sp-reset">${t("sp_reset")}</button>
        <button type="button" class="btn btn-primary" id="sp-submit">${t("sp_submit")}</button>
      </div>
    </div>`;
  const $ = (sel) => container.querySelector(sel);
  const chipsEl = $("#oc-chips");
  const categoriesEl = $("#oc-categories");
  const listEl = $("#order-product-list");
  const searchInput = $("#product-search");
  installInlineClearButton(searchInput);
  const bar = $("#sp-bar");

  $("#back-btn").addEventListener("click", () => navigate.goBack(`#/customers/${customerId}`));
  $("#sp-info").addEventListener("click", () => openInfoPopup(`<p>${t("sp_info_1")}</p><p>${t("sp_info_2")}</p><p>${t("sp_info_3")}</p>`));

  // ---- chips ---------------------------------------------------------------------------------------------------------
  const isMerch = (p) => productCategory(p) === "Merch";
  const brands = sortedBrands(products.filter((p) => !isMerch(p)));
  const chipKeys = [...(reviews ? [REVIEW] : []), "special", ...brands, ...(products.some(isMerch) ? [MERCH] : [])];
  // a brand chip lists "Castrol" and "CASTROL" alike (owner, 2026-12-11)
  const chipProducts = (key) => products.filter((p) => (key === MERCH ? isMerch(p) : sameName(p.brand, key) && !isMerch(p)));
  const specialCount = () => products.filter((p) => currentSpecial(p) != null).length;
  function renderChips() {
    const searching = Boolean(searchQuery.trim());
    const chip = (key, inner, aria) =>
      `<button type="button" class="map-filter-chip ${!searching && view.chip === key ? "chip-active" : ""}" data-chip="${escapeHtml(key)}" aria-pressed="${!searching && view.chip === key}" ${aria ? `aria-label="${escapeHtml(aria)}"` : ""}>${inner}</button>`;
    chipsEl.innerHTML =
      chip("frequent", escapeHtml(t("oc_frequent"))) +
      chipKeys
        .map((k) => {
          if (k === "special") return chip(k, `${escapeHtml(t("sp_chip_special"))}${specialCount() ? `<span class="oc-chip-n">${specialCount()}</span>` : ""}`);
          if (k === REVIEW) return chip(k, `${escapeHtml(t("sp_chip_review"))}${toReview.size ? `<span class="oc-chip-n">${toReview.size}</span>` : ""}`);
          return chip(k, escapeHtml(k === MERCH ? t("category_merch") : k));
        })
        .join("");
    chipsEl.querySelectorAll("[data-chip]").forEach((btn) =>
      btn.addEventListener("click", () => {
        view.chip = btn.dataset.chip;
        view.category = null;
        if (searchQuery) {
          searchQuery = "";
          searchInput.value = "";
        }
        render();
        btn.scrollIntoView({ inline: "center", block: "nearest" });
      })
    );
  }

  // ---- list ------------------------------------------------------------------------------------------------------------
  const sortProducts = (list) => [...list].sort(compareProducts);
  function frequentList() {
    const out = [];
    const seen = new Set();
    const push = (p) => {
      if (p && !seen.has(p.id)) {
        out.push(p);
        seen.add(p.id);
      }
    };
    for (const r of everOrdered) push(byId.get(r.product_id));
    if (!out.length) for (const id of frequentIds) push(byId.get(id));
    return out;
  }
  function baseList() {
    if (searchQuery.trim()) return sortProducts(searchProducts(products, searchQuery));
    if (view.chip === "frequent") return frequentList();
    if (view.chip === "special") return sortProducts(products.filter((p) => currentSpecial(p) != null));
    if (view.chip === REVIEW) return sortProducts(products.filter((p) => toReview.has(p.id)));
    return sortProducts(chipProducts(view.chip));
  }
  function renderCategories(list) {
    const present = new Set(list.map(productCategory));
    const cats = ["Engine oil", ...NON_ENGINE_CATEGORIES].filter((c) => present.has(c));
    if (view.category && !present.has(view.category)) view.category = null;
    categoriesEl.hidden = cats.length < 2;
    categoriesEl.innerHTML =
      cats.length < 2
        ? ""
        : [{ value: null, label: t("category_all") }, ...cats.map((c) => ({ value: c, label: t(CATEGORY_LABEL_KEY[c]) }))]
            .map((c) => `<button type="button" class="map-filter-chip ${view.category === c.value ? "chip-active" : ""}" data-category="${c.value ?? ""}" aria-pressed="${view.category === c.value}">${escapeHtml(c.label)}</button>`)
            .join("");
    categoriesEl.querySelectorAll("[data-category]").forEach((btn) =>
      btn.addEventListener("click", () => {
        view.category = btn.dataset.category || null;
        render();
      })
    );
  }

  // A brand chip lists one brand; search, Frequent and Special mix brands, so only there the brand is written on the row.
  const mixedBrands = () => Boolean(searchQuery.trim()) || view.chip === "frequent" || view.chip === "special" || view.chip === REVIEW;
  const reviewFlagsHtml = (p) => {
    const r = toReview.get(p.id);
    if (!r || isDirty(p)) return "";
    return reviewFlagTexts(r)
      .map((text) => `<span class="badge badge-warning sp-flag">${escapeHtml(text)}</span>`)
      .join("");
  };
  function rowHtml(p) {
    const cur = currentSpecial(p);
    const gold = goldList(p);
    const silver = silverOf(p);
    return `<div class="order-product-row sp-row ${isDirty(p) ? "is-dirty" : ""}" data-product-id="${p.id}">
      <div class="order-product-info">
        <strong>${escapeHtml(p.name)}</strong>
        <span class="muted">${[mixedBrands() ? p.brand : null, p.unit].filter(Boolean).map(escapeHtml).join(" · ")}</span>
        <span class="muted sp-lists">${t("tier_silver")} ${groupDigits(silver)}</span>
        ${reviewFlagsHtml(p) ? `<span>${reviewFlagsHtml(p)}</span>` : ""}
        ${special.has(p.id) ? `<button type="button" class="sp-history-btn" data-history="${p.id}">${t("sp_history")} ›</button>` : ""}
      </div>
      <div class="sp-side">
        <div class="sp-field">
          <input class="oc-field amd-input sp-input" data-price placeholder="${groupDigits(gold)}" value="${cur != null ? groupDigits(cur) : ""}" aria-label="${escapeHtml(p.name)}" />
          <span class="sp-chip-slot">${cur != null ? priceDiffChipHtml(cur, silver) : ""}</span>${belowLanding.has(p.id) && !isDirty(p) ? `<span class="badge badge-danger sp-below">${t("sp_below_landing_chip")}</span>` : ""}
        </div>
      </div>
    </div>`;
  }

  function wireRow(row, p) {
    row.querySelector("[data-history]")?.addEventListener("click", () => openHistory(p));
    const input = row.querySelector("[data-price]");
    const slot = row.querySelector(".sp-chip-slot");
    const field = bindAmdInput(input, () => {
      const n = field.get();
      edits.set(p.id, n);
      slot.innerHTML = n != null ? priceDiffChipHtml(n, silverOf(p)) : "";
      row.classList.toggle("is-dirty", isDirty(p));
      updateBar();
    });
  }

  function paintList(list) {
    listEl.innerHTML = list.length ? list.map(rowHtml).join("") : `<p class="empty-state">${emptyText()}</p>`;
    listEl.querySelectorAll("[data-product-id]").forEach((row) => wireRow(row, byId.get(Number(row.dataset.productId))));
  }
  function emptyText() {
    if (searchQuery.trim()) return t("no_products_found");
    if (view.chip === "special") return t("sp_none_yet");
    if (view.chip === REVIEW) return t("sp_review_none");
    return t("no_products_found");
  }
  function render() {
    renderChips();
    const base = baseList();
    renderCategories(base);
    paintList(view.category ? base.filter((p) => productCategory(p) === view.category) : base);
    if (view.chip === REVIEW && !searchQuery.trim()) {
      listEl.insertAdjacentHTML("afterbegin", `<p class="muted">${escapeHtml(t("sp_review_note"))}</p>${noCostNoteHtml(noCostNames)}<button type="button" class="btn btn-block" id="sp-review-all">${t("sp_review_all")} ›</button>`);
      listEl.querySelector("#sp-review-all").addEventListener("click", openReviewAll);
    }
    updateBar();
  }

  // ---- history of one price (plan 1.2) -----------------------------------------------------------------------------------
  const amdOrList = (v) => (v == null ? t("sp_history_list_price") : groupDigits(v));
  async function openHistory(p) {
    const popup = openInfoPopup(`<h3>${escapeHtml(t("sp_history_title"))}</h3><p class="muted">${escapeHtml(p.name)}</p><p class="loading-state" role="status">${t("loading")}</p>`);
    const body = popup.querySelector(".info-popup-body");
    let rows;
    try {
      rows = await api.getSpecialPriceHistory(customerId, p.id);
    } catch (err) {
      body.querySelector(".loading-state").outerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    const item = (h) => {
      const costs = [h.net_cost_amd != null ? `${t("sp_history_net")} ${groupDigits(h.net_cost_amd)}` : null, h.landing_cost_amd != null ? `${t("sp_history_landing")} ${groupDigits(h.landing_cost_amd)}` : null].filter(Boolean);
      const below = h.new_price_amd != null && h.net_cost_amd != null && h.new_price_amd < h.net_cost_amd;
      const who = [formatDateTime(h.changed_at), h.changed_by_name, t(`sp_history_src_${h.source}`)].filter(Boolean).map(escapeHtml).join(" · ");
      const price = h.source === "before_history" ? amdOrList(h.new_price_amd) : `${amdOrList(h.old_price_amd)} → ${amdOrList(h.new_price_amd)}`;
      return `<li class="sp-history-item"><span class="sp-history-price">${escapeHtml(price)}</span><span class="muted">${who}</span>${costs.length ? `<span class="muted">${escapeHtml(costs.join(" · "))}${below ? ` <span class="badge badge-warning sp-flag">${escapeHtml(t("sp_flag_below_net"))}</span>` : ""}</span>` : ""}</li>`;
    };
    body.querySelector(".loading-state").outerHTML = rows.length ? `<ul class="sp-history-list">${rows.map(item).join("")}</ul>` : `<p class="empty-state">${t("sp_history_none")}</p>`;
  }

  // ---- every Gold customer's prices to check (management) --------------------------------------------------------------------
  async function openReviewAll() {
    const popup = openInfoPopup(`<h3>${escapeHtml(t("sp_review_all_title"))}</h3><p class="muted">${escapeHtml(t("sp_review_note"))}</p><p class="loading-state" role="status">${t("loading")}</p>`);
    const body = popup.querySelector(".info-popup-body");
    let rows;
    try {
      rows = await api.getSpecialPricesToReview();
    } catch (err) {
      body.querySelector(".loading-state").outerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    const groups = new Map();
    for (const r of rows) {
      if (!groups.has(r.customer_id)) groups.set(r.customer_id, { name: r.customer_name, rows: [], noCost: [] });
      if (onlyNoCost(r)) groups.get(r.customer_id).noCost.push(r.product_name);
      else groups.get(r.customer_id).rows.push(r);
    }
    const flagged = rows.some((r) => !onlyNoCost(r));
    const line = (r) => {
      const flags = reviewFlagTexts(r);
      const facts = [`${t("sp_review_price")} ${groupDigits(r.price_amd)}`, r.net_cost_amd != null ? `${t("sp_history_net")} ${groupDigits(r.net_cost_amd)}` : null, r.list_price_amd != null ? `${t("tier_silver")} ${groupDigits(r.list_price_amd)}` : null].filter(Boolean);
      return `<div class="sp-review-item"><span>${escapeHtml(r.product_name)}${r.unit && !String(r.product_name).toLowerCase().includes(String(r.unit).toLowerCase()) ? ` <span class="muted">${escapeHtml(r.unit)}</span>` : ""}</span><span class="muted">${escapeHtml(facts.join(" · "))}</span><span>${flags.map((f) => `<span class="badge badge-warning sp-flag">${escapeHtml(f)}</span>`).join("")}</span></div>`;
    };
    body.querySelector(".loading-state").outerHTML = rows.length
      ? `<div class="sp-review-list">${[...groups.entries()]
          .map(([id, g]) => `<section><button type="button" class="sp-review-customer" data-customer="${id}">${escapeHtml(g.name)}${g.rows.length ? ` (${g.rows.length})` : ""} ›</button>${g.rows.map(line).join("")}${noCostNoteHtml(g.noCost)}</section>`)
          .join("")}</div>${flagged ? "" : `<p class="empty-state">${t("sp_review_none")}</p>`}`
      : `<p class="empty-state">${t("sp_review_none")}</p>`;
    body.querySelectorAll("[data-customer]").forEach((btn) =>
      btn.addEventListener("click", () => {
        popup.remove();
        location.hash = `#/customers/${btn.dataset.customer}/special-prices`;
      })
    );
  }
  async function loadReview() {
    if (!reviews) return;
    try {
      const rows = await api.getSpecialPricesToReview(customerId);
      toReview = new Map(rows.filter((r) => !onlyNoCost(r)).map((r) => [r.product_id, r]));
      noCostNames = rows.filter(onlyNoCost).map((r) => r.product_name);
    } catch {
      toReview = new Map(); // offline: the chip simply shows no number
      noCostNames = [];
    }
  }

  // ---- Cancel / Reset / Submit ------------------------------------------------------------------------------------------
  const dirtyProducts = () => products.filter(isDirty);
  function updateBar() {
    const n = dirtyProducts().length;
    bar.hidden = n === 0;
    $("#sp-count").textContent = t("sp_changed_n").replace("{n}", String(n));
  }
  $("#sp-cancel").addEventListener("click", () => {
    edits.clear();
    render();
  });
  $("#sp-reset").addEventListener("click", () => {
    // every price of the whole list to the Silver price (still needs Submit)
    for (const p of products) {
      const silver = silverOf(p);
      if (silver > 0) edits.set(p.id, silver);
    }
    render();
    showToast(t("sp_reset_done"));
  });
  $("#sp-submit").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const changed = dirtyProducts();
    if (!changed.length) return;
    btn.disabled = true;
    try {
      const prices = changed.map((p) => {
        const now = edits.get(p.id);
        return { product_id: p.id, price_amd: now == null || now === goldList(p) ? null : now };
      });
      const result = await api.saveCustomerProductPrices(customerId, prices);
      special.clear();
      for (const r of result) special.set(r.product_id, Number(r.price_amd));
      belowLanding = new Set(result.filter((r) => r.below_landing).map((r) => r.product_id));
      edits.clear();
      await loadReview();
      showToast(t("sp_saved"));
      const below = [...belowLanding].map((id) => byId.get(id)?.name).filter(Boolean);
      if (below.length) openInfoPopup(`<p>${escapeHtml(t("sp_below_landing_warning"))}</p><p class="muted">${below.slice(0, 8).map(escapeHtml).join(", ")}${below.length > 8 ? "…" : ""}</p>`);
      render();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });
  searchInput.addEventListener(
    "input",
    debounce(() => {
      searchQuery = searchInput.value;
      render();
    }, 150)
  );

  render();
  (async () => {
    const [freq, ever] = await Promise.all([loadFrequentIds(), api.getOrderedProductIds(customerId).catch(() => []), loadReview()]);
    frequentIds = freq;
    everOrdered = ever;
    if (view.chip === "frequent" && !frequentList().length) view.chip = special.size ? "special" : brands[0] ?? "frequent";
    render();
  })();
}
