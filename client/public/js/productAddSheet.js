// "Add a new product" in a few taps (owner, 2026-11-07: admin and accountants). The fields are the Excel Products sheet's own: brand, name,
// size in liters (stored as "4L", the way the Excel sync writes it), family, Bronze / Silver / Retail prices and the HC code. When the Excel later
// has a product with the same brand, name and size, the sync links to this one instead of adding a second (erpSync.js claim step), so the
// stock and prices continue on the same product. A product with the same brand, name and size already in the app is refused (409) unless
// the person confirms it is a different one.
import { api } from "./api.js";
import { t } from "./i18n.js";
import { activateDialog, bindAmdInput, compressImage, escapeHtml, parseAmd, showToast } from "./util.js";
import { CATEGORY_LABEL_KEY } from "./productBrowse.js";

// the categories a new product can be put in (owner, 2026-11-07); stored as the product's family, as the Excel does
const PA_CATEGORIES = ["Engine oil", "Transmission", "Brake fluid", "Hydraulic", "Antifreeze", "Grease", "EV fluids", "Merch", "Other"];

const uniqueSorted = (values) => [...new Set(values.map((v) => String(v || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));

/**
 * Opens the sheet; `onSaved(product)` runs after the product is created. `supplier` (New purchase > "+ Product", owner 2026-12-10): the
 * product is made for that supplier's order -- its price per piece and pieces per box are asked, the selling prices are optional (the stock
 * starts at 0, so nobody sells it before it arrives; the arrival gives the accountant a task to set them), the brand starts as the supplier.
 */
export async function openAddProductSheet({ onSaved, supplier = null, name = "" } = {}) {
  let catalog = [];
  try {
    catalog = await api.listProducts();
  } catch {
    // the lists below are only suggestions
  }
  const brands = uniqueSorted(catalog.map((p) => p.brand));
  const families = uniqueSorted(catalog.map((p) => p.family));
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet product-add-sheet">
      <h2>${t("pa_title")}</h2>
      ${supplier ? `<p class="muted pa-for">${escapeHtml(t("pa_for_supplier").replace("{name}", () => supplier))}</p>` : ""}
      <form id="pa-form" autocomplete="off">
        <label>${t("brand")}<input name="brand" list="pa-brands" required maxlength="60" value="${escapeHtml(supplier && brands.some((b) => b.toLowerCase() === supplier.toLowerCase()) ? brands.find((b) => b.toLowerCase() === supplier.toLowerCase()) : "")}" /></label>
        <datalist id="pa-brands">${brands.map((b) => `<option value="${escapeHtml(b)}"></option>`).join("")}</datalist>
        <label>${t("product_name")}<input name="name" required maxlength="120" placeholder="${t("pa_name_hint")}" value="${escapeHtml(name)}" /></label>
        <div class="pa-two">
          <label>${t("pa_category")}
            <select name="category">${PA_CATEGORIES.map((c) => `<option value="${c}">${escapeHtml(t(CATEGORY_LABEL_KEY[c]))}</option>`).join("")}</select>
          </label>
          <label>${t("pa_size_l")}<input name="size" inputmode="decimal" placeholder="4" /></label>
        </div>
        <label id="pa-line-wrap">${t("pa_family")}<input name="family" list="pa-families" maxlength="40" placeholder="Edge, Magnatec, GTX…" /></label>
        <datalist id="pa-families">${families.map((f) => `<option value="${escapeHtml(f)}"></option>`).join("")}</datalist>
        ${
          supplier
            ? `<div class="pa-two">
          <label>${t("pa_cost_usd")}<input name="cost_usd" inputmode="decimal" placeholder="12.50" /></label>
          <label>${t("pa_pack_size")}<input name="pack_size" inputmode="numeric" placeholder="4" /></label>
        </div>`
            : ""
        }
        <div class="pa-two">
          <label>${t("tier_bronze")}<input name="bronze" class="amd-input" inputmode="numeric" ${supplier ? `placeholder="${t("pa_retail_hint")}"` : ""} /></label>
          <label>${t("tier_silver")}<input name="silver" class="amd-input" inputmode="numeric" placeholder="${t("pa_silver_hint")}" /></label>
        </div>
        <div class="pa-two">
          <label>${t("price_retail")}<input name="retail" class="amd-input" inputmode="numeric" placeholder="${t("pa_retail_hint")}" /></label>
          <label>${t("pa_hc_code")}<input name="hc_code" inputmode="numeric" maxlength="20" /></label>
        </div>
        <label class="pa-photo">${t("pa_photo")}<input type="file" name="photo" accept="image/*" /></label>
        <p class="muted pa-note">${t(supplier ? "pa_supplier_note" : "pa_link_note")}</p>
        <p class="form-error" id="pa-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="pa-cancel">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary" id="pa-save">${t("save")}</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelector("#pa-cancel").addEventListener("click", close);
  const form = overlay.querySelector("#pa-form");
  form.querySelectorAll(".amd-input").forEach((el) => bindAmdInput(el));
  const errorEl = overlay.querySelector("#pa-error");
  const saveBtn = overlay.querySelector("#pa-save");
  let confirmDuplicate = false;
  // a change after the "already exists" warning asks again
  form.addEventListener("input", () => {
    if (!confirmDuplicate) return;
    confirmDuplicate = false;
    saveBtn.textContent = t("save");
    errorEl.hidden = true;
  });
  // the product line only means something for engine oil (Edge, Magnatec...); every other category is the family itself
  const categoryEl = form.querySelector('[name="category"]');
  const paintCategory = () => {
    overlay.querySelector("#pa-line-wrap").hidden = categoryEl.value !== "Engine oil";
  };
  categoryEl.addEventListener("change", paintCategory);
  paintCategory();
  form.querySelector(supplier && form.querySelector('[name="brand"]').value ? '[name="name"]' : '[name="brand"]').focus();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const sizeText = String(data.get("size") || "").trim();
    const size = sizeText ? Number(sizeText.replace(",", ".")) : null;
    const category = String(data.get("category"));
    const bronze = parseAmd(data.get("bronze"));
    errorEl.hidden = true;
    // a size is needed for what is sold by the liter; merch (a stand, a cap) has none
    if ((size === null && category !== "Merch") || (size !== null && (!Number.isFinite(size) || size <= 0))) {
      errorEl.textContent = t("pa_size_invalid");
      errorEl.hidden = false;
      return;
    }
    if (!supplier && !(bronze > 0) && category !== "Merch") {
      errorEl.textContent = t("pa_price_invalid");
      errorEl.hidden = false;
      return;
    }
    // New purchase: the supplier's price of a piece and the pieces in a box (both optional; whole pieces in a box)
    const costText = String(data.get("cost_usd") ?? "").trim().replace(",", ".");
    const packText = String(data.get("pack_size") ?? "").trim();
    if (supplier && ((costText && !(Number(costText) >= 0)) || (packText && !(Number.isInteger(Number(packText)) && Number(packText) > 0)))) {
      errorEl.textContent = t("pa_cost_invalid");
      errorEl.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const family = category === "Engine oil" ? String(data.get("family") || "").trim() || "Engine Oil" : category;
      const product = supplier
        ? await api.addSupplierProduct({
            supplier,
            allow_duplicate: confirmDuplicate,
            product: {
              brand: String(data.get("brand")).trim(),
              name: String(data.get("name")).trim(),
              size_l: size,
              family,
              cost_usd: costText ? Number(costText) : null,
              pack_size: packText ? Number(packText) : null,
              bronze_price_amd: bronze ?? null,
              silver_price_amd: parseAmd(data.get("silver")) ?? null,
              retail_price_amd: parseAmd(data.get("retail")) ?? null,
              hc_code: String(data.get("hc_code") || "").trim() || null,
            },
          })
        : await api.createProduct({
        brand: String(data.get("brand")).trim(),
        name: String(data.get("name")).trim(),
        unit: size ? `${size}L` : null,
        size_l: size,
        family,
        unit_price_amd: bronze ?? 0,
        bronze_price_amd: bronze ?? 0,
        silver_price_amd: parseAmd(data.get("silver")) ?? bronze ?? 0,
        retail_price_amd: parseAmd(data.get("retail")) ?? null,
        hc_code: String(data.get("hc_code") || "").trim() || null,
        allow_duplicate: confirmDuplicate,
      });
      // the photo goes up right after the product exists (the server keeps it as the main photo)
      const photo = form.querySelector('[name="photo"]').files[0];
      if (photo) {
        const body = new FormData();
        body.append("kind", "front");
        body.append("image", await compressImage(photo, { maxDimension: 1600, quality: 0.82 }).catch(() => photo), "photo.jpg");
        await api.uploadProductPhoto(product.id, body).catch(() => showToast(t("pa_photo_failed")));
      }
      close();
      onSaved?.(product);
    } catch (err) {
      saveBtn.disabled = false;
      if (err.body?.code === "duplicate") {
        // same brand + name + size already there: say which, and let a second tap save it anyway
        confirmDuplicate = true;
        saveBtn.textContent = t("pa_save_anyway");
        errorEl.textContent = t("pa_duplicate").replace("{name}", err.body.existing?.name ?? "");
      } else errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });
}
