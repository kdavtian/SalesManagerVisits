// Part of the `api` object of ../api.js (docs/architecture-roadmap.md, step 8): joined back there with ...productsApi.
import { rememberCategoryNames } from "../cashCategoryNames.js";
import { APP_VERSION } from "../version.js";
import { t } from "../i18n.js";
import { getCsrfToken, json, request } from "./core.js";

export const productsApi = {
  getFrequentProducts: () => request("/products/frequent"),
  listProducts: (q = "") => request(`/products${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  listAllProducts: () => request("/products/all"),
  getProductSyncDiagnostics: () => request("/products/sync-diagnostics"),
  getProductDuplicates: () => request("/products/duplicates"),
  createProduct: (data) => json("/products", "POST", data),
  // the product card form (owner 2026-12-10): suppliers to pick, and the landing cost from the purchase price while it is typed
  listCardSuppliers: () => request("/products/card-suppliers"),
  productCardPreview: (data) => json("/products/card-preview", "POST", data),
  // Purchases (server/src/products/routes/purchases.js)
  listPurchases: (params = {}) => request(`/purchases?${new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString()}`, { fresh: true }),
  getPurchase: (id) => request(`/purchases/${id}`, { fresh: true }),
  getExcelPurchase: (invoiceNo, date, supplier = "") => request(`/purchases/excel-invoice?${new URLSearchParams({ invoice_no: invoiceNo, date, ...(supplier ? { supplier } : {}) }).toString()}`, { fresh: true }),
  savePurchase: (id, data) => json(id ? `/purchases/${id}` : "/purchases", id ? "PUT" : "POST", data),
  deletePurchase: (id) => request(`/purchases/${id}`, { method: "DELETE" }),
  // the extra costs of a purchase and the landed cost per unit they give (plan step C1; server products/routes/purchaseCosts.js)
  getPurchaseLandedPreview: (id) => request(`/purchases/${id}/landed-preview`, { fresh: true }),
  addPurchaseCost: (id, data) => json(`/purchases/${id}/costs`, "POST", data),
  updatePurchaseCost: (id, costId, data) => json(`/purchases/${id}/costs/${costId}`, "PATCH", data),
  // partner (plan step C6): "delete" removes the Cashflow row that paid it too, "unlink" keeps it unlinked
  deletePurchaseCost: (id, costId, partner = null) => request(`/purchases/${id}/costs/${costId}${partner ? `?partner=${encodeURIComponent(partner)}` : ""}`, { method: "DELETE" }),
  getPurchaseCashCandidates: (id, amountAmd = null) => request(`/purchases/${id}/costs/cash-candidates${amountAmd ? `?amount_amd=${encodeURIComponent(amountAmd)}` : ""}`, { fresh: true }).then(rememberCategoryNames),
  listSuppliers: () => request("/purchases/suppliers", { fresh: true }),
  // adds a supplier, or makes an existing one active again (the same name, any case): the row the product card can choose
  addSupplier: (name) => json("/purchases/suppliers", "POST", { name }),
  getPurchaseSuggestions: (what = {}) => {
    const q = new URLSearchParams();
    if (what.lead_days) q.set("lead_days", String(what.lead_days));
    if (what.cover_days) q.set("cover_days", String(what.cover_days));
    if (what.supplier) q.set("supplier", String(what.supplier));
    if (what.all) q.set("all", "1");
    const qs = q.toString();
    return request(`/purchases/suggestions${qs ? `?${qs}` : ""}`, { fresh: true });
  },
  getSupplierScorecard: (months) => request(`/purchases/scorecard${months ? `?months=${Number(months)}` : ""}`, { fresh: true }),
  // supplier price changes (products/purchasePriceAlerts.js): the open ones, or one invoice's ({ invoice_id } | { invoice_no, date })
  listPriceAlerts: (params = {}) => request(`/purchases/price-alerts?${new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString()}`, { fresh: true }),
  // expected = the suggested price as shown (another one now is refused); price = one typed by hand
  resolvePriceAlert: (id, action, { expected = null, price = null } = {}) => json(`/purchases/price-alerts/${id}/${action === "apply" ? "apply" : "keep"}`, "POST", { expected, price }),
  listPackWeights: () => request("/products/pack-weights", { fresh: true }),
  correctPackWeights: (items) => json("/products/pack-weights", "POST", { items }),
  // drafts of the smart suggestions, one per supplier (owner 2026-11-27)
  listSuggestionDrafts: () => request("/purchases/suggestion-drafts", { fresh: true }),
  saveSuggestionDraft: (data) => json("/purchases/suggestion-drafts", "POST", data),
  // a shared draft (owner 2026-12-10): read (since = the version held: { unchanged } while nobody changed it), change lines, history
  getSuggestionDraft: (id, since = null) => request(`/purchases/suggestion-drafts/${id}${since != null ? `?since=${since}` : ""}`, { fresh: true }),
  changeSuggestionDraftLines: (id, data) => json(`/purchases/suggestion-drafts/${id}/lines`, "PATCH", data),
  listSuggestionDraftChanges: (id) => request(`/purchases/suggestion-drafts/${id}/changes`, { fresh: true }),
  // version: only that version (after a purchase was made from it); 409 when the other person changed it meanwhile
  deleteSuggestionDraft: (id, version = null) => request(`/purchases/suggestion-drafts/${id}${version != null ? `?version=${version}` : ""}`, { method: "DELETE" }),
  getPurchasesStatus: () => request("/purchases/status", { fresh: true }),
  getPurchaseHistory: (ids, exclude = {}) => request(`/purchases/product-history?${new URLSearchParams({ ids: ids.join(","), ...(exclude.no && exclude.date ? { exclude_no: exclude.no, exclude_date: exclude.date } : {}) }).toString()}`, { fresh: true }),
  // the paper of an invoice (photos / a PDF) and the export of the period (owner plan P3, 2026-11-20)
  addPurchaseFiles: (id, files) => {
    const form = new FormData();
    for (const f of files) form.append("files", f);
    return request(`/purchases/${id}/files`, { method: "POST", body: form });
  },
  deletePurchaseFile: (fileId) => request(`/purchases/files/${fileId}`, { method: "DELETE" }),
  // receiving (P5): the purchases on their way, for the warehouse and the office; the count of what came
  listIncomingPurchases: () => request("/purchase-receiving", { fresh: true }),
  receivePurchase: (id, data) => json(`/purchase-receiving/${id}/receive`, "POST", data),
  importPurchasesExcel: (file) => {
    const form = new FormData();
    form.set("file", file);
    return request("/purchases/import-excel", { method: "POST", body: form });
  },
  updateProduct: (id, data) => json(`/products/${id}`, "PATCH", data),
  deleteProduct: (id) => request(`/products/${id}`, { method: "DELETE" }),
  resyncProduct: (id) => request(`/products/${id}/resync`, { method: "POST" }),
  listProductPromos: (id) => request(`/products/${id}/promos`),
  createProductPromo: (id, data) => json(`/products/${id}/promos`, "POST", data),
  deleteProductPromo: (id, promoId) => request(`/products/${id}/promos/${promoId}`, { method: "DELETE" }),
  getProductHoldingOrders: (id) => request(`/products/${id}/holding-orders`, { fresh: true }),
  getProductPriceHistory: (id) => request(`/products/${id}/price-history`),
  getProduct: (id) => request(`/products/${id}`),
  // the product page's Cost card (plan step B3): breakdown, source, history; the live preview of an edit (saved by updateProduct)
  getProductCost: (id) => request(`/products/${Number(id)}/cost`, { fresh: true }),
  // "How this cost was built" (plan step C3): the cost ledger of one product (opening, receipts, the average's changes)
  getProductCostHistory: (id) => request(`/products/${Number(id)}/cost-history`, { fresh: true }),
  // C4: correct (or set) the product's opening: { avg_amd, note, seen_avg } -> the sheet again (online only, never queued)
  correctCostOpening: (id, data) => json(`/products/${Number(id)}/cost-opening`, "PUT", data),
  previewProductCost: (id, data) => json(`/products/${Number(id)}/cost/preview`, "POST", data),
  // "Propose this price" from the cost calculator (plan step B6): the proposal waiting for a product, propose, and the approver's decision
  getPendingPriceProposal: (productId) => request(`/price-proposals/product/${Number(productId)}`, { fresh: true }),
  proposePrice: (data) => json("/price-proposals", "POST", data),
  approvePriceProposal: (id, confirmBelowNetCost = false) => json(`/price-proposals/${Number(id)}/approve`, "POST", { confirm_below_net_cost: confirmBelowNetCost === true }),
  rejectPriceProposal: (id, reason) => json(`/price-proposals/${Number(id)}/reject`, "POST", { reason }),
  uploadProductPhoto: (id, formData) => request(`/products/${id}/images`, { method: "POST", body: formData }),
  updateProductPhoto: (id, imageId, data) => json(`/products/${id}/images/${imageId}`, "PATCH", data),
  deleteProductPhoto: (id, imageId) => request(`/products/${id}/images/${imageId}`, { method: "DELETE" }),
  importPricelistWorkbook: (formData) => request("/products/import-pricelist", { method: "POST", body: formData }),
  // The pricelist PDF is binary, so it bypasses request()'s JSON handling.
  buildPricelistPdf: async (options) => {
    const res = await fetch("/api/products/pricelist.pdf", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-App-Version": APP_VERSION, ...(getCsrfToken() ? { "X-CSRF-Token": getCsrfToken() } : {}) },
      body: JSON.stringify(options),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.error || t("pdf_failed"));
    }
    return res.blob();
  },
  // { w: 160 | 320 | 800 } a resized copy; { v } the stored file name, so a changed photo gets a new address (the photo is cached a year)
  productImageUrl: (id, { w, v } = {}) => `/api/products/${id}/image${w || v ? `?${new URLSearchParams({ ...(w ? { w } : {}), ...(v ? { v } : {}) })}` : ""}`,
  uploadProductImage: (id, formData) => request(`/products/${id}/image`, { method: "POST", body: formData }),
  deleteProductImage: (id) => request(`/products/${id}/image`, { method: "DELETE" }),
  previewBulkPriceUpdate: (data) => json("/products/bulk-price-update", "POST", { ...data, apply: false }),
  applyBulkPriceUpdate: (data) => json("/products/bulk-price-update", "POST", { ...data, apply: true }),
  productsExportXlsxUrl: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return `/api/products/export/xlsx${qs ? `?${qs}` : ""}`;
  },
  previewProductImport: (formData) => request("/products/import/preview", { method: "POST", body: formData }),
  applyProductImport: (formData) => request("/products/import/apply", { method: "POST", body: formData }),
};
