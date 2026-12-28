// The product card form (owner, 2026-11-07 "add a new product in a few taps"; 2026-12-10 "all product cards include: Brand, Supplier
// (optional), product name, size, quantity per pack (optional), weight (optional), purchase price USD, landing cost AMD (calculated from
// the purchase price), net cost, bronze, silver, gold (optional), retail prices, monthly sale volume (qty, liter)").
// One sheet for a new product (Products, Price list, New order) and for editing one (the product's page, Products).
// Size is stored as "4L" in `unit` (the way the Excel sync writes it) and in size_l. When the Excel later has a product with the same brand,
// name and size, the sync links to this one instead of adding a second (erpSync.js claim step). A product with the same brand, name and
// size already in the app is refused (409) unless the person confirms it is a different one.
// Who: adding = canAddProducts (managers + sales director), editing = canManageProducts. The purchase side (supplier, USD price, landing,
// net, gold) shows only to the roles that see costs (the server strips it for the rest anyway).
import { weightWarningHtml } from "./views/purchases/packWeights.js";
import { api } from "./api.js";
import { t } from "./i18n.js";
import { state } from "./state.js";
import { samePriceShown, withPricesSeen } from "./shared/priceProposal.js";
import { canManageProducts, seesProductCosts } from "./shared/roles.js";
import { INPUT_LIMITS, checkNumberInput, netCost } from "./costModel.js";
import { companyRates, loadCompanyCostModel } from "./companyCostModel.js";
import { activateDialog, bindAmdInput, compressImage, escapeHtml, formatAmd, groupDigits, parseAmd, showToast } from "./util.js";
import { CATEGORY_LABEL_KEY } from "./productBrowse.js";
import { displayNames, nameKey } from "./shared/nameKey.js";
import { applyExcelLock, excelLockHintHtml, isExcelLocked, wireExcelLockHint, withoutExcelLocked } from "./excelLock.js";

// the categories a product can be put in (owner, 2026-11-07); stored as the product's family, as the Excel does
const PA_CATEGORIES = ["Engine oil", "Transmission", "Brake fluid", "Hydraulic", "Antifreeze", "Grease", "EV fluids", "Merch", "Other"];

// Names compared without case or extra spaces (owner 2026-12-11: "Castrol and CASTROL are the same"): one entry per name, written the way
// most products write it (shared/nameKey.js, the same rule every brand list uses).
export const uniqueNames = displayNames;
// the families that are categories, not product lines
const NOT_A_LINE = new Set(["engine oil", "transmission oils", "on"]);
const NEW = "__new";
// the categories whose products may have no litres (merch never shows the field)
const NO_LITERS_CATEGORIES = new Set(["Merch", "Grease", "Other"]);
// A chooser of known names (brand, product line) with "+ New ..." that opens a text field (owner 2026-12-11: the phone's own suggestion
// list showed a different, mixed list each time). The text field `name` holds the value the form saves.
function pickerHtml(name, label, values, current, { none, newLabel }) {
  const hit = values.find((v) => nameKey(v) === nameKey(current));
  const typed = current && !hit;
  return `<label>${label}
      <select name="${name}_pick">
        <option value="">${escapeHtml(none)}</option>
        ${values.map((v) => `<option value="${escapeHtml(v)}"${v === hit ? " selected" : ""}>${escapeHtml(v)}</option>`).join("")}
        <option value="${NEW}"${typed ? " selected" : ""}>${escapeHtml(newLabel)}</option>
      </select>
    </label>
    <label class="pa-new-name" data-new-for="${name}"${typed ? "" : " hidden"}>${escapeHtml(newLabel)}
      <input name="${name}" maxlength="${name === "brand" ? 60 : 40}" value="${escapeHtml(hit ?? current ?? "")}" />
    </label>`;
}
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

/** A new product. `onSaved(product)` runs after it is created. `prefill`: { name } (New order's search text), { supplier } (the supplier's
 * name or the real supplier a transporter carries, from Purchases: chosen on the card when it is in the list), { sizeOf: product } (another
 * size of a product, owner 2026-12-11: brand, name, category, line and supplier kept; size, code, pack and prices typed new). */
export function openAddProductSheet({ onSaved, prefill = {} } = {}) {
  return openProductCardSheet({ product: null, onSaved, prefill });
}

/** Edit a product (product managers). `onSaved(product)` runs after the change is saved. */
export async function openEditProductSheet(productId, { onSaved } = {}) {
  const product = await api.getProduct(productId);
  return openProductCardSheet({ product, onSaved });
}

async function openProductCardSheet({ product, onSaved, prefill = {} }) {
  const role = state.user?.role;
  const costs = seesProductCosts(role);
  const editing = Boolean(product);
  let catalog = [];
  let suppliers = [];
  // both lists are only suggestions: the form works without them
  await Promise.all([
    api.listProducts().then((list) => (catalog = list)).catch(() => {}),
    costs ? api.listCardSuppliers().then((list) => (suppliers = list)).catch(() => {}) : null,
    // the company cost model (the net cost shown on the card is computed with the company's rates, not this app's built-in ones)
    costs ? loadCompanyCostModel().catch(() => {}) : null,
  ]);
  const brands = uniqueNames(catalog.map((x) => x.brand));
  // the product lines of each brand (engine oil only: every other category is the family itself)
  const linesOf = (brand) =>
    uniqueNames(catalog.filter((x) => nameKey(x.brand) === nameKey(brand) && categoryOf(x.family) === "Engine oil" && !NOT_A_LINE.has(nameKey(x.family))).map((x) => x.family));
  // a new product from Purchases starts with that purchase's supplier: its name, or a transporter whose goods come from it. A supplier
  // known only from the Excel purchases (or switched off) has no row the card can choose: it is added (or made active again) first, so
  // the product is never saved without the supplier it was added for (review 2026-12-11)
  const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
  const wanted = clean(prefill.supplier).toLowerCase();
  let prefillSupplier = null;
  if (!product && wanted && costs) {
    prefillSupplier =
      (suppliers.find((s) => clean(s.name).toLowerCase() === wanted) ?? suppliers.find((s) => clean(s.goods_from).toLowerCase() === wanted))?.id ?? null;
    if (!prefillSupplier) {
      const made = await api.addSupplier(clean(prefill.supplier)).catch(() => null);
      if (made?.id) {
        suppliers = [...suppliers.filter((s) => s.id !== made.id), { id: made.id, name: made.name, goods_from: made.goods_from ?? null }];
        prefillSupplier = made.id;
      }
    }
  }
  const base = prefill.sizeOf;
  const p = product ?? (base ? { brand: base.brand, name: base.name, family: base.family, supplier_id: costs ? base.supplier_id : null } : prefillSupplier ? { supplier_id: prefillSupplier } : {});
  // the product's own supplier is always a choice, even when it is no longer active or the list did not load: saving the card for
  // another change must not drop it
  const supplierChoices = () =>
    p.supplier_id != null && !suppliers.some((s) => s.id === Number(p.supplier_id))
      ? [...suppliers, { id: Number(p.supplier_id), name: p.supplier_name || `#${p.supplier_id}` }]
      : suppliers;
  const category = categoryOf(p.family);
  const size = p.size_l != null ? Number(p.size_l) : null;
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet product-add-sheet">
      <h2>${editing ? t("pa_edit_title") : base ? escapeHtml(t("pa_new_size_title").replace("{name}", base.name ?? "")) : t("pa_title")}</h2>
      <form id="pa-form" autocomplete="off">
        ${pickerHtml("brand", t("brand"), brands, p.brand ?? "", { none: t("pa_choose"), newLabel: t("pa_new_brand") })}
        ${
          costs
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
          <label id="pa-size-wrap">${t("pa_size_l")}<input name="size" inputmode="decimal" placeholder="4" value="${shown(size)}" /></label>
        </div>
        <div id="pa-line-wrap">${pickerHtml("family", t("pa_family"), linesOf(p.brand), category === "Engine oil" && p.family && !NOT_A_LINE.has(nameKey(p.family)) ? p.family : "", { none: t("pa_no_line"), newLabel: t("pa_new_line") })}</div>
        <div class="pa-two">
          <label>${t("pa_items_per_pack")}<input name="items_per_pack" inputmode="numeric" placeholder="${t("pa_optional")}" value="${shown(p.items_per_pack != null ? Number(p.items_per_pack) : null)}" /></label>
          <label>${t("pa_pack_kg")}<input name="pack_netto_kg" inputmode="decimal" placeholder="${t("pa_optional")}" value="${shown(p.pack_netto_kg != null ? Number(p.pack_netto_kg) : null)}" /></label>
        </div>
        <div id="pa-kg-warn" aria-live="polite"></div>
        ${
          costs
            ? `<h3 class="pa-section">${t("pa_costs")}</h3>
              <label>${t("pa_pack_cost_usd")}<input name="pack_cost_usd" inputmode="decimal" placeholder="$" value="${shown(p.pack_cost_usd != null ? Number(p.pack_cost_usd) : null)}" /></label>
              <div class="pa-figures" aria-live="polite">
                <div class="pd-row"><span class="muted">${t("landing_cost")}</span><span class="pd-amount" id="pa-landing">—</span></div>
                <div class="pd-row"><span class="muted">${t("net_cost")}</span><span class="pd-amount" id="pa-net">—</span></div>
                <p class="muted pa-note" id="pa-landing-note" hidden></p>
              </div>`
            : ""
        }
        <h3 class="pa-section">${t("product_prices")}</h3>
        <div class="pa-two">
          <label>${t("tier_bronze")}<input name="bronze" class="amd-input" inputmode="numeric" value="${p.bronze_price_amd != null ? groupDigits(p.bronze_price_amd) : ""}" /></label>
          <label>${t("tier_silver")}<input name="silver" class="amd-input" inputmode="numeric" placeholder="${t("pa_silver_hint")}" value="${p.silver_price_amd != null ? groupDigits(p.silver_price_amd) : ""}" /></label>
        </div>
        <div class="pa-two">
          ${costs ? `<label>${t("tier_gold")}<input name="gold" class="amd-input" inputmode="numeric" placeholder="${t("pa_optional")}" value="${p.gold_price_amd != null ? groupDigits(p.gold_price_amd) : ""}" /></label>` : ""}
          <label>${t("price_retail")}<input name="retail" class="amd-input" inputmode="numeric" placeholder="${t("pa_retail_hint")}" value="${p.retail_price_amd != null ? groupDigits(p.retail_price_amd) : ""}" /></label>
        </div>
        <div class="pa-two">
          <label>${t("pa_sku")}<input name="sku" maxlength="64" autocapitalize="characters" spellcheck="false" placeholder="${t("pa_optional")}" value="${escapeHtml(p.sku ?? "")}" /></label>
          <label>${t("pa_hc_code")}<input name="hc_code" inputmode="numeric" maxlength="20" value="${escapeHtml(p.hc_code ?? "")}" /></label>
        </div>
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
        ${editing ? excelLockHintHtml(p) : `<p class="muted pa-note">${t("pa_link_note")}</p>`}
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
  // The fields the Excel sync is in charge of (the product's excel_locked, excelLock.js): shown, not editable, never part of the save.
  // The category and the line are both the product's family; the Bronze field is the base price too.
  if (editing) {
    applyExcelLock(form, p, {
      '[name="category"]': "family", '[name="family_pick"]': "family", '[name="family"]': "family", '[name="size"]': "size_l",
      '[name="items_per_pack"]': "items_per_pack", '[name="pack_netto_kg"]': "pack_netto_kg", '[name="pack_cost_usd"]': "pack_cost_usd",
      '[name="bronze"]': ["bronze_price_amd", "unit_price_amd"], '[name="silver"]': "silver_price_amd", '[name="gold"]': "gold_price_amd",
      '[name="retail"]': "retail_price_amd", '[name="sku"]': "sku", '[name="hc_code"]': "hc_code", "#pa-active": "active",
    });
    wireExcelLockHint(form);
  }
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
  // the choosers: a known name goes into the saved field; "+ New" shows the field to type one
  function bindPicker(name, onChange) {
    const pick = field(`${name}_pick`);
    const wrap = overlay.querySelector(`[data-new-for="${name}"]`);
    pick.addEventListener("change", () => {
      const isNew = pick.value === NEW;
      wrap.hidden = !isNew;
      field(name).value = isNew ? "" : pick.value;
      if (isNew) field(name).focus();
      field(name).dispatchEvent(new Event("input", { bubbles: true }));
      onChange?.();
    });
  }
  // a new brand's lines: the chooser is filled again; a line typed or chosen stays when the new brand has it too
  function refillLines() {
    const pick = field("family_pick");
    // a line chosen from the old brand's list and missing from the new one is dropped; a line typed as new stays
    if (pick.value !== NEW && !linesOf(field("brand").value).some((v) => nameKey(v) === nameKey(field("family").value))) field("family").value = "";
    const current = field("family").value;
    const lines = linesOf(field("brand").value);
    const hit = lines.find((v) => nameKey(v) === nameKey(current));
    pick.innerHTML = `<option value="">${escapeHtml(t("pa_no_line"))}</option>${lines.map((v) => `<option value="${escapeHtml(v)}"${v === hit ? " selected" : ""}>${escapeHtml(v)}</option>`).join("")}<option value="${NEW}"${current && !hit ? " selected" : ""}>${escapeHtml(t("pa_new_line"))}</option>`;
    overlay.querySelector('[data-new-for="family"]').hidden = !(current && !hit);
    if (hit) field("family").value = hit;
  }
  bindPicker("brand", refillLines);
  bindPicker("family");
  field("brand").addEventListener("change", refillLines);

  // the product line only means something for engine oil (Edge, Magnatec...); every other category is the family itself
  const categoryEl = field("category");
  // what the card opened with: an untouched category and line keep the product's own family, also one the choosers cannot show
  // ("Transmission oils", "ON" from the workbook; review 2026-12-11)
  const openedCategory = categoryEl.value;
  const openedLine = field("family").value;
  // Litres (owner, 2026-12-18: items without litres need no litres field): merch has none, so the field is not shown; grease (sold by
  // weight) and "Other" (filters, parts) may have none, so it is optional there; what is sold by the litre still needs its size.
  const sizeHidden = () => categoryEl.value === "Merch";
  const sizeOptional = () => NO_LITERS_CATEGORIES.has(categoryEl.value);
  // the litres typed; a merch product keeps the size it has (the field is not on screen, so it is no change)
  const sizeValue = () => (sizeHidden() ? (size ?? null) : decimal(field("size").value));
  const paintCategory = () => {
    overlay.querySelector("#pa-line-wrap").hidden = categoryEl.value !== "Engine oil";
    overlay.querySelector("#pa-size-wrap").hidden = sizeHidden();
    field("size").placeholder = sizeOptional() ? t("pa_optional") : "4";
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
  function paintNet() {
    if (!costs) return;
    landingEl.textContent = landing ? formatAmd(landing) : "—";
    const price = parseAmd(field("silver").value) ?? parseAmd(field("bronze").value);
    // without litres too (a filter, merch): the per-litre overhead items then add nothing, as on the server (discountPolicy.js costBasis)
    const net = landing && price > 0 ? netCost({ landing, price, liters: sizeValue() > 0 ? sizeValue() : 0 }, companyRates()).net : null;
    // no purchase price: the net cost is unknown ("—"); it is never typed by hand (plan step C5, owner 2026-12-21)
    netEl.textContent = net ? formatAmd(Math.round(net)) : "—";
  }
  function askPreview() {
    if (!costs) return;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const seq = ++previewSeq;
      const body = {
        brand: field("brand").value.trim(),
        name: field("name").value,
        family: categoryEl.value, // antifreeze: no excise
        size_l: sizeValue(),
        items_per_pack: decimal(field("items_per_pack").value),
        pack_netto_kg: decimal(field("pack_netto_kg").value),
        pack_cost_usd: decimal(field("pack_cost_usd").value),
        excel: Boolean(p.erp_product_id), // an Excel product gets no estimate (the server keeps the workbook's figure)
        has_workbook: Number(p.landing_workbook_amd) > 0, // ... and, without litres, keeps the workbook's landing cost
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
        // without litres there is no "0.9 kg a litre": the note says what the estimate leaves out instead
        noteEl.textContent = r.estimated ? t(body.size_l > 0 || body.pack_netto_kg > 0 ? "pa_landing_estimated" : "pa_landing_estimated_no_liters") : "";
        noteEl.hidden = !r.estimated;
      } catch {
        // offline or a slow answer: the figure is calculated again on save
      }
      paintNet();
    }, 300);
  }
  if (costs) {
    for (const name of ["brand", "name", "size", "items_per_pack", "pack_netto_kg", "pack_cost_usd"]) field(name).addEventListener("input", askPreview);
    for (const name of ["bronze", "silver"]) field(name).addEventListener("input", paintNet);
    categoryEl.addEventListener("change", askPreview); // merch has no litres field: the figures follow the category
    paintNet();
    if (p.pack_cost_usd) askPreview();
  }
  // a box weight that cannot be right is said while it is typed (one bottle's weight for a box of 12 halves the cost)
  const warnEl = form.querySelector("#pa-kg-warn");
  const paintWarn = () => (warnEl.innerHTML = weightWarningHtml({ size_l: sizeValue(), items_per_pack: decimal(field("items_per_pack").value), pack_netto_kg: decimal(field("pack_netto_kg").value) }, { locked: field("pack_netto_kg").disabled }));
  for (const name of ["size", "items_per_pack", "pack_netto_kg"]) field(name).addEventListener("input", paintWarn);
  warnEl.addEventListener("click", (e) => {
    const b = e.target.closest("[data-kg-suggest]");
    if (!b) return;
    field("pack_netto_kg").value = b.dataset.kgSuggest;
    field("pack_netto_kg").dispatchEvent(new Event("input", { bubbles: true }));
  });
  paintWarn();
  (base ? field("size") : editing || p.brand ? field("name") : field("brand_pick")).focus();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const sizeVal = sizeValue();
    const cat = categoryEl.value;
    const bronze = parseAmd(field("bronze").value);
    const items = decimal(field("items_per_pack").value);
    const kg = decimal(field("pack_netto_kg").value);
    const usdTyped = costs ? decimal(field("pack_cost_usd").value) : null;
    const usd = usdTyped === 0 ? null : usdTyped; // a purchase price of 0 clears it (as before plan step B4)
    errorEl.hidden = true;
    // the limits are checked only on what the person changed: an old or Excel-locked value outside them never blocks saving the rest
    const stored = (key) => (p[key] === null || p[key] === undefined || p[key] === "" ? null : Number(p[key]));
    const outOfLimits = (v, key) => v !== null && !(editing && v === stored(key)) && Boolean(checkNumberInput(v, INPUT_LIMITS[key]).error);
    const fail = (key) => {
      errorEl.textContent = t(key);
      errorEl.hidden = false;
    };
    // a size is needed for what is sold by the liter; merch (a stand, a cap), grease and "Other" (a filter) need none
    // (the limits are the server's too: costModel.js INPUT_LIMITS, plan step B4)
    if ((sizeVal === null && !sizeOptional()) || outOfLimits(sizeVal, "size_l")) return fail("pa_size_invalid");
    if (!(bronze > 0) && cat !== "Merch") return fail("pa_price_invalid");
    // a name typed as "+ New" that is already known (another case or spacing) is the known one
    const known = (list, v) => list.find((x) => nameKey(x) === nameKey(v)) ?? String(v).replace(/\s+/g, " ").trim();
    const brandVal = known(brands, field("brand").value);
    if (!brandVal) return fail("pa_brand_missing");
    const lineVal = field("family").value.trim() ? known(linesOf(brandVal), field("family").value) : "";
    if (outOfLimits(items, "items_per_pack") || outOfLimits(kg, "pack_netto_kg") || outOfLimits(usd, "pack_cost_usd")) return fail("pa_number_invalid");
    const payload = {
      brand: brandVal,
      name: field("name").value.replace(/\s+/g, " ").trim(),
      sku: field("sku").value.trim() || null,
      unit: sizeVal ? `${sizeVal}L` : null,
      size_l: sizeVal,
      family: (editing || base) && p.family && cat === openedCategory && field("family").value === openedLine ? p.family : cat === "Engine oil" ? lineVal || "Engine Oil" : cat,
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
      payload.supplier_id = field("supplier_id").value ? Number(field("supplier_id").value) : null;
    }
    saveBtn.disabled = true;
    try {
      let saved;
      if (editing) {
        // only what changed, so an untouched price is not written again (price history, the Excel lock)
        const before = {
          brand: p.brand ?? "", name: p.name ?? "", sku: p.sku ?? null, unit: p.unit ?? null, size_l: p.size_l != null ? Number(p.size_l) : null, family: p.family ?? null,
          unit_price_amd: Number(p.unit_price_amd), bronze_price_amd: p.bronze_price_amd != null ? Number(p.bronze_price_amd) : null,
          silver_price_amd: p.silver_price_amd != null ? Number(p.silver_price_amd) : null, retail_price_amd: p.retail_price_amd != null ? Number(p.retail_price_amd) : null,
          hc_code: p.hc_code ?? null, items_per_pack: p.items_per_pack != null ? Number(p.items_per_pack) : null, pack_netto_kg: p.pack_netto_kg != null ? Number(p.pack_netto_kg) : null,
          pack_cost_usd: p.pack_cost_usd != null ? Number(p.pack_cost_usd) : null, gold_price_amd: p.gold_price_amd != null ? Number(p.gold_price_amd) : null,
          supplier_id: p.supplier_id ?? null,
        };
        // brand, name and line: another case or spacing is not a change (it would lock the product against the Excel; review 2026-12-11)
        const sameName = (k, v) => ["brand", "name", "family"].includes(k) && nameKey(v) === nameKey(before[k]);
        const changes = withoutExcelLocked(p, Object.fromEntries(Object.entries(payload).filter(([k, v]) => (v ?? null) !== (before[k] ?? null) && !sameName(k, v))));
        // the unit follows the size; a product without a size keeps its own unit text
        if (changes.unit === null && before.unit && sizeVal === null) delete changes.unit;
        // Never a governed field derived from a locked one: the Bronze field is the base price too (locked for either, neither is
        // sent), an empty Silver means "as Bronze", and the unit text follows the size.
        if (field("bronze").disabled) {
          delete changes.unit_price_amd;
          delete changes.bronze_price_amd;
          if (parseAmd(field("silver").value) === null) delete changes.silver_price_amd;
        }
        // the prices: only what the person changed, against what the field SHOWED (a whole number; plan step B6 review). The Bronze field
        // is the base price too only while the two were the same (an approved price proposal can set them apart); an untouched Bronze
        // field never writes the base price.
        // The value each field would save (an empty Silver is "as Bronze") is compared, not the raw field. A product still following
        // Excel's prices keeps the old rule: the base price = the Bronze field.
        for (const f of ["bronze_price_amd", "silver_price_amd", "gold_price_amd", "retail_price_amd"]) {
          if (payload[f] !== undefined && samePriceShown(payload[f], p[f])) delete changes[f];
        }
        const bronzeTyped = !samePriceShown(bronze, p.bronze_price_amd);
        const baseFollows = p.prices_from_excel !== false || p.bronze_price_amd === null || p.bronze_price_amd === undefined || samePriceShown(Math.round(Number(p.bronze_price_amd)), p.unit_price_amd);
        if (!bronzeTyped || !baseFollows) delete changes.unit_price_amd;
        if (isExcelLocked(p, "size_l")) delete changes.unit;
        if (active !== (p.active !== false) && !isExcelLocked(p, "active")) changes.active = active;
        // with the prices this card was opened with: a price changed meanwhile refuses the save (409, reopen)
        saved = Object.keys(changes).length ? await api.updateProduct(p.id, withPricesSeen(p, changes)) : p;
      } else {
        saved = await api.createProduct({ ...payload, allow_duplicate: confirmDuplicate });
        // the photo goes up right after the product exists (the server keeps it as the main photo)
        const photo = field("photo")?.files[0];
        if (photo) {
          const body = new FormData();
          body.append("kind", "front");
          body.append("image", await compressImage(photo, { maxDimension: 1600, quality: 0.82 }).catch(() => photo), "photo.jpg");
          await api.uploadProductPhoto(saved.id, body).catch(() => showToast(t("pa_photo_failed")));
        }
      }
      close();
      onSaved?.(saved);
    } catch (err) {
      saveBtn.disabled = false;
      if (err.body?.code === "duplicate") {
        // same brand + name + size already there: say which (its size, code, and that it is switched off -- owner 2026-12-11: the warning
        // named a product nobody could see), with a link to it, and let a second tap save it anyway
        confirmDuplicate = true;
        saveBtn.textContent = t("pa_save_anyway");
        errorEl.innerHTML = `${escapeHtml(t("pa_duplicate").replace("{name}", productLabel(err.body.existing)))} <a href="#/product/${Number(err.body.existing?.id)}" class="pa-open-existing">${escapeHtml(t("pa_open_existing"))}</a>`;
        errorEl.querySelector(".pa-open-existing").addEventListener("click", close);
      } else if (err.body?.code === "sku_taken") {
        errorEl.innerHTML = `${escapeHtml(t("pa_sku_taken").replace("{name}", productLabel(err.body.existing)))} <a href="#/product/${Number(err.body.existing?.id)}" class="pa-open-existing">${escapeHtml(t("pa_open_existing"))}</a>`;
        errorEl.querySelector(".pa-open-existing").addEventListener("click", close);
      } else errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });
}

/** "Castrol Edge 0W-30 · 4L · SKU 15665F · switched off": enough to recognise a product the warning names */
function productLabel(x) {
  if (!x) return "";
  return [[x.brand, x.name].filter(Boolean).join(" "), x.unit, x.sku ? `SKU ${x.sku}` : "", x.active === false ? t("pa_switched_off") : ""].filter(Boolean).join(" · ");
}

/** "12 pcs · 48 L a month" (the Excel's sales of the last 90 days / 3) */
export function volumeText(p) {
  const qty = Number(p.monthly_qty) || 0;
  const liters = p.monthly_liters != null ? Number(p.monthly_liters) : null;
  return `${groupDigits(Math.round(qty))} ${t("warehouse_pcs_suffix")}${liters != null ? ` · ${groupDigits(Math.round(liters))} L` : ""}`;
}
