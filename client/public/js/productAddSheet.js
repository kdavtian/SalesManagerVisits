// The product card form (owner, 2026-11-07 "add a new product in a few taps"; 2026-12-10 "all product cards include: Brand, Supplier
// (optional), product name, size, quantity per pack (optional), weight (optional), purchase price USD, landing cost AMD (calculated from
// the purchase price), net cost, bronze, silver, gold (optional), retail prices, monthly sale volume (qty, liter)").
// One sheet for a new product (Products, Price list, New order) and for editing one (the product's page, Products).
// Size is stored as "4L" in `unit` (the way the Excel sync writes it) and in size_l. When the Excel later has a product with the same brand,
// name and size, the sync links to this one instead of adding a second (erpSync.js claim step). A product with the same brand, name and
// size already in the app is refused (409) unless the person confirms it is a different one.
// Who: adding = canAddProducts (managers + sales director), editing = canManageProducts. The purchase side (supplier, USD price, landing,
// net, gold) shows only to the roles that see costs (the server strips it for the rest anyway).
// For a supplier (New purchase > "+ Product", owner 2026-12-10): the product is made for that supplier's order -- the supplier's price of a
// piece is asked (with the pieces in a box), the selling prices are optional (the stock starts at 0, so nobody sells it before it arrives;
// the arrival gives the accountant a task to set them), the brand starts as the supplier when it is one, and the supplier is the card's.
import { api } from "./api.js";
import { t } from "./i18n.js";
import { state } from "./state.js";
import { canManageProducts, seesProductCosts } from "./shared/roles.js";
import { netCost } from "./costModel.js";
import { activateDialog, bindAmdInput, compressImage, escapeHtml, formatAmd, groupDigits, parseAmd, showToast } from "./util.js";
import { CATEGORY_LABEL_KEY } from "./productBrowse.js";

// the categories a product can be put in (owner, 2026-11-07); stored as the product's family, as the Excel does
const PA_CATEGORIES = ["Engine oil", "Transmission", "Brake fluid", "Hydraulic", "Antifreeze", "Grease", "EV fluids", "Merch", "Other"];

const uniqueSorted = (values) => [...new Set(values.map((v) => String(v || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
// a decimal typed with a comma or spaces; empty = null
const decimal = (v) => {
  const text = String(v ?? "").replace(/\s/g, "").replace(",", ".");
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : NaN;
};
const shown = (n) => (n == null ? "" : String(n));
const categoryOf = (family) => {
  const f = String(family || "").trim();
  if (!f) return "Engine oil";
  const hit = PA_CATEGORIES.find((c) => c.toLowerCase() === f.toLowerCase());
  return hit ?? "Engine oil";
};

/** A new product. `onSaved(product)` runs after it is created. `prefill`: { name } (the search text). `supplier`: made for New purchase. */
export function openAddProductSheet({ onSaved, prefill = {}, supplier = null, name = "" } = {}) {
  return openProductCardSheet({ product: null, onSaved, prefill: { ...prefill, ...(name ? { name } : {}) }, supplier });
}

/** Edit a product (product managers). `onSaved(product)` runs after the change is saved. */
export async function openEditProductSheet(productId, { onSaved } = {}) {
  const product = await api.getProduct(productId);
  return openProductCardSheet({ product, onSaved });
}

async function openProductCardSheet({ product, onSaved, prefill = {}, supplier = null }) {
  const role = state.user?.role;
  const costs = seesProductCosts(role);
  const editing = Boolean(product);
  let catalog = [];
  let suppliers = [];
  // both lists are only suggestions: the form works without them
  await Promise.all([
    api.listProducts().then((list) => (catalog = list)).catch(() => {}),
    costs ? api.listCardSuppliers().then((list) => (suppliers = list)).catch(() => {}) : null,
  ]);
  const brands = uniqueSorted(catalog.map((p) => p.brand));
  const families = uniqueSorted(catalog.map((p) => p.family));
  const p = product ?? {};
  // the product's own supplier is always a choice, even when it is no longer active or the list did not load: saving the card for
  // another change must not drop it
  const supplierChoices = () =>
    p.supplier_id != null && !suppliers.some((s) => s.id === Number(p.supplier_id))
      ? [...suppliers, { id: Number(p.supplier_id), name: p.supplier_name || `#${p.supplier_id}` }]
      : suppliers;
  // New purchase: the brand starts as the supplier when the supplier is also a brand (Castrol)
  const supplierBrand = supplier ? brands.find((b) => b.toLowerCase() === String(supplier).trim().toLowerCase()) ?? "" : "";
  const category = categoryOf(p.family);
  const size = p.size_l != null ? Number(p.size_l) : null;
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet product-add-sheet">
      <h2>${editing ? t("pa_edit_title") : t("pa_title")}</h2>
      ${supplier ? `<p class="muted pa-for">${escapeHtml(t("pa_for_supplier").replace("{name}", () => supplier))}</p>` : ""}
      <form id="pa-form" autocomplete="off">
        <label>${t("brand")}<input name="brand" list="pa-brands" required maxlength="60" value="${escapeHtml(p.brand ?? supplierBrand)}" /></label>
        <datalist id="pa-brands">${brands.map((b) => `<option value="${escapeHtml(b)}"></option>`).join("")}</datalist>
        ${
          costs && !supplier
            ? `<label>${t("pa_supplier")}
                <select name="supplier_id"><option value="">${t("pa_supplier_none")}</option>${supplierChoices()
                  .map((s) => `<option value="${s.id}"${Number(p.supplier_id) === s.id ? " selected" : ""}>${escapeHtml(s.name)}</option>`)
                  .join("")}</select>
              </label>`
            : ""
        }
        <label>${t("product_name")}<input name="name" required maxlength="120" placeholder="${t("pa_name_hint")}" value="${escapeHtml(p.name ?? prefill.name ?? "")}" /></label>
        <div class="pa-two">
          <label>${t("pa_category")}
            <select name="category">${PA_CATEGORIES.map((c) => `<option value="${c}"${c === category ? " selected" : ""}>${escapeHtml(t(CATEGORY_LABEL_KEY[c]))}</option>`).join("")}</select>
          </label>
          <label>${t("pa_size_l")}<input name="size" inputmode="decimal" placeholder="4" value="${shown(size)}" /></label>
        </div>
        <label id="pa-line-wrap">${t("pa_family")}<input name="family" list="pa-families" maxlength="40" placeholder="Edge, Magnatec, GTX…" value="${escapeHtml(category === "Engine oil" && p.family && p.family !== "Engine Oil" ? p.family : "")}" /></label>
        <datalist id="pa-families">${families.map((f) => `<option value="${escapeHtml(f)}"></option>`).join("")}</datalist>
        <div class="pa-two">
          <label>${t("pa_items_per_pack")}<input name="items_per_pack" inputmode="numeric" placeholder="${t("pa_optional")}" value="${shown(p.items_per_pack != null ? Number(p.items_per_pack) : null)}" /></label>
          <label>${t("pa_pack_kg")}<input name="pack_netto_kg" inputmode="decimal" placeholder="${t("pa_optional")}" value="${shown(p.pack_netto_kg != null ? Number(p.pack_netto_kg) : null)}" /></label>
        </div>
        ${supplier && !costs ? `<label>${t("pa_cost_usd")}<input name="cost_usd" inputmode="decimal" placeholder="12.50" /></label>` : ""}
        ${
          costs
            ? `<h3 class="pa-section">${t("pa_costs")}</h3>
              ${
                // for a supplier the price of a PIECE (as on the purchase); the box's price follows from the pieces in a box
                supplier
                  ? `<label>${t("pa_cost_usd")}<input name="cost_usd" inputmode="decimal" placeholder="12.50" /></label>`
                  : `<label>${t("pa_pack_cost_usd")}<input name="pack_cost_usd" inputmode="decimal" placeholder="$" value="${shown(p.pack_cost_usd != null ? Number(p.pack_cost_usd) : null)}" /></label>`
              }
              <div class="pa-figures" aria-live="polite">
                <div class="pd-row"><span class="muted">${t("landing_cost")}</span><span class="pd-amount" id="pa-landing">—</span></div>
                <div class="pd-row"><span class="muted">${t("net_cost")}</span><span class="pd-amount" id="pa-net">—</span></div>
                <p class="muted pa-note" id="pa-landing-note" hidden></p>
              </div>
              <label id="pa-net-wrap" hidden>${t("net_cost")}<input name="net_cost_amd" class="amd-input" inputmode="numeric" placeholder="${t("pa_net_hint")}" value="${p.net_cost_workbook_amd != null ? groupDigits(p.net_cost_workbook_amd) : p.net_cost_amd != null ? groupDigits(p.net_cost_amd) : ""}" /></label>`
            : ""
        }
        <h3 class="pa-section">${t("product_prices")}</h3>
        <div class="pa-two">
          <label>${t("tier_bronze")}<input name="bronze" class="amd-input" inputmode="numeric" ${supplier ? `placeholder="${t("pa_optional")}"` : ""} value="${p.bronze_price_amd != null ? groupDigits(p.bronze_price_amd) : ""}" /></label>
          <label>${t("tier_silver")}<input name="silver" class="amd-input" inputmode="numeric" placeholder="${t("pa_silver_hint")}" value="${p.silver_price_amd != null ? groupDigits(p.silver_price_amd) : ""}" /></label>
        </div>
        <div class="pa-two">
          ${costs ? `<label>${t("tier_gold")}<input name="gold" class="amd-input" inputmode="numeric" placeholder="${t("pa_optional")}" value="${p.gold_price_amd != null ? groupDigits(p.gold_price_amd) : ""}" /></label>` : ""}
          <label>${t("price_retail")}<input name="retail" class="amd-input" inputmode="numeric" placeholder="${t("pa_retail_hint")}" value="${p.retail_price_amd != null ? groupDigits(p.retail_price_amd) : ""}" /></label>
        </div>
        <label>${t("pa_hc_code")}<input name="hc_code" inputmode="numeric" maxlength="20" value="${escapeHtml(p.hc_code ?? "")}" /></label>
        ${
          editing
            ? `<div class="pd-row pa-volume"><span class="muted">${t("pa_monthly_volume")}</span><span class="pd-amount">${volumeText(p)}</span></div>
              <label class="settings-toggle-row"><span>${t("active")}</span>
                <button type="button" class="toggle-switch" id="pa-active" role="switch" aria-checked="${p.active !== false}"><span class="toggle-thumb"></span></button>
              </label>`
            : canManageProducts(role)
              ? `<label class="pa-photo">${t("pa_photo")}<input type="file" name="photo" accept="image/*" /></label>`
              : ""
        }
        <p class="muted pa-note">${editing && p.erp_product_id ? t("pa_excel_note") : editing ? "" : t(supplier ? "pa_supplier_note" : "pa_link_note")}</p>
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
  const field = (name) => form.querySelector(`[name="${name}"]`);
  const errorEl = overlay.querySelector("#pa-error");
  const saveBtn = overlay.querySelector("#pa-save");
  let active = p.active !== false;
  overlay.querySelector("#pa-active")?.addEventListener("click", (e) => {
    active = !active;
    e.currentTarget.setAttribute("aria-checked", String(active));
  });
  let confirmDuplicate = false;
  // a change after the "already exists" warning asks again
  form.addEventListener("input", () => {
    if (!confirmDuplicate) return;
    confirmDuplicate = false;
    saveBtn.textContent = t("save");
    errorEl.hidden = true;
  });
  // the product line only means something for engine oil (Edge, Magnatec...); every other category is the family itself
  const categoryEl = field("category");
  const paintCategory = () => {
    overlay.querySelector("#pa-line-wrap").hidden = categoryEl.value !== "Engine oil";
  };
  categoryEl.addEventListener("change", paintCategory);
  paintCategory();

  // ---- landing and net cost, live: the server calculates the landing cost from the purchase price at the App configuration's rates
  // (the same number it stores); the net cost follows at the Silver price, as the product page shows it
  const initialLanding = p.landing_cost_amd != null ? Number(p.landing_cost_amd) : null;
  let landing = initialLanding;
  let previewSeq = 0;
  let previewTimer = null;
  const landingEl = overlay.querySelector("#pa-landing");
  const netEl = overlay.querySelector("#pa-net");
  const noteEl = overlay.querySelector("#pa-landing-note");
  const netWrap = overlay.querySelector("#pa-net-wrap");
  function paintNet() {
    if (!costs) return;
    landingEl.textContent = landing ? formatAmd(landing) : "—";
    const price = parseAmd(field("silver").value) ?? parseAmd(field("bronze").value);
    const liters = decimal(field("size").value);
    const net = landing && price > 0 && liters > 0 ? netCost({ landing, price, liters }).net : null;
    netEl.textContent = net ? formatAmd(Math.round(net)) : "—";
    // no purchase price: the net cost is typed by hand, as before (Merch, a product bought outside the model)
    netWrap.hidden = Boolean(landing);
  }
  // the price of a box: typed, or for a supplier the price of a piece x the pieces in a box (one piece when not known)
  const boxUsd = () => {
    if (!supplier) return decimal(field("pack_cost_usd")?.value);
    const piece = decimal(field("cost_usd").value);
    const items = decimal(field("items_per_pack").value);
    return piece > 0 ? Math.round(piece * (items > 0 ? items : 1) * 10000) / 10000 : null;
  };
  function askPreview() {
    if (!costs) return;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const seq = ++previewSeq;
      const body = {
        brand: field("brand").value.trim(),
        size_l: decimal(field("size").value),
        items_per_pack: decimal(field("items_per_pack").value),
        pack_netto_kg: decimal(field("pack_netto_kg").value),
        pack_cost_usd: boxUsd(),
        excel: Boolean(p.erp_product_id), // an Excel product gets no estimate (the server keeps the workbook's figure)
      };
      if (!(body.pack_cost_usd > 0)) {
        // no purchase price: nothing to calculate; a product that never had one keeps the Excel's own landing cost
        landing = editing && !p.pack_cost_usd ? initialLanding : null;
        noteEl.hidden = true;
        paintNet();
        return;
      }
      try {
        const r = await api.productCardPreview(body);
        if (seq !== previewSeq) return; // an older answer than the last thing typed
        landing = r.landing_cost_amd;
        noteEl.textContent = r.estimated ? t("pa_landing_estimated") : "";
        noteEl.hidden = !r.estimated;
      } catch {
        // offline or a slow answer: the figure is calculated again on save
      }
      paintNet();
    }, 300);
  }
  if (costs) {
    for (const name of ["brand", "size", "items_per_pack", "pack_netto_kg", supplier ? "cost_usd" : "pack_cost_usd"]) field(name).addEventListener("input", askPreview);
    for (const name of ["bronze", "silver"]) field(name).addEventListener("input", paintNet);
    paintNet();
    if (p.pack_cost_usd) askPreview();
  }
  (editing || (supplier && field("brand").value) ? field("name") : field("brand")).focus();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const sizeVal = decimal(field("size").value);
    const cat = categoryEl.value;
    const bronze = parseAmd(field("bronze").value);
    const items = decimal(field("items_per_pack").value);
    const kg = decimal(field("pack_netto_kg").value);
    const usd = costs && !supplier ? decimal(field("pack_cost_usd").value) : null;
    const pieceUsd = supplier ? decimal(field("cost_usd").value) : null;
    errorEl.hidden = true;
    const fail = (key) => {
      errorEl.textContent = t(key);
      errorEl.hidden = false;
    };
    // a size is needed for what is sold by the liter; merch (a stand, a cap) has none
    if ((sizeVal === null && cat !== "Merch") || (sizeVal !== null && !(sizeVal > 0))) return fail("pa_size_invalid");
    // the selling price is optional for a supplier's new product (owner 2026-12-10): the stock is 0 until it arrives
    if (!supplier && !(bronze > 0) && cat !== "Merch") return fail("pa_price_invalid");
    if ((items !== null && !(items > 0 && Number.isInteger(items))) || (kg !== null && !(kg > 0)) || (usd !== null && !(usd >= 0)) || (pieceUsd !== null && !(pieceUsd >= 0))) return fail("pa_number_invalid");
    const payload = {
      brand: field("brand").value.trim(),
      name: field("name").value.trim(),
      unit: sizeVal ? `${sizeVal}L` : null,
      size_l: sizeVal,
      family: cat === "Engine oil" ? field("family").value.trim() || "Engine Oil" : cat,
      unit_price_amd: bronze ?? 0,
      bronze_price_amd: bronze ?? 0,
      silver_price_amd: parseAmd(field("silver").value) ?? bronze ?? 0,
      retail_price_amd: parseAmd(field("retail").value) ?? null,
      hc_code: field("hc_code").value.trim() || null,
      items_per_pack: items,
      pack_netto_kg: kg,
    };
    if (costs) {
      payload.pack_cost_usd = usd || null;
      payload.gold_price_amd = parseAmd(field("gold").value) ?? null;
      // for a supplier the card's supplier is set by the server (supplierProducts.js); there is no choice on the form
      if (field("supplier_id")) payload.supplier_id = field("supplier_id").value ? Number(field("supplier_id").value) : null;
      if (!netWrap.hidden) payload.net_cost_amd = parseAmd(field("net_cost_amd").value) ?? null;
    }
    saveBtn.disabled = true;
    try {
      let saved;
      if (editing) {
        // only what changed, so an untouched price is not written again (price history, the Excel lock)
        const before = {
          brand: p.brand ?? "", name: p.name ?? "", unit: p.unit ?? null, size_l: p.size_l != null ? Number(p.size_l) : null, family: p.family ?? null,
          unit_price_amd: Number(p.unit_price_amd), bronze_price_amd: p.bronze_price_amd != null ? Number(p.bronze_price_amd) : null,
          silver_price_amd: p.silver_price_amd != null ? Number(p.silver_price_amd) : null, retail_price_amd: p.retail_price_amd != null ? Number(p.retail_price_amd) : null,
          hc_code: p.hc_code ?? null, items_per_pack: p.items_per_pack != null ? Number(p.items_per_pack) : null, pack_netto_kg: p.pack_netto_kg != null ? Number(p.pack_netto_kg) : null,
          pack_cost_usd: p.pack_cost_usd != null ? Number(p.pack_cost_usd) : null, gold_price_amd: p.gold_price_amd != null ? Number(p.gold_price_amd) : null,
          supplier_id: p.supplier_id ?? null, net_cost_amd: p.net_cost_workbook_amd ?? p.net_cost_amd ?? null,
        };
        const changes = Object.fromEntries(Object.entries(payload).filter(([k, v]) => (v ?? null) !== (before[k] ?? null)));
        // the unit follows the size; a product without a size keeps its own unit text
        if (changes.unit === null && before.unit && sizeVal === null) delete changes.unit;
        if (active !== (p.active !== false)) changes.active = active;
        saved = Object.keys(changes).length ? await api.updateProduct(p.id, changes) : p;
      } else if (supplier) {
        // made for this supplier's purchase: stock 0, the supplier's price, on the supplier's New purchase list (supplierProducts.js)
        saved = await api.addSupplierProduct({
          supplier,
          allow_duplicate: confirmDuplicate,
          product: {
            brand: payload.brand, name: payload.name, size_l: sizeVal, family: payload.family, hc_code: payload.hc_code,
            cost_usd: pieceUsd, pack_size: items, pack_netto_kg: kg,
            bronze_price_amd: bronze ?? null, silver_price_amd: parseAmd(field("silver").value) ?? null, retail_price_amd: payload.retail_price_amd,
            gold_price_amd: costs ? parseAmd(field("gold").value) ?? null : null,
            // typed by hand when there is no purchase price to work it out from (Merch)
            net_cost_amd: costs && !netWrap.hidden ? parseAmd(field("net_cost_amd").value) ?? null : null,
          },
        });
      } else {
        saved = await api.createProduct({ ...payload, allow_duplicate: confirmDuplicate });
      }
      // a new product's photo goes up right after it exists (the server keeps it as the main photo)
      const photo = editing ? null : field("photo")?.files[0];
      if (photo) {
        const body = new FormData();
        body.append("kind", "front");
        body.append("image", await compressImage(photo, { maxDimension: 1600, quality: 0.82 }).catch(() => photo), "photo.jpg");
        await api.uploadProductPhoto(saved.id, body).catch(() => showToast(t("pa_photo_failed")));
      }
      close();
      onSaved?.(saved);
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

/** "12 pcs · 48 L a month" (the Excel's sales of the last 90 days / 3) */
export function volumeText(p) {
  const qty = Number(p.monthly_qty) || 0;
  const liters = p.monthly_liters != null ? Number(p.monthly_liters) : null;
  return `${groupDigits(Math.round(qty))} ${t("warehouse_pcs_suffix")}${liters != null ? ` · ${groupDigits(Math.round(liters))} L` : ""}`;
}
