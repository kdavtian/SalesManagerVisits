// New purchase > "+ Product" (owner, 2026-12-10: "brand new products which don't exist in our stock and products; add them right from the
// new purchase page"; search + new in one place). Search the whole catalog: a tap puts that product on this supplier's list; not found ->
// "New product" opens the product sheet made for this supplier (price per piece, pieces per box, selling prices optional), the name typed
// in the search already in it. Server: POST /api/purchases/supplier-products (products/supplierProducts.js).
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, escapeHtml } from "../../util.js";
import { searchProducts } from "../../productSearch.js";
import { normalizeUnitLabel } from "../../productSort.js";

const SHOWN = 30; // the first matches; typing more narrows them

/** `exclude` = product ids already on the supplier's card; `onAdded(productId)` after the product is on the supplier's list. */
export function openAddToSupplierSheet({ supplier, exclude = new Set(), onAdded }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet pn-add-sheet" aria-labelledby="pn-add-title">
      <button type="button" class="icon-btn sheet-close-x" data-close aria-label="${t("close")}">${icons.close}</button>
      <h2 id="pn-add-title" class="pn-add-title">${escapeHtml(t("pn_add_title").replace("{name}", () => supplier))}</h2>
      <input type="search" id="pn-add-find" class="pn-add-find" placeholder="${t("pn_add_find")}" aria-label="${t("pn_add_find")}" autocomplete="off" />
      <div class="pn-add-list" id="pn-add-list" role="list"><p class="loading-state" role="status">${t("loading")}</p></div>
      <p class="form-error" id="pn-add-error" role="alert" hidden></p>
      <button type="button" class="btn btn-primary btn-block btn-has-icon pn-add-new" id="pn-add-new">${icons.plus}<span>${t("pa_title")}</span></button>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
  const find = overlay.querySelector("#pn-add-find");
  const list = overlay.querySelector("#pn-add-list");
  const errorEl = overlay.querySelector("#pn-add-error");
  let catalog = [];

  function paint() {
    const q = find.value.trim();
    // not yet on this card; with nothing typed, nothing listed (the whole catalog is long): the field says what to do
    const matches = q ? searchProducts(catalog.filter((p) => p.active !== false && !exclude.has(p.id)), q).slice(0, SHOWN) : [];
    list.innerHTML = !q
      ? `<p class="muted pn-add-empty">${t("pn_add_type")}</p>`
      : matches.length
        ? matches
            .map((p) => {
              const size = p.unit ? normalizeUnitLabel(p.unit) : "";
              return `<button type="button" class="pn-add-item" role="listitem" data-pick="${p.id}">
                <span class="pn-add-name">${escapeHtml([p.brand, p.name].filter(Boolean).join(" "))}${size ? ` <span class="inventory-row-size-chip">${escapeHtml(size)}</span>` : ""}</span>
                ${p.sku ? `<span class="muted pn-add-sku">${escapeHtml(p.sku)}</span>` : ""}
              </button>`;
            })
            .join("")
        : `<p class="muted pn-add-empty">${t("pn_add_none")}</p>`;
  }
  api
    .listProducts()
    .then((rows) => {
      catalog = rows ?? [];
      if (overlay.isConnected) paint();
    })
    .catch((err) => {
      if (overlay.isConnected) list.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    });
  find.addEventListener("input", paint);
  find.focus();

  list.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-pick]");
    if (!b || b.disabled) return;
    b.disabled = true;
    errorEl.hidden = true;
    try {
      await api.addSupplierProduct({ supplier, product_id: Number(b.dataset.pick) });
      close();
      onAdded?.(Number(b.dataset.pick));
    } catch (err) {
      b.disabled = false;
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });
  overlay.querySelector("#pn-add-new").addEventListener("click", async () => {
    const name = find.value.trim();
    close();
    const { openAddProductSheet } = await import("../../productAddSheet.js");
    openAddProductSheet({ supplier, name, onSaved: (product) => onAdded?.(product.id) });
  });
}
