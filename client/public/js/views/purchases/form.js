// Purchases > the new / edit invoice form (owner, 2026-11-07: "the module needs huge improvements. make it ultra best").
// One page of work for the person typing a supplier invoice from paper:
//   supplier (chips, its last rate and the next invoice number offered) -> number, date, USD rate -> products (type, Enter adds, Enter
//   moves on) -> each line shows what was bought BEFORE (last price and date, price change, stock, 12 months) -> totals always in view.
// The bar with the totals and Save never leaves the screen; an unsaved new invoice survives a closed sheet (draft); the same supplier's same
// number and day is flagged before and after Save. The server (products/purchases.js) refuses what the screen allows through.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, groupDigits } from "../../util.js";
import { pickDate } from "../../activityDatePicker.js";
import { getProductCatalog } from "../../productCatalog.js";
import { searchProducts } from "../../productSearch.js";
import { compareProducts, sortedBrands } from "../../productSort.js";
import { nextInvoiceNo, parseAmount, priceChangePct } from "../../purchaseNumbers.js";
import { orderStep } from "../../shared/purchaseSuggestion.js";
import { productLiters } from "../../costModel.js";
import { state } from "../../state.js";
import { addsProductsInPurchases, canEditPurchaseCosts } from "../../shared/roles.js";
import { lineWeight, parseCount } from "../../shared/purchaseCostAllocation.js";
import { groupByName } from "../../shared/nameKey.js";

const DRAFT_KEY = "fv_pu_draft";
const DRAFT_MAX_AGE_MS = 7 * 86400000;
const pad = (n) => String(n).padStart(2, "0");
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const usd = (n) => `$${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// a typed amount for sums: empty and text count as 0 here; the save step checks the raw boxes first (parseAmount: null empty, NaN text)
const num = (v) => {
  const n = parseAmount(v);
  return Number.isFinite(n) ? n : 0;
};
// litres in one piece of a product: the one rule (costModel.js productLiters; "12 pcs" is not 12 L)
const sizeOf = (p) => (p ? productLiters(p) : 0);
const productLabel = (p) => `${p.brand ? `${p.brand} ` : ""}${p.name}${p.unit ? ` · ${p.unit}` : ""}`;
const keyOfNo = (no) => String(no ?? "").trim().toLowerCase().replace(/\s+/g, " ");
// a weight in the field: plain digits (no grouping, so it reads back the same), at most 3 decimals as the column keeps
const kgValue = (kg) => String(Math.round(kg * 1000) / 1000);
const kgText = (kg) => (Math.round(kg * 10) / 10).toLocaleString("en-US", { maximumFractionDigits: 1 });

// Every form keeps its own draft (owner plan P2, 2026-11-20: Edit, Repeat and "Enter in app" lost the typing when the app closed): a new
// invoice under the old key, an edited one by its id, a prefilled one by its supplier, number and date.
function draftKeyOf(invoice) {
  if (!invoice) return DRAFT_KEY;
  if (invoice.id) return `${DRAFT_KEY}:edit:${invoice.id}`;
  if (invoice.draft_tag) return `${DRAFT_KEY}:${invoice.draft_tag}`; // e.g. a purchase started from Warehouse > To order
  return `${DRAFT_KEY}:pre:${String(invoice.supplier ?? "").toLowerCase()}|${String(invoice.invoice_no ?? "")}|${String(invoice.invoice_date ?? "")}`;
}
function readDraft(key) {
  try {
    const d = JSON.parse(localStorage.getItem(key) || "null");
    return d && Date.now() - d.at < DRAFT_MAX_AGE_MS ? d : null;
  } catch {
    return null;
  }
}
const writeDraft = (key, d) => {
  try {
    localStorage.setItem(key, JSON.stringify({ ...d, at: Date.now() }));
  } catch {
    // storage unavailable: the form still works, only the draft is not kept
  }
};
const clearDraft = (key) => {
  try {
    localStorage.removeItem(key);
  } catch {
    // nothing to clear
  }
};

/**
 * `invoice`: null (new), an app invoice (edit: has id), or a prefilled one (an Excel invoice to copy in, or a repeat: no id).
 * `rows`: the invoices the list holds (the duplicate warning is shown at once from them). `openInvoice(id)`: shows the existing invoice.
 * `focusWeight`: the invoice sheet's "Type their weight" (1.682.0): the form opens at the first line with no weight.
 */
export async function openPurchaseForm(invoice, { onSaved, rows = [], openInvoice, focusWeight = false } = {}) {
  const editing = Boolean(invoice?.id);
  const draftKey = draftKeyOf(invoice);
  const draft = readDraft(draftKey);
  const source = draft ?? invoice ?? {};
  let supplierName = source.supplier ?? source.supplierName ?? "";
  let date = source.invoice_date ?? source.date ?? isoDay(new Date());
  // Ordered -> On the way -> Arrived (P5, owner 2026-11-20): a purchase started from "To order" is Ordered; a typed invoice has arrived
  let status = source.status ?? (invoice?.draft_tag?.startsWith("reorder") ? "ordered" : "arrived");
  let expected = source.expected_date ?? null;
  // The line weight (plan step C1 follow-up, 1.682.0), typed by those who type the purchase costs. An edited invoice's line keeps its id
  // (the server keeps its count on arrival and its weight with it) and shows its stored weight; a repeat or a copy is a new invoice and
  // starts without them. kg_touched: typed here, so sent; an untouched field sends nothing and the server keeps (and scales) what it has.
  const canKg = canEditPurchaseCosts(state.user?.role);
  const lines = (source.lines ?? []).map((l) => {
    const line = { product_id: l.product_id || null, product_name: l.product_name, brand: l.brand ?? null, size_l: Number(l.size_l) || null, qty: Number(l.qty) || null, cost_usd: l.cost_usd === null || l.cost_usd === undefined || l.cost_usd === "" ? null : Number(l.cost_usd) };
    if (editing && Number(l.id) > 0) line.id = Number(l.id);
    if (draft) {
      // the form's own snapshot: what was typed comes back as it was
      for (const k of ["kg_text", "kg_touched", "kg_stored", "kg_qty"]) if (l[k] !== undefined) line[k] = l[k];
      // read again from the text (a typo is NaN, which a saved draft cannot hold: it would come back as null = "clear the weight")
      if (line.kg_touched) line.kg = parseCount(line.kg_text);
    } else if (editing && Number(l.weight_kg) > 0) {
      line.kg_stored = Number(l.weight_kg);
      line.kg_qty = Number(l.qty) || null;
    }
    return line;
  });
  // An edit draft written before someone else saved the purchase names lines that are gone (a save writes the lines again): its ids
  // are dropped, the server then matches the lines by product, quantity and price, and the banner asks to check them (the server
  // refuses stale ids with "changed meanwhile"; review of 1.682.0).
  const freshIds = new Set((invoice?.lines ?? []).map((l) => Number(l.id)));
  const draftStale = Boolean(draft && editing && lines.some((l) => l.id && !freshIds.has(l.id)));
  if (draftStale) for (const l of lines) delete l.id;
  const clientRef = `pu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const history = new Map(); // product_id -> GET /purchases/product-history entry
  let allowDuplicate = false;
  let duplicateId = null;

  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet pu-form-sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  document.body.appendChild(overlay);
  // Escape closes like Cancel (the pending draft is written first; review 2026-11-27)
  activateDialog(overlay, { onEscape: () => close() });
  // closing writes a pending draft at once (the typing is kept, as before) instead of 400 ms later, when the screen may already have moved
  // on -- a draft written after the sheet was gone came back in the next empty form (2026-11-27)
  let flushDraft = () => {};
  const close = () => {
    flushDraft();
    overlay.remove();
  };
  overlay.addEventListener("click", (e) => e.target === overlay && close());

  const [suppliersData, catalog] = await Promise.all([
    api.listSuppliers().catch(() => ({ suppliers: [], excel_names: [], excel_suppliers: [], default_usd_rate: null })),
    getProductCatalog().catch(() => []),
  ]);
  const products = (catalog ?? []).slice().sort(compareProducts);
  const byId = new Map(products.map((p) => [p.id, p]));
  // everyone who can be picked: the app's suppliers, then the ones only the Excel knows; the invoice's own supplier is always there
  const known = [...suppliersData.suppliers.filter((s) => s.active !== false), ...(suppliersData.excel_suppliers ?? [])];
  if (supplierName && supplierName !== "__new" && !known.some((s) => s.name.toLowerCase() === supplierName.toLowerCase())) known.push({ name: supplierName });
  const supplierOf = (name) => known.find((s) => s.name.toLowerCase() === String(name).toLowerCase());
  const defaultRate = suppliersData.default_usd_rate;

  const sheet = overlay.querySelector(".sheet");
  sheet.innerHTML = `
    <div class="pu-form-head">
      <h2>${t(editing ? "pu_edit" : "pu_new")}</h2>
      <button type="button" class="icon-btn" data-close aria-label="${t("close")}">${icons.close}</button>
    </div>
    <form id="pu-form" class="pu-form" autocomplete="off" novalidate>
      <div class="pu-form-body">
        <p class="pu-draft" id="pu-draft" hidden><span>${t("pu_draft_restored")}${draftStale ? ` ${t("pu_draft_stale")}` : ""}</span><button type="button" class="pu-link-btn" id="pu-draft-discard">${t("pu_draft_discard")}</button></p>
        <fieldset class="pu-block">
          <legend>${t("pu_supplier")}</legend>
          <input type="search" id="pu-supplier-find" class="pu-supplier-find" placeholder="${t("pu_supplier_find")}" aria-label="${t("pu_supplier_find")}" autocomplete="off" hidden />
          <div class="pu-supplier-pick" id="pu-supplier-chips" role="radiogroup" aria-label="${t("pu_supplier")}"></div>
          <div id="pu-new-supplier" hidden><input name="supplier_new" maxlength="120" value="${escapeHtml(source.supplier_new ?? "")}" placeholder="${t("pu_supplier_new")}" aria-label="${t("pu_supplier_new")}" /></div>
          <p class="pu-field-err" id="err-supplier" role="alert" hidden></p>
        </fieldset>
        <fieldset class="pu-block">
          <legend>${t("pu_status")}</legend>
          <div class="pu-supplier-pick pu-status-pick" id="pu-status" role="radiogroup" aria-label="${t("pu_status")}">${["ordered", "in_transit", "arrived"]
            .map((s) => `<button type="button" class="pu-chip ${s === status ? "pu-chip-on" : ""}" role="radio" aria-checked="${s === status}" data-status="${s}"><strong>${t(`pu_flow_${s}`)}</strong></button>`)
            .join("")}</div>
          <div class="pu-field pu-expected" id="pu-expected-wrap" ${status === "arrived" ? "hidden" : ""}>
            <label for="pu-expected">${t("pu_expected")}</label>
            <button type="button" class="btn pu-date-btn" id="pu-expected">${expected ? escapeHtml(formatDateDMY(expected)) : t("pu_expected_none")}</button>
            <p class="muted pu-expected-hint" id="pu-expected-hint" hidden></p>
          </div>
          <p class="muted pu-status-hint" id="pu-status-hint" ${status === "ordered" ? "" : "hidden"}>${t("pu_ordered_hint")}</p>
        </fieldset>
        <details class="pu-invoice" id="pu-invoice" ${status !== "ordered" || source.invoice_no || source.usd_rate || source.rate ? "open" : ""}>
        <summary>${t("pu_invoice_section")}</summary>
        <div class="pu-grid3">
          <div class="pu-field">
            <label for="pu-no">${t("pu_invoice_no")}</label>
            <input id="pu-no" name="invoice_no" maxlength="80" value="${escapeHtml(source.invoice_no ?? "")}" />
            <div class="pu-hints" id="pu-no-hints"></div>
            <p class="pu-field-err" id="err-no" role="alert" hidden></p>
          </div>
          <div class="pu-field">
            <label for="pu-date">${t("pu_date")}</label>
            <button type="button" class="btn pu-date-btn" id="pu-date">${escapeHtml(formatDateDMY(date))}</button>
          </div>
          <div class="pu-field">
            <label for="pu-rate">${t("pu_rate")}</label>
            <input id="pu-rate" name="usd_rate" inputmode="decimal" value="${escapeHtml(String(source.usd_rate ?? source.rate ?? ""))}" />
            <div class="pu-hints" id="pu-rate-hints"></div>
            <p class="pu-field-err" id="err-rate" role="alert" hidden></p>
          </div>
        </div>
        </details>
        <div class="pu-dup" id="pu-dup" role="alert" hidden>
          <span id="pu-dup-text"></span>
          <span class="pu-dup-actions"><button type="button" class="btn" id="pu-dup-open">${t("pu_dup_open")}</button><button type="button" class="btn" id="pu-dup-anyway">${t("pu_dup_anyway")}</button></span>
        </div>
        <div class="pu-lines-head"><h3 class="section-title section-title-tight">${t("pu_lines")} <span class="muted" id="pu-lines-n"></span></h3>
          ${canKg ? `<button type="button" class="pu-link-btn" id="pu-kg-toggle" aria-expanded="false"></button>` : ""}</div>
        <div class="pu-add">
          <input type="search" id="pu-search" placeholder="${t("pu_search_hint")}" aria-label="${t("pu_search_product")}" autocomplete="off" />
          <div id="pu-results" class="pu-results" role="group" aria-label="${t("pu_search_product")}"></div>
        </div>
        <button type="button" class="btn btn-block pu-from-suggest" id="pu-from-suggest" hidden>${icons.cart}<span>${t("pu_from_suggestions")}</span></button>
        <p class="muted pu-from-suggest-msg" id="pu-from-suggest-msg" role="status" hidden></p>
        <div id="pu-lines" class="pu-flines"></div>
        <p class="pu-field-err" id="err-lines" role="alert" hidden></p>
        <div class="pu-field">
          <label for="pu-note">${t("pu_note")}</label>
          <input id="pu-note" name="note" maxlength="1000" value="${escapeHtml(source.note ?? "")}" />
        </div>
        <p class="form-error" id="pu-error" role="alert" hidden></p>
      </div>
      <div class="pu-bar">
        <div class="pu-bar-totals" id="pu-total"></div>
        <p class="muted pu-save-why" id="pu-save-why" role="status" hidden></p>
        <div class="pu-bar-btns">
          <button type="button" class="btn" id="pu-cancel">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary" id="pu-save">${t("pu_save")}</button>
        </div>
      </div>
    </form>`;
  const $ = (sel) => sheet.querySelector(sel);
  const form = $("#pu-form");
  const noInput = $("#pu-no");
  const rateInput = $("#pu-rate");
  const searchEl = $("#pu-search");
  const resultsEl = $("#pu-results");
  const linesEl = $("#pu-lines");
  sheet.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
  $("#pu-cancel").addEventListener("click", close);

  // ---- helpers: errors ---------------------------------------------------------------------------------------------------------------
  const fieldErr = (id, text) => {
    const el = $(`#err-${id}`);
    el.textContent = text || "";
    el.hidden = !text;
  };
  const flag = (input, bad) => input?.setAttribute("aria-invalid", bad ? "true" : "false");

  // ---- draft -------------------------------------------------------------------------------------------------------------------------
  let saveTimer = null;
  const snapshot = () => ({ supplier: supplierName, supplier_new: $("#pu-new-supplier input").value, invoice_no: noInput.value, invoice_date: date, usd_rate: rateInput.value, note: $("#pu-note").value, status, expected_date: expected, lines: lines.map((l) => ({ ...l })) });
  const touched = () => Boolean(supplierName || noInput.value.trim() || lines.length || $("#pu-note").value.trim());
  function scheduleDraft() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (touched()) writeDraft(draftKey, snapshot());
      else clearDraft(draftKey);
    }, 400);
  }
  flushDraft = () => {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    if (touched()) writeDraft(draftKey, snapshot());
    else clearDraft(draftKey);
  };
  if (draft) $("#pu-draft").hidden = false;
  $("#pu-draft-discard").addEventListener("click", () => {
    // a pending write must not bring the discarded draft back when the sheet closes (review 2026-11-27)
    clearTimeout(saveTimer);
    saveTimer = null;
    clearDraft(draftKey);
    close();
    openPurchaseForm(invoice ?? null, { onSaved, rows, openInvoice, focusWeight });
  });

  // ---- supplier chips, number and rate hints -------------------------------------------------------------------------------------------
  const findEl = $("#pu-supplier-find");
  findEl.hidden = known.length <= 6; // a long list gets a search box (the chosen supplier always stays in view)
  findEl.addEventListener("input", () => paintSupplier());
  // Enter in the search never saves the form (review 2026-11-26): it picks the supplier when exactly one matches
  findEl.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const shown = [...$("#pu-supplier-chips").querySelectorAll("[data-supplier]")].filter((b) => b.dataset.supplier !== "__new");
    if (shown.length === 1) shown[0].click();
  });
  // the line under a supplier chip: a transporter's real supplier, else its brands -- never the chip's own name again ("Castrol / Castrol";
  // owner 2026-11-27, Purchases plan C)
  const chipNote = (s) => {
    const note = String(s.goods_from || s.brands || "").trim();
    return note && note.toLowerCase() !== String(s.name).trim().toLowerCase() ? note : "";
  };
  function paintSupplier() {
    const q = findEl.value.trim().toLowerCase();
    const chips = known.filter((s) => !q || s.name.toLowerCase().includes(q) || s.name.toLowerCase() === supplierName.toLowerCase()).map((s) => {
      const on = s.name.toLowerCase() === supplierName.toLowerCase();
      return `<button type="button" class="pu-chip ${on ? "pu-chip-on" : ""}" role="radio" aria-checked="${on}" data-supplier="${escapeHtml(s.name)}"><strong>${escapeHtml(s.name)}</strong>${chipNote(s) ? `<span class="muted">${escapeHtml(chipNote(s))}</span>` : ""}</button>`;
    });
    chips.push(`<button type="button" class="pu-chip pu-chip-add ${supplierName === "__new" ? "pu-chip-on" : ""}" role="radio" aria-checked="${supplierName === "__new"}" data-supplier="__new"><strong>${t("pu_supplier_add")}</strong></button>`);
    $("#pu-supplier-chips").innerHTML = chips.join("");
    $("#pu-new-supplier").hidden = supplierName !== "__new";
    paintSaveState();
    paintFromSuggest();
    $("#pu-supplier-chips").querySelectorAll("[data-supplier]").forEach((b) =>
      b.addEventListener("click", () => {
        supplierName = b.dataset.supplier;
        fieldErr("supplier", "");
        paintSupplier();
        refreshHints(); // the lines name the last supplier only when it is another one
        offerRate();
        offerNumber();
        checkDuplicate();
        scheduleDraft();
        $("#pu-from-suggest-msg").hidden = true;
        if (supplierName === "__new") $("#pu-new-supplier input").focus();
        else if (!noInput.value && $("#pu-invoice").open) noInput.focus();
      })
    );
  }
  function offerNumber() {
    const s = supplierOf(supplierName);
    const last = s?.last_invoice_no;
    const next = nextInvoiceNo(last);
    $("#pu-no-hints").innerHTML = last
      ? `${next ? `<button type="button" class="pu-hint-chip" id="pu-next">${escapeHtml(t("pu_next_no").replace("{no}", next))}</button>` : ""}<span class="muted">${escapeHtml(t("pu_last_no").replace("{no}", last))}${s.last_invoice_date ? ` · ${escapeHtml(formatDateDMY(s.last_invoice_date))}` : ""}</span>`
      : "";
    $("#pu-next")?.addEventListener("click", () => {
      noInput.value = next;
      fieldErr("no", "");
      flag(noInput, false);
      checkDuplicate();
      scheduleDraft();
    });
  }
  function offerRate() {
    const s = supplierOf(supplierName);
    const last = s?.last_usd_rate ?? defaultRate;
    if (last && !rateInput.value) {
      rateInput.value = String(last);
      paintTotal();
    }
    $("#pu-rate-hints").innerHTML = last ? `<span class="muted">${escapeHtml(t("pu_rate_last").replace("{rate}", groupDigits(last)))}</span>` : "";
  }
  $("#pu-new-supplier input").addEventListener("input", () => {
    scheduleDraft();
    paintSaveState();
  });

  // ---- Save state: dimmed until a supplier and a product are there, the reason shown beside it ---------------------------------------
  function paintSaveState() {
    const name = supplierName === "__new" ? String($("#pu-new-supplier input")?.value || "").trim() : supplierName;
    const why = !name ? t("pu_save_need_supplier") : !lines.length ? t("pu_save_need_lines") : "";
    const saveBtn = $("#pu-save");
    if (!saveBtn) return;
    // dimmed, not disabled: a tap still shows what is missing next to each field (the form's own rule, purchases.spec "an empty form says")
    saveBtn.classList.toggle("pu-save-pending", Boolean(why));
    if (why) saveBtn.setAttribute("aria-describedby", "pu-save-why");
    else saveBtn.removeAttribute("aria-describedby");
    $("#pu-save-why").textContent = why;
    $("#pu-save-why").hidden = !why;
  }

  // ---- the supplier's smart suggestions (Purchases > Smart suggestions) into this purchase ----------------------------------------------
  function paintFromSuggest() {
    const btn = $("#pu-from-suggest");
    if (!btn) return;
    btn.hidden = !(supplierName && supplierName !== "__new" && status !== "arrived");
  }
  $("#pu-from-suggest").addEventListener("click", async () => {
    const btn = $("#pu-from-suggest");
    const msg = $("#pu-from-suggest-msg");
    btn.disabled = true;
    try {
      const data = await api.getPurchaseSuggestions();
      const key = (n) => String(n ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      // the transporter picked (Sole Trans): its goods are under the real supplier's card (Castrol), "via" the transporter
      const own = data.suppliers.find((g) => key(g.supplier) === key(supplierName));
      const viaGroup = own ? null : data.suppliers.find((g) => (g.via ?? []).some((v) => key(v) === key(supplierName)));
      const have = new Set(lines.map((l) => l.product_id));
      // via the transporter: only the products that came through it, not the real supplier's own (review 2026-11-26)
      const offered = own ? own.lines : (viaGroup?.lines ?? []).filter((l) => key(l.via) === key(supplierName));
      const fresh = offered.filter((l) => l.order > 0 && !have.has(l.product_id));
      for (const l of fresh) lines.push({ product_id: l.product_id, product_name: l.name, brand: l.brand ?? null, size_l: l.liters_per_piece ?? null, qty: l.order, cost_usd: l.cost_usd });
      if (fresh.length) {
        fieldErr("lines", "");
        paintLines();
        scheduleDraft();
        loadHistory(fresh.map((l) => l.product_id));
      }
      msg.textContent = fresh.length ? t("pu_suggest_added").replace("{n}", fresh.length) : t("pu_suggest_none");
      msg.hidden = false;
    } catch (err) {
      msg.textContent = err.message;
      msg.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  // ---- the expected date: today + the lead time (Settings) when nothing is set yet -----------------------------------------------
  let leadDays = null;
  const plusDays = (day, n) => {
    const d = new Date(`${day}T00:00:00`);
    d.setDate(d.getDate() + n);
    return isoDay(d);
  };
  function defaultExpected() {
    if (editing || expected || status === "arrived" || !leadDays) return; // an edited invoice keeps what it has
    expected = plusDays(isoDay(new Date()), leadDays);
    $("#pu-expected").textContent = formatDateDMY(expected);
    $("#pu-expected-hint").textContent = t("pu_expected_default").replace("{n}", leadDays);
    $("#pu-expected-hint").hidden = false;
  }
  api
    .getSettings()
    .then((s) => {
      leadDays = Number(s?.demand_lead_time_days) || null;
      defaultExpected();
    })
    .catch(() => {});

  // ---- duplicate ---------------------------------------------------------------------------------------------------------------------
  function showDuplicate(id) {
    duplicateId = id;
    $("#pu-dup-text").textContent = t("pu_dup_warning").replace("{no}", noInput.value.trim());
    $("#pu-dup").hidden = false;
    $("#pu-dup-open").hidden = !(id && openInvoice);
    $("#pu-dup-anyway").hidden = false;
  }
  function checkDuplicate() {
    allowDuplicate = false;
    duplicateId = null;
    $("#pu-dup").hidden = true;
    const name = supplierName === "__new" ? "" : supplierName;
    const no = keyOfNo(noInput.value);
    if (!name || !no) return;
    const same = rows.find((r) => r.id && r.invoice_date === date && keyOfNo(r.invoice_no) === no && String(r.supplier ?? "").toLowerCase() === name.toLowerCase() && r.id !== invoice?.id);
    if (same) showDuplicate(same.id);
  }
  $("#pu-dup-open").addEventListener("click", () => {
    if (!duplicateId || !openInvoice) return;
    close();
    openInvoice(duplicateId);
  });
  $("#pu-dup-anyway").addEventListener("click", () => {
    allowDuplicate = true;
    $("#pu-dup").hidden = true;
  });
  noInput.addEventListener("input", () => {
    fieldErr("no", "");
    flag(noInput, false);
    checkDuplicate();
    scheduleDraft();
  });
  rateInput.addEventListener("input", () => {
    fieldErr("rate", "");
    flag(rateInput, false);
    paintTotal();
    scheduleDraft();
  });
  $("#pu-note").addEventListener("input", scheduleDraft);
  // the status: Ordered needs no number or rate yet; Ordered / On the way have an expected date
  $("#pu-status").querySelectorAll("[data-status]").forEach((b) =>
    b.addEventListener("click", () => {
      status = b.dataset.status;
      $("#pu-status").querySelectorAll("[data-status]").forEach((x) => {
        x.classList.toggle("pu-chip-on", x === b);
        x.setAttribute("aria-checked", String(x === b));
      });
      $("#pu-expected-wrap").hidden = status === "arrived";
      $("#pu-status-hint").hidden = status !== "ordered";
      if (status !== "ordered") $("#pu-invoice").open = true; // on the way / arrived: the invoice is there to type
      else if (!noInput.value.trim()) $("#pu-invoice").open = false; // Ordered with no invoice yet: out of the way until it comes
      defaultExpected();
      paintFromSuggest();
      paintLines(); // the order-step hints are shown only while Ordered
      if (status === "ordered") {
        fieldErr("no", "");
        fieldErr("rate", "");
      }
      scheduleDraft();
    })
  );
  $("#pu-expected").addEventListener("click", async () => {
    const button = $("#pu-expected");
    const picked = await pickDate({ value: expected ?? date, title: t("pu_expected") });
    if (picked) {
      expected = picked;
      button.textContent = formatDateDMY(expected);
      $("#pu-expected-hint").hidden = true;
      scheduleDraft();
    }
  });
  $("#pu-date").addEventListener("click", async () => {
    const button = $("#pu-date"); // not e.currentTarget: it is null once the click has been dispatched and the picker answers
    const picked = await pickDate({ value: date, title: t("pu_date") });
    if (picked) {
      date = picked;
      button.textContent = formatDateDMY(date);
      checkDuplicate();
      scheduleDraft();
    }
  });

  // ---- history of the products on the invoice ------------------------------------------------------------------------------------------
  async function loadHistory(ids) {
    const need = [...new Set(ids.filter((id) => id && !history.has(id)))];
    if (!need.length) return;
    try {
      const got = await api.getPurchaseHistory(need, { no: invoice?.invoice_no, date: invoice?.invoice_date });
      for (const id of need) history.set(id, got[id] ?? { last: null });
      refreshHints(); // in place: a redraw would take the focus from the field being typed in
    } catch {
      // the hints are an extra: the form works without them
    }
  }
  function histText(h) {
    if (!h) return "";
    if (!h.last) return `<span class="muted">${t("pu_hist_none")}</span>`;
    const bits = [t("pu_hist_last").replace("{usd}", usd(h.last.cost_usd)).replace("{date}", formatDateDMY(h.last.day)).replace("{supplier}", escapeHtml(h.last.supplier || "—"))];
    // the same supplier as this purchase's is not repeated on every line
    if (h.last.supplier && h.last.supplier.toLowerCase() === supplierName.toLowerCase()) bits[0] = bits[0].replace(` · ${escapeHtml(h.last.supplier)}`, "");
    if (h.stock_qty != null) bits.push(t("pu_hist_stock").replace("{n}", groupDigits(h.stock_qty)));
    if (h.packs_12m > 0) bits.push(t("pu_hist_12m").replace("{n}", groupDigits(h.packs_12m)));
    return `<span class="muted">${bits.join(" · ")}</span>`;
  }

  // ---- totals ------------------------------------------------------------------------------------------------------------------------
  function paintTotal() {
    const rate = num(rateInput.value);
    const packs = lines.reduce((a, l) => a + (Number(l.qty) || 0), 0);
    const litersOf = (l) => sizeOf(byId.get(l.product_id)) || Number(l.size_l) || 0;
    const liters = lines.reduce((a, l) => a + (Number(l.qty) || 0) * litersOf(l), 0);
    const sum = lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.cost_usd) || 0), 0);
    // per litre: only the lines that have litres (a stand, a filter adds dollars but no oil; owner, 2026-11-20)
    const liquid = lines.reduce((a, l) => a + (litersOf(l) > 0 ? (Number(l.qty) || 0) * (Number(l.cost_usd) || 0) : 0), 0);
    $("#pu-total").innerHTML = `
      <span class="pu-bar-main"><strong>${usd(sum)}</strong>${rate > 0 ? `<span class="muted">${formatAmd(Math.round(sum * rate))}</span>` : ""}</span>
      <span class="pu-bar-sub muted">${groupDigits(packs)} ${t("pu_total_packs").toLowerCase()} · ${groupDigits(Math.round(liters))} L${liters > 0 && liquid > 0 ? ` · ${usd(liquid / liters)}/L` : ""}</span>`;
  }

  // ---- lines -------------------------------------------------------------------------------------------------------------------------
  // the change chip beside a price: kept in step with the typed price without redrawing the inputs (the focus stays where it is)
  function updateDelta(row, i) {
    const h = history.get(lines[i].product_id);
    const change = h?.last ? priceChangePct(h.last.cost_usd, lines[i].cost_usd) : null;
    let chip = row.querySelector(".pu-delta");
    if (change === null || change === 0) {
      chip?.remove();
      return;
    }
    if (!chip) {
      chip = document.createElement("em");
      row.querySelector('[data-f="cost_usd"]').closest("label").appendChild(chip);
    }
    chip.className = `pu-delta ${change > 0 ? "pu-delta-up" : "pu-delta-down"}`;
    chip.textContent = `${change > 0 ? "+" : ""}${change}%`;
  }
  function refreshHints() {
    linesEl.querySelectorAll("[data-i]").forEach((row) => {
      const i = Number(row.dataset.i);
      const h = history.get(lines[i].product_id);
      row.querySelector(".pu-fl-hist").innerHTML = h ? histText(h) : "";
      updateDelta(row, i);
    });
  }
  // Lines are shown by brand in the price-list order, each brand's products in the catalogue order, with the brand's packs, litres and
  // dollars beside its name (owner plan P2, 2026-11-20). `lines` keeps the typing order; only the view is sorted.
  const asProduct = (l) => byId.get(l.product_id) ?? { name: l.product_name || "", brand: l.brand || "", unit: l.size_l ? `${l.size_l}L` : "" };
  const brandOf = (l) => byId.get(l.product_id)?.brand || l.brand || "—";
  const litersOfLine = (l) => sizeOf(byId.get(l.product_id)) || Number(l.size_l) || 0;
  let viewOrder = [];
  function brandGroups() {
    // "Castrol" and "CASTROL" are one brand group (owner, 2026-12-11)
    const byBrand = groupByName(lines.map((_, i) => i), (i) => brandOf(lines[i]), "—");
    const known = sortedBrands([...byBrand.keys()].filter((b) => b !== "—").map((brand) => ({ brand })));
    const order = byBrand.has("—") ? [...known, "—"] : known;
    return order.map((brand) => ({ brand, idx: byBrand.get(brand).sort((a, b) => compareProducts(asProduct(lines[a]), asProduct(lines[b])) || a - b) }));
  }
  const brandFacts = (idx) => {
    const packs = idx.reduce((a, i) => a + (Number(lines[i].qty) || 0), 0);
    const l = idx.reduce((a, i) => a + (Number(lines[i].qty) || 0) * litersOfLine(lines[i]), 0);
    const sum = idx.reduce((a, i) => a + (Number(lines[i].qty) || 0) * (Number(lines[i].cost_usd) || 0), 0);
    return `${groupDigits(packs)} ${t("pu_total_packs").toLowerCase()}${l > 0 ? ` · ${groupDigits(Math.round(l))} L` : ""} · ${usd(sum)}`;
  };
  function paintBrandFacts() {
    for (const g of brandGroups()) {
      const el = linesEl.querySelector(`[data-brand-facts="${CSS.escape(g.brand)}"]`);
      if (el) el.textContent = brandFacts(g.idx);
    }
  }
  // While a purchase is Ordered, each line says the supplier's order step (owner, 2026-11-25: bottles 5 boxes, 20 L 5 pieces, above 20 L
  // by 1) and offers to round a quantity that is not a whole step. Not forced: an invoice typed from paper says what really came.
  function stepHtml(l) {
    const p = byId.get(l.product_id);
    if (status !== "ordered" || !p) return "";
    const step = orderStep(p);
    if (step.stepPieces <= 1) return "";
    const what = step.kind === "pack" && step.packSize > 1 ? `${step.stepPieces / step.packSize} ${t("ps_boxes")} = ${step.stepPieces}` : String(step.stepPieces);
    const qty = Number(l.qty) || 0;
    const up = qty > 0 && qty % step.stepPieces ? Math.ceil(qty / step.stepPieces) * step.stepPieces : null;
    return `<span class="${up ? "pu-step-off" : "muted"}">${escapeHtml(t("pu_step_hint").replace("{step}", what))}</span>${up ? ` <button type="button" class="pu-hint-chip" data-round="${up}">${escapeHtml(t("pu_step_round").replace("{n}", up))}</button>` : ""}`;
  }
  // The weight a line will have: typed; else the stored one (scaled to a changed quantity, as the server does); else the product card's or
  // the litres estimate, only shown grey as a placeholder (it is not sent).
  function kgState(l) {
    // typed: the value as read is echoed beside it ("1,250" = 1,250 kg; meant 1.25? type "1.25"), nothing for a typo (Save names it)
    if (l.kg_touched && String(l.kg_text ?? "").trim() !== "") return { value: l.kg_text, tag: Number.isFinite(l.kg) ? "echo" : "", echo: l.kg };
    if (!l.kg_touched && l.kg_stored > 0) {
      const qty = Number(l.qty);
      const kg = l.kg_qty > 0 && qty > 0 ? Math.max(0.001, (l.kg_stored * qty) / l.kg_qty) : l.kg_stored;
      return { value: kgValue(kg), tag: "" };
    }
    const est = lineWeight({ qty: Number(l.qty) || 0, size_l: litersOfLine(l) }, byId.get(l.product_id) ?? null);
    if (!(est.kg > 0)) return { value: "", placeholder: "", tag: "" };
    return { value: "", placeholder: `≈ ${kgText(est.kg)}`, tag: est.source === "estimate" ? "est" : "card" };
  }
  const readBack = (n) => `= ${Number(n).toLocaleString("en-US", { maximumFractionDigits: 3 })}`;
  const kgTagHtml = (st) =>
    st.tag === "est" ? `<span class="pcost-est">${t("pu_weight_est")}</span>`
    : st.tag === "card" ? `<span class="muted">${t("pu_weight_card")}</span>`
    : st.tag === "echo" ? `<span class="pu-echo">${escapeHtml(`${readBack(st.echo)} ${t("cc_kg")}`)}</span>`
    : "";
  // the packs as read, only when a comma was typed ("1,500" = 1,500 pieces; "1,5" = 1.5)
  const qtyEcho = (text, qty) => (String(text ?? "").includes(",") && Number.isFinite(qty) ? readBack(qty) : "");
  function kgHtml(l, name) {
    if (!canKg) return "";
    const st = kgState(l);
    return `<label class="pu-fl-kg"><span class="pu-fl-kg-label">${t("pu_log_field_weight")}</span>
                <input data-kg inputmode="decimal" autocomplete="off" aria-label="${escapeHtml(`${name}: ${t("pu_log_field_weight")}`)}" value="${escapeHtml(st.value)}" placeholder="${escapeHtml(st.placeholder ?? "")}" />
                <span class="pu-fl-kg-tag" data-kg-tag>${kgTagHtml(st)}</span></label>`;
  }
  // the weight field follows a changed quantity without redrawing (the focus stays in the packs field)
  function refreshKg(row, l) {
    const input = row.querySelector("[data-kg]");
    if (!input || l.kg_touched) return;
    const st = kgState(l);
    input.value = st.value;
    input.placeholder = st.placeholder ?? "";
    row.querySelector("[data-kg-tag]").innerHTML = kgTagHtml(st);
  }
  const lineName = (l) => {
    const p = byId.get(l.product_id);
    return p ? `${p.name}${p.unit ? ` · ${p.unit}` : ""}` : `${l.product_name || ""}${l.size_l ? ` · ${groupDigits(l.size_l)} L` : ""}`;
  };
  // The weights are typed rarely (for the shares of freight and excise): out of the way until asked for, all lines together so Enter still
  // goes from weight to weight. A purchase that has typed weights opens with them (owner, 2026-12-28).
  let showKg = canKg && (focusWeight || lines.some((l) => l.kg_touched || l.kg_stored > 0));
  function paintKgToggle() {
    const btn = $("#pu-kg-toggle");
    linesEl.classList.toggle("pu-kg-off", !showKg);
    if (!btn) return;
    btn.hidden = !lines.length;
    btn.textContent = t(showKg ? "pu_kg_hide" : "pu_kg_show");
    btn.setAttribute("aria-expanded", String(showKg));
  }
  $("#pu-kg-toggle")?.addEventListener("click", () => {
    showKg = !showKg;
    paintKgToggle();
  });
  function lineHtml(l, i) {
            const h = history.get(l.product_id);
            const change = h?.last ? priceChangePct(h.last.cost_usd, l.cost_usd) : null;
            const sum = (Number(l.qty) || 0) * (Number(l.cost_usd) || 0);
            const name = lineName(l);
            return `<div class="pu-fl" data-i="${i}">
              <div class="pu-fl-main">
                <span class="pu-fl-name">${escapeHtml(name)}</span>
                <span class="pu-fl-hist">${h ? histText(h) : ""}</span>
                <span class="pu-fl-step" data-step>${stepHtml(l)}</span>
              </div>
              <label class="pu-fl-num"><input data-f="qty" inputmode="decimal" aria-label="${t("pu_packs")}" placeholder="${t("pu_packs")}" value="${l.qty || ""}" /><em class="pu-echo" data-qty-echo aria-live="polite"></em></label>
              <label class="pu-fl-num"><input data-f="cost_usd" inputmode="decimal" aria-label="${t("pu_cost_usd")}" placeholder="$" value="${l.cost_usd === null || l.cost_usd === undefined ? "" : l.cost_usd}" />
                ${change !== null && change !== 0 ? `<em class="pu-delta ${change > 0 ? "pu-delta-up" : "pu-delta-down"}">${change > 0 ? "+" : ""}${change}%</em>` : ""}</label>
              <span class="pu-fl-sum"><strong>${usd(sum)}</strong></span>
              <button type="button" class="icon-btn icon-btn-danger" data-remove aria-label="${t("pu_remove")}">${icons.trash}</button>
              ${kgHtml(l, name)}
              <p class="pu-field-err pu-fl-err" data-err hidden role="alert"></p>
            </div>`;
  }
  function paintLines() {
    const groups = brandGroups();
    viewOrder = groups.flatMap((g) => g.idx);
    linesEl.innerHTML = lines.length
      ? groups
          .map(
            (g) => `<section class="pu-fl-group">
              <div class="pu-fl-brand"><strong>${escapeHtml(g.brand)}</strong><span class="muted" data-brand-facts="${escapeHtml(g.brand)}">${escapeHtml(brandFacts(g.idx))}</span></div>
              <div class="pu-fl-cols muted" aria-hidden="true"><span></span><span>${t("pu_packs")}</span><span>${t("pu_cost_usd")}</span><span>${t("pu_line_sum")}</span><span></span></div>
              ${g.idx.map((i) => lineHtml(lines[i], i)).join("")}
            </section>`
          )
          .join("")
      : ""; // nothing yet: the search box above says what to do, and Save names what is missing
    linesEl.querySelectorAll("[data-i]").forEach((row) => {
      const i = Number(row.dataset.i);
      const kgInput = row.querySelector("[data-kg]");
      kgInput?.addEventListener("input", () => {
        const l = lines[i];
        l.kg_text = kgInput.value;
        l.kg = parseCount(kgInput.value); // null empty (= cleared), NaN text: the check at Save says so
        l.kg_touched = true;
        kgInput.setAttribute("aria-invalid", "false");
        row.querySelector("[data-err]").hidden = true;
        // empty again: the grey estimate shows what the preview will use
        const st = kgState(l);
        kgInput.placeholder = st.placeholder ?? "";
        row.querySelector("[data-kg-tag]").innerHTML = kgTagHtml(st);
        scheduleDraft();
      });
      const inputs = [...row.querySelectorAll("[data-f]")];
      inputs.forEach((input) => {
        input.addEventListener("input", () => {
          // packs: "1,500" is 1500 pieces (thousands); the USD price keeps "15,24" as a decimal
          lines[i][input.dataset.f] = input.dataset.f === "qty" ? parseCount(input.value) : parseAmount(input.value); // null empty, NaN text: the checks at Save say so
          input.setAttribute("aria-invalid", "false");
          row.querySelector("[data-err]").hidden = true;
          fieldErr("lines", "");
          // the line total, the change chip and the bar follow without redrawing the inputs (focus stays)
          row.querySelector(".pu-fl-sum strong").textContent = usd((Number(lines[i].qty) || 0) * (Number(lines[i].cost_usd) || 0));
          if (input.dataset.f === "qty") {
            row.querySelector("[data-qty-echo]").textContent = qtyEcho(input.value, lines[i].qty);
            row.querySelector("[data-step]").innerHTML = stepHtml(lines[i]);
            refreshKg(row, lines[i]);
          }
          updateDelta(row, i);
          paintBrandFacts();
          paintTotal();
          scheduleDraft();
        });
      });
      // the next line as shown (brand, then the catalogue order)
      const nextRow = () => viewOrder.slice(viewOrder.indexOf(i) + 1).map((j) => linesEl.querySelector(`[data-i="${j}"]`)).find(Boolean);
      // Enter moves on: packs -> price -> the next line's packs (or the search box after the last line); it never submits by accident.
      // The weight is not in that chain (typing an invoice stays two fields a line): Enter there goes to the next line's weight.
      inputs.forEach((input, k) => {
        input.addEventListener("keydown", (e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          if (k === 0) inputs[1].focus();
          else (nextRow()?.querySelector('[data-f="qty"]') ?? searchEl).focus();
        });
      });
      kgInput?.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        const next = nextRow()?.querySelector("[data-kg]");
        if (next) next.focus();
        else kgInput.blur(); // the last weight: the keyboard closes, Save is in view
      });
      row.querySelector("[data-remove]").addEventListener("click", () => {
        lines.splice(i, 1);
        clearSearch(); // open results may name the removed line
        paintLines();
        scheduleDraft();
      });
      row.querySelector("[data-step]").addEventListener("click", (e) => {
        const b = e.target.closest("[data-round]");
        if (!b) return;
        lines[i].qty = Number(b.dataset.round);
        const qtyInput = row.querySelector('[data-f="qty"]');
        qtyInput.value = String(lines[i].qty);
        qtyInput.dispatchEvent(new Event("input"));
      });
    });
    $("#pu-lines-n").textContent = lines.length ? `· ${lines.length}` : "";
    paintKgToggle();
    paintTotal();
    paintSaveState();
  }

  // ---- product search ----------------------------------------------------------------------------------------------------------------
  // one search (owner, 2026-12-28: two alike boxes): the lines of this purchase that match first -- a tap goes to the line, its + puts the
  // product on a second line -- then the catalogue. found = [{ line: the line itself } | { id }].
  // Enter adds the first catalogue product; it goes to a line only by an arrow key or when nothing else matches (review 2026-12-28: digits
  // typed after Enter would replace that line's quantity)
  let found = [];
  let active = 0;
  const clearSearch = () => {
    searchEl.value = "";
    found = [];
    resultsEl.innerHTML = "";
  };
  const goToLine = (line) => {
    clearSearch();
    const row = linesEl.querySelector(`[data-i="${lines.indexOf(line)}"]`);
    row?.scrollIntoView?.({ block: "center" });
    row?.querySelector('[data-f="qty"]')?.focus({ preventScroll: true });
  };
  const choose = (f) => (f.line === undefined ? add(f.id) : goToLine(f.line));
  function paintResults() {
    const q = searchEl.value.trim();
    // a product not in the catalog yet (owner 2026-12-11): added as a full product card, with this purchase's supplier, then put on a line
    const canNew = q && addsProductsInPurchases(state.user.role);
    resultsEl.innerHTML =
      found
        .map((f, k) => {
          const option = (label, extra) => `<button type="button" class="pu-result ${k === active ? "pu-result-active" : ""}" ${k === active ? 'aria-current="true"' : ""} ${extra}>${label}</button>`;
          if (f.line === undefined) return option(escapeHtml(productLabel(byId.get(f.id))), `data-pid="${f.id}"`);
          const l = f.line;
          return `<div class="pu-result-on">${option(`<strong>${escapeHtml(lineName(l))}</strong> <span class="muted">${escapeHtml(t("pu_in_purchase"))}${l.qty ? ` · ${groupDigits(l.qty)} ${t("pu_total_packs").toLowerCase()}` : ""}</span>`, `data-goto="${k}"`)}${byId.has(l.product_id) ? `<button type="button" class="icon-btn" data-pid="${l.product_id}" aria-label="${escapeHtml(`${t("pu_add_again")}: ${lineName(l)}`)}">${icons.plus}</button>` : ""}</div>`;
        })
        .join("") +
      (canNew ? `<button type="button" class="pu-result pu-result-new" data-new-product>${icons.plus}<span>${escapeHtml(t("pn_new_product_named").replace("{name}", () => q))}</span></button>` : "");
    resultsEl.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => goToLine(found[Number(b.dataset.goto)].line)));
    resultsEl.querySelectorAll("[data-pid]").forEach((b) => b.addEventListener("click", () => add(Number(b.dataset.pid))));
    resultsEl.querySelector("[data-new-product]")?.addEventListener("click", async (e) => {
      // one sheet per tap (it opens after its lists load)
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      const { openAddProductSheet } = await import("../../productAddSheet.js");
      const supplier = supplierName === "__new" ? String($("#pu-new-supplier input")?.value || "").trim() : supplierName;
      await openAddProductSheet({
        prefill: { name: q, supplier },
        onSaved: (saved) => {
          if (!saved?.id || !sheet.isConnected) return;
          if (!byId.has(saved.id)) {
            products.push(saved);
            byId.set(saved.id, saved);
          }
          add(saved.id);
        },
      }).finally(() => {
        btn.disabled = false;
      });
    });
  }
  function add(id) {
    lines.push({ product_id: id, qty: null, cost_usd: null });
    clearSearch();
    fieldErr("lines", "");
    paintLines();
    scheduleDraft();
    loadHistory([id]);
    linesEl.querySelector(`[data-i="${lines.length - 1}"] [data-f="qty"]`)?.focus();
  }
  searchEl.addEventListener("input", () => {
    const q = searchEl.value.trim();
    const hits = q ? searchProducts(products, q) : [];
    const ids = new Set(hits.map((p) => p.id));
    const on = q ? viewOrder.filter((i) => ids.has(lines[i].product_id) || lineName(lines[i]).toLowerCase().includes(q.toLowerCase())).map((i) => lines[i]) : [];
    const have = new Set(on.map((l) => l.product_id));
    found = [...on.map((line) => ({ line })), ...hits.filter((p) => !have.has(p.id)).slice(0, 12).map((p) => ({ id: p.id }))];
    active = on.length < found.length ? on.length : 0;
    paintResults();
  });
  searchEl.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && found.length) {
      e.preventDefault();
      active = (active + 1) % found.length;
      paintResults();
    } else if (e.key === "ArrowUp" && found.length) {
      e.preventDefault();
      active = (active - 1 + found.length) % found.length;
      paintResults();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (found[active]) choose(found[active]);
    }
  });
  // Ctrl/Cmd+Enter saves from anywhere
  form.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  // ---- save --------------------------------------------------------------------------------------------------------------------------
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = $("#pu-error");
    errorEl.hidden = true;
    ["supplier", "no", "rate", "lines"].forEach((k) => fieldErr(k, ""));
    let firstBad = null;
    const bad = (el) => {
      firstBad ??= el;
    };
    const name = supplierName === "__new" ? String($("#pu-new-supplier input").value || "").trim() : supplierName;
    if (!name) {
      fieldErr("supplier", t("pu_need_supplier"));
      bad(supplierName === "__new" ? $("#pu-new-supplier input") : $("#pu-supplier-chips button"));
    }
    const paperNeeded = status !== "ordered"; // an Ordered purchase has no invoice yet (P5)
    if (paperNeeded) $("#pu-invoice").open = true;
    const rateTyped = rateInput.value.trim();
    if (rateTyped && !(Number.isFinite(parseAmount(rateTyped)) && parseAmount(rateTyped) > 0)) $("#pu-invoice").open = true; // a bad rate is never hidden in the folded section
    if (paperNeeded && !noInput.value.trim()) {
      fieldErr("no", t("pu_need_no"));
      flag(noInput, true);
      bad(noInput);
    }
    const rate = parseAmount(rateInput.value);
    const rateOk = Number.isFinite(rate) && rate > 0;
    if ((paperNeeded || rateInput.value.trim()) && !rateOk) {
      fieldErr("rate", t("pu_err_rate"));
      flag(rateInput, true);
      bad(rateInput);
    }
    if (!lines.length) {
      fieldErr("lines", t("pu_need_lines"));
      bad(searchEl);
    }
    linesEl.querySelectorAll("[data-i]").forEach((row) => {
      const l = lines[Number(row.dataset.i)];
      const qtyInput = row.querySelector('[data-f="qty"]');
      const costInput = row.querySelector('[data-f="cost_usd"]');
      const problems = [];
      if (!(Number.isFinite(l.qty) && l.qty > 0)) {
        problems.push(t("pu_err_qty"));
        flag(qtyInput, true);
        bad(qtyInput);
      }
      if (!(Number.isFinite(l.cost_usd) && l.cost_usd >= 0)) {
        problems.push(t("pu_err_cost"));
        flag(costInput, true);
        bad(costInput);
      }
      // a typed weight: empty clears it; otherwise a positive kg the column keeps (the server's own limits, purchases.js cleanLines)
      const kgInput = row.querySelector("[data-kg]");
      if (kgInput && l.kg_touched && l.kg !== null && !(Number.isFinite(l.kg) && l.kg >= 0.001 && l.kg <= 1e8)) {
        problems.push(t("pu_err_weight"));
        flag(kgInput, true);
        showKg = true; // never an error in a hidden field
        paintKgToggle();
        bad(kgInput);
      }
      const err = row.querySelector("[data-err]");
      err.textContent = problems.join(" · ");
      err.hidden = !problems.length;
    });
    if (firstBad) {
      firstBad.scrollIntoView?.({ block: "center", behavior: "smooth" });
      firstBad.focus?.();
      return;
    }
    const supplier = suppliersData.suppliers.find((s) => s.name.toLowerCase() === name.toLowerCase());
    const saveBtn = $("#pu-save");
    saveBtn.disabled = true;
    try {
      await api.savePurchase(editing ? invoice.id : null, {
        invoice_no: noInput.value.trim(),
        invoice_date: date,
        supplier_id: supplier?.id ?? null,
        supplier_name: supplier ? null : name,
        usd_rate: rateOk ? rate : null,
        status,
        expected_date: status === "arrived" ? null : expected,
        note: $("#pu-note").value.trim() || null,
        lines: lines.map((l) => ({
          // the stored line this is (an edit): its count on arrival and its weight stay on it, whatever the order
          ...(editing && l.id ? { id: l.id } : {}),
          ...(l.product_id
            ? { product_id: l.product_id, qty: Number(l.qty), cost_usd: Number(l.cost_usd) }
            : { product_id: null, product_name: l.product_name, brand: l.brand ?? null, size_l: l.size_l ?? null, qty: Number(l.qty), cost_usd: Number(l.cost_usd) }),
          // only a weight typed here is sent (null = cleared); an untouched one is left to the server, which keeps and scales it
          ...(canKg && l.kg_touched ? { weight_kg: l.kg ?? null } : {}),
        })),
        client_ref: editing ? undefined : clientRef,
        allow_duplicate: allowDuplicate || undefined,
      });
      clearTimeout(saveTimer);
      saveTimer = null;
      clearDraft(draftKey);
      close();
      onSaved?.();
    } catch (err) {
      saveBtn.disabled = false;
      // someone saved this purchase meanwhile (its lines were written again): nothing was saved; the typing is kept as the draft and
      // comes back when the purchase is opened again (review of 1.682.0)
      // ... or the Excel sync held the products too long (code busy, second review of C2): nothing saved, the typing kept as the draft
      if (err.status === 409 && (err.body?.code === "purchase_changed" || err.body?.code === "busy")) {
        clearTimeout(saveTimer);
        saveTimer = null;
        writeDraft(draftKey, snapshot());
        errorEl.textContent = err.body?.code === "busy" ? err.message : t("pu_err_changed");
        errorEl.hidden = false;
        errorEl.scrollIntoView?.({ block: "center" });
        return;
      }
      if (err.status === 409 && err.body?.code === "duplicate") {
        showDuplicate(err.body.existing_id);
        $("#pu-dup").scrollIntoView?.({ block: "center", behavior: "smooth" });
        return;
      }
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      errorEl.scrollIntoView?.({ block: "center" });
    }
  });

  paintSupplier();
  offerNumber();
  offerRate();
  paintLines();
  checkDuplicate();
  loadHistory(lines.map((l) => l.product_id));
  // a fresh form starts where typing starts: the supplier is a tap, then the number
  if (!supplierName) $("#pu-supplier-chips button")?.focus();
  // "Type their weight" from the invoice's extra costs: the first line (as shown) with no weight at all, else the first without its own
  if (focusWeight && canKg) {
    const own = (l) => (l.kg_touched ? l.kg > 0 : l.kg_stored > 0);
    const known = (l) => own(l) || kgState(l).placeholder;
    const at = viewOrder.find((i) => !known(lines[i])) ?? viewOrder.find((i) => !own(lines[i]));
    const input = at === undefined ? null : linesEl.querySelector(`[data-i="${at}"] [data-kg]`);
    if (input) {
      input.scrollIntoView?.({ block: "center" });
      input.focus();
    }
  }
}
