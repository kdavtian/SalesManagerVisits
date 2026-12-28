// Purchases (owner, 2026-11-07: "add new module Purchases, it should replace Purchase_IN in Excel"; side by side first). The supplier
// invoices of a period, from the app and from the Excel Purchase_IN sheet, each marked: matches Excel / differs / only in the app / only in
// the Excel. A tap opens the invoice with the app lines beside the Excel lines; an Excel-only invoice is copied into the app in one tap.
// Server: server/src/products/routes/purchases.js. Who: admin, CEO, operations and sales directors, accountant (canManagePurchases).
import { refreshOnPull } from "../pullRefresh.js";
import { api } from "../api.js";
import { t } from "../i18n.js";
import { compareProducts, sortedBrands, FAMILY_PRIORITY } from "../productSort.js";
import { icons } from "../icons.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, groupDigits, openInfoPopup, showToast, downloadFromUrl } from "../util.js";
import { state } from "../state.js";
import { canDeletePurchases, canManageProducts, canReceivePurchases } from "../shared/roles.js";
import { groupByName } from "../shared/nameKey.js";
import { openReceiveSheet } from "../purchaseReceive.js";
import { sinceText } from "../purchaseNumbers.js";
import { openPurchaseForm } from "./purchases/form.js";
import { openImportSheet } from "./purchases/importSheet.js";
import { openPackWeightsSheet } from "./purchases/packWeights.js";
import { openPriceAlertsSheet, priceAlertsHint, priceAlertsHtml, wirePriceAlerts } from "./purchases/priceAlerts.js";
import { openScorecardSheet, scoreLineText, adviceHtml } from "./purchases/scorecardSheet.js";
import { openDraftsSheet, draftHash } from "./purchases/draftsSheet.js";
import { costLogBits, extraCostsHtml, showsExtraCosts, wireExtraCosts } from "./purchases/extraCosts.js";

// "coming" (P5): the purchases Ordered / On the way; they are not yet bought stock, so the KPIs and supplier cards leave them out
const STATUSES = ["", "coming", "match", "diff", "app_only", "excel_only"];
const STATUS_LABEL = { "": "pu_st_all", coming: "pu_status_coming", match: "pu_st_match", diff: "pu_st_diff", app_only: "pu_st_app_only", excel_only: "pu_st_excel_only" };
const isComing = (r) => r.flow && r.flow !== "arrived";
// the company the goods come from: the supplier scorecard counts a transporter's invoices for the real supplier (owner 2026-12-10). The
// supplier cards stay one per invoice supplier (owner 2026-12-10: keep the transporter's own card); its scorecard is the real supplier's.
const realSupplier = (r) => String(r.goods_from || r.supplier || "—").replace(/\s+/g, " ").trim();
const realKey = (r) => realSupplier(r).toLowerCase();
const noOf = (no) => (String(no ?? "").trim() ? `№ ${escapeHtml(no)}` : `<span class="muted">№ —</span>`);
// A supplier's name; a transporter's as the real supplier with "via" the transporter ("Castrol · via Sole Trans"; owner 2026-11-27,
// Purchases plan C). Search and the supplier filter keep using the name on the invoice.
function supplierHtml(name, goodsFrom) {
  const own = String(name || "").trim() || "—";
  if (!goodsFrom || goodsFrom.toLowerCase() === own.toLowerCase()) return escapeHtml(own);
  return `${escapeHtml(goodsFrom)} <span class="pu-via">· ${escapeHtml(t("pu_via").replace("{name}", () => own) /* a "$&" in a name stays text (review) */)}</span>`;
}

// the flow of a purchase as small badges: Ordered / On the way (+ the expected date), the paper missing, a counted difference
function flowBadges(r) {
  const out = [];
  if (isComing(r)) out.push(`<span class="badge badge-info">${t(`pu_flow_${r.flow}`)}${r.expected_date ? ` · ${escapeHtml(formatDateDMY(r.expected_date))}` : ""}</span>`);
  if (r.paper_missing && !isComing(r)) out.push(`<span class="badge badge-warning">${t("pu_paper_missing")}</span>`);
  if (r.has_difference) out.push(`<span class="badge badge-danger">${t("pu_difference")}</span>`);
  // open supplier price changes on this invoice (owner 2026-12-10)
  if (r.price_changes > 0) out.push(`<span class="badge badge-warning">${t("ppc_badge")}${r.price_changes > 1 ? ` · ${r.price_changes}` : ""}</span>`);
  return out.join("");
}
// Excel stopped (plan X1): "matches" and "only in the app" say nothing any more; what differs from it or is only there is still marked
let excelStopped = false;
const saysStatus = (s) => !excelStopped || s === "diff" || s === "excel_only";
const statusBadge = (r) => (isComing(r) || !saysStatus(r.status) ? "" : `<span class="badge ${STATUS_BADGE[r.status]}">${t(STATUS_LABEL[r.status])}</span>`);
const STATUS_BADGE = { match: "badge-success", diff: "badge-danger", app_only: "badge-warning", excel_only: "badge-neutral" };
const PERIODS = ["month", "3m", "year", "all"];

const pad = (n) => String(n).padStart(2, "0");
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function periodFrom(key) {
  const now = new Date();
  if (key === "month") return isoDay(new Date(now.getFullYear(), now.getMonth(), 1));
  if (key === "3m") return isoDay(new Date(now.getFullYear(), now.getMonth() - 2, 1));
  if (key === "year") return isoDay(new Date(now.getFullYear(), 0, 1));
  return null;
}
const usd = (n) => `$${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// whole dollars for the summary cards (a figure to read at a glance); the rows and the form keep the cents
const usd0 = (n) => `$${Math.round(Number(n) || 0).toLocaleString("en-US")}`;
const liters = (n) => `${groupDigits(Math.round(Number(n) || 0))} L`;
const monthTitle = (iso) => {
  const d = new Date(`${iso.slice(0, 7)}-01T00:00:00`);
  return d.toLocaleDateString(document.documentElement.lang === "hy" ? "hy-AM" : "en-US", { month: "long", year: "numeric" });
};

// a notification's link (#/purchases?prices=...) until its sheet is closed (see renderPurchases)
let pendingPricesLink = null;
// a link to one purchase (#/purchases?open=<invoice id>: the product's "How this cost was built", plan step C3), opened once the list is in
let pendingOpenLink = null;

export function renderPurchases(root, navigate) {
  let period = "3m";
  let periodChosen = false; // the user picked a period (or it was switched for them once)
  let status = "";
  let supplier = ""; // lower-case supplier name; "" = all
  let query = "";
  let rows = [];
  let excel = null; // GET /purchases/status
  root.innerHTML = `
    <div class="detail-view purchases-view">
      <div class="pu-head">
        <h1 class="pu-title">${t("pu_title")}<button type="button" class="settings-hint-icon" id="pu-hint" aria-label="${t("more_info")}">!</button></h1>
        <!-- owner 2026-11-27 (Purchases plan B): Smart suggestions, Excel import and the period's Excel file as icons in the header; one
             New purchase button under it (three long labelled buttons wrapped at 390 px) -->
        <div class="pu-head-icons">
          <button type="button" class="icon-btn pu-head-icon" id="pu-import" aria-label="${t("pu_import")}" title="${t("pu_import")}"><span class="pu-icon-up" aria-hidden="true">${icons.download}</span></button>
          <button type="button" class="icon-btn pu-head-icon" id="pu-export" aria-label="${t("pu_export_aria")}" title="${t("pu_export_aria")}">${icons.download}</button>
        </div>
      </div>
      <div class="pu-new-row"><button type="button" class="btn btn-primary btn-block pu-new-btn" id="pu-new">${icons.plus}<span>${t("pu_new")}</span></button></div>
      <!-- owner 2026-12-10: Drafts (the shared purchase drafts) on the page; "What to order" beside it with its name (it was an icon) -->
      <div class="pu-plan-row">
        <button type="button" class="btn pu-plan-btn" id="pu-drafts">${icons.pencil}<span>${t("pu_drafts")}</span><span class="pu-count" id="pu-drafts-count" hidden></span></button>
        <button type="button" class="btn pu-plan-btn" id="pu-suggest">${icons.sparkles}<span>${t("pu_what_to_order")}</span></button>
      </div>
      <div id="pu-coming"></div>
      <div id="pu-prices"></div>
      <div id="pu-weights"></div>
      <div id="pu-excel"></div>
      <div class="pu-chips" id="pu-periods" role="group">${PERIODS.map((p) => `<button type="button" class="map-filter-chip ${p === period ? "chip-active" : ""}" data-period="${p}" aria-pressed="${p === period}">${t(`pu_period_${p}`)}</button>`).join("")}</div>
      <div class="pu-kpis" id="pu-kpis"></div>
      <div class="pu-suppliers" id="pu-suppliers"></div>
      <div id="pu-scorecard"></div>
      <div class="pu-toolbar">
        <div class="pu-search"><input type="search" id="pu-list-search" placeholder="${t("pu_search_list")}" aria-label="${t("pu_search_list")}" autocomplete="off" /></div>
        <div class="pu-chips pu-chips-inline" id="pu-statuses" role="group"></div>
      </div>
      <div class="card-list" id="pu-list"><p class="loading-state" role="status">${t("loading")}</p></div>
    </div>`;
  const listEl = root.querySelector("#pu-list");
  root.querySelector("#pu-import").hidden = excelStopped; // as last known; the status says it again (paintExcel)
  // smart purchase suggestions per supplier (owner, 2026-11-25): views/purchaseSuggestions.js
  root.querySelector("#pu-suggest").addEventListener("click", () => (navigate ? navigate("#/purchases/suggestions") : (location.hash = "#/purchases/suggestions")));
  // every line of the period's invoices, app and Excel-only, as an Excel file (owner plan P3, 2026-11-20)
  root.querySelector("#pu-export").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const from = periodFrom(period);
      await downloadFromUrl(`/api/purchases/export.xlsx${from ? `?from=${from}` : ""}`, "purchases.xlsx");
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });
  // an invoice by its id (the form's "Open it" of a duplicate warning)
  const openInvoice = (id) => {
    const r = rows.find((x) => x.id === id);
    openPurchaseSheet({ id, invoiceNo: r?.invoice_no, date: r?.invoice_date, row: r }, { onSaved: load, rows, openInvoice });
  };
  // the "!" holds the explanation and what the Excel copy holds (the line under the buttons moved here; owner: explanations under "!")
  let excelText = "";
  root.querySelector("#pu-hint").addEventListener("click", () =>
    openInfoPopup(`<p>${escapeHtml(t("pu_hint"))}</p>${excelText ? `<p class="pu-excel-line">${escapeHtml(excelText)}</p>` : ""}`)
  );
  // New purchase (owner, 2026-11-27): choose the supplier first; its products open with the AI fill (Smart suggestions, one supplier). The
  // empty form stays one tap away for an invoice entered by hand.
  root.querySelector("#pu-new").addEventListener("click", () =>
    openSupplierChooser({
      onPick: (supplier) => (navigate ? navigate : (h) => (location.hash = h))(`#/purchases/suggestions?supplier=${encodeURIComponent(supplier)}&all=1`),
      onEmpty: () => openPurchaseForm(null, { onSaved: load, rows, openInvoice }),
    })
  );
  root.querySelector("#pu-import").addEventListener("click", () => openImportSheet({ onDone: load }));
  // the shared drafts (owner 2026-12-10): the count on the button; a tap lists them, Open goes to the supplier's order with the draft live
  let drafts = [];
  const go = (hash) => (navigate ? navigate(hash) : (location.hash = hash));
  function paintDraftsCount() {
    const el = root.querySelector("#pu-drafts-count");
    el.textContent = String(drafts.length);
    el.hidden = !drafts.length;
  }
  root.querySelector("#pu-drafts").addEventListener("click", () =>
    openDraftsSheet({
      drafts,
      meId: state.user?.id ?? null,
      onOpen: (d) => go(draftHash(d)),
      onChanged: (list) => {
        drafts = list;
        paintDraftsCount();
      },
    })
  );
  root.querySelector("#pu-list-search").addEventListener("input", (e) => {
    query = e.target.value.trim().toLowerCase();
    paint();
  });
  root.querySelectorAll("[data-period]").forEach((b) =>
    b.addEventListener("click", () => {
      period = b.dataset.period;
      periodChosen = true;
      root.querySelectorAll("[data-period]").forEach((x) => {
        x.classList.toggle("chip-active", x === b);
        x.setAttribute("aria-pressed", String(x === b));
      });
      load();
    })
  );

  // What the Excel copy holds, or -- while it holds nothing -- a card that says why and offers the file import
  function paintExcel() {
    const el = root.querySelector("#pu-excel");
    excelText = ""; // a failed status or an emptied copy must not leave the last line under the "!" (review 2026-11-27)
    const importBtn = root.querySelector("#pu-import");
    if (importBtn) importBtn.hidden = excelStopped; // Excel stopped (plan X1): no Excel file is taken any more (the server answers 423)
    if (!excel) {
      el.innerHTML = "";
      return;
    }
    if (!excel.excel_lines && excel.excel_stopped) {
      el.innerHTML = "";
      return;
    }
    if (!excel.excel_lines) {
      el.innerHTML = `<div class="card pu-excel-empty" role="status">
          <strong>${t("pu_excel_none_title")}</strong>
          <p class="muted">${t("pu_excel_none_body")}</p>
          <button type="button" class="btn btn-primary" id="pu-excel-import"><span class="pu-icon-up" aria-hidden="true">${icons.download}</span><span>${t("pu_import")}</span></button>
        </div>`;
      el.querySelector("#pu-excel-import").addEventListener("click", () => openImportSheet({ onDone: load }));
      return;
    }
    const text = t("pu_excel_status")
      .replace("{lines}", groupDigits(excel.excel_lines))
      .replace("{invoices}", groupDigits(excel.excel_invoices))
      .replace("{from}", formatDateDMY(excel.from))
      .replace("{to}", formatDateDMY(excel.to))
      .replace("{when}", `${sinceText(excel.synced_at, Date.now(), { min: t("pu_unit_min"), h: t("pu_unit_h"), d: t("pu_unit_d") })} ${t("pu_ago")}`);
    excelText = text;
    el.innerHTML = "";
  }

  // the supplier scorecard of the last 12 months (server products/supplierScorecard.js): a line on each card; a picked card shows the
  // lead time advice and opens the whole scorecard (6 / 12 / 24 months)
  let scorecard = null;
  let scorecardAsked = false;
  const scoreOf = (key) => scorecard?.suppliers?.[key] ?? null;
  const toLeadSetting = () => (navigate ? navigate : (h) => (location.hash = h))("#/settings?section=demand");
  function scoreLine(sc) {
    const text = scoreLineText(sc);
    return text ? `<span class="pu-supplier-score">${escapeHtml(text)}</span>` : "";
  }
  function scorePanel(g) {
    const sc = scoreOf(g.realKey);
    return `<div class="pu-scorecard">${adviceHtml(sc)}<button type="button" class="btn btn-block pu-sc-open" id="pu-sc-open">${icons.chart}<span>${escapeHtml(t("pu_sc_title"))}</span></button></div>`;
  }
  const bySupplier = (list) => {
    const map = new Map();
    for (const r of list) {
      const key = String(r.supplier || "—").toLowerCase();
      const g = map.get(key) ?? { key, name: r.supplier || "—", goods_from: r.goods_from ?? null, real: realSupplier(r), realKey: realKey(r), usd: 0, liquid: 0, liters: 0, invoices: 0 };
      g.usd += r.usd;
      g.liquid += r.liquid_usd ?? r.usd;
      g.liters += r.liters;
      g.invoices += 1;
      map.set(key, g);
    }
    return [...map.values()].sort((a, b) => b.usd - a.usd);
  };
  const matches = (r) => {
    if (status === "coming" ? !isComing(r) : status && r.status !== status) return false;
    if (query && !`${r.supplier ?? ""} ${r.goods_from ?? ""} ${r.invoice_no ?? ""}`.toLowerCase().includes(query)) return false;
    return true;
  };

  function paint() {
    const base = rows.filter(matches); // before the supplier filter: the supplier cards show every supplier's share
    const shown = supplier ? base.filter((r) => String(r.supplier || "—").toLowerCase() === supplier) : base;
    const statusBase = rows.filter((r) => (!query || `${r.supplier ?? ""} ${r.goods_from ?? ""} ${r.invoice_no ?? ""}`.toLowerCase().includes(query)) && (!supplier || String(r.supplier || "—").toLowerCase() === supplier));
    const counts = Object.fromEntries(STATUSES.map((s) => [s, s === "coming" ? statusBase.filter(isComing).length : s ? statusBase.filter((r) => r.status === s).length : statusBase.length]));
    const chips = STATUSES.filter((s) => s === "" || s === status || (s === "coming" ? counts.coming : !excelStopped || (saysStatus(s) && counts[s])));
    root.querySelector("#pu-statuses").hidden = chips.length < 2; // "All" alone filters nothing
    root.querySelector("#pu-statuses").innerHTML = chips.map(
      (s) => `<button type="button" class="map-filter-chip ${s === status ? "chip-active" : ""}" data-status="${s}" aria-pressed="${s === status}">${t(STATUS_LABEL[s])} <span class="pu-count">${counts[s]}</span></button>`
    ).join("");
    root.querySelectorAll("[data-status]").forEach((b) =>
      b.addEventListener("click", () => {
        status = b.dataset.status;
        paint();
      })
    );
    // what is ordered and on the way (owner 2026-12-10: the page says it first): how many, the money, the nearest arrival; a tap filters
    const coming = statusBase.filter(isComing);
    const nextDay = coming.map((r) => r.expected_date).filter(Boolean).sort()[0];
    root.querySelector("#pu-coming").innerHTML =
      coming.length && status !== "coming"
        ? `<button type="button" class="pu-coming-strip" id="pu-coming-open"><span class="badge badge-info">${t("pu_status_coming")} · ${coming.length}</span><strong>${usd0(coming.reduce((a, r) => a + (Number(r.usd) || 0), 0))}</strong>${nextDay ? `<span class="muted">${escapeHtml(t("pu_coming_next").replace("{date}", formatDateDMY(nextDay)))}</span>` : ""}</button>`
        : "";
    root.querySelector("#pu-coming-open")?.addEventListener("click", () => {
      status = "coming";
      paint();
    });
    // KPI cards of what is shown; a purchase still coming is not bought stock yet (P5), unless "Coming" itself is the filter
    const bought = status === "coming" ? shown : shown.filter((r) => !isComing(r));
    const sum = (k) => bought.reduce((a, r) => a + (Number(r[k]) || 0), 0);
    const usdTotal = sum("usd");
    const litersTotal = sum("liters");
    // per litre: only the dollars of lines that have litres (owner, 2026-11-20: a stand or a filter is not oil)
    const liquidTotal = bought.reduce((a, r) => a + (Number(r.liquid_usd ?? r.usd) || 0), 0);
    root.querySelector("#pu-kpis").innerHTML = bought.length
      ? [
          [t("pu_kpi_invoices"), groupDigits(bought.length), ""],
          [t("pu_kpi_liters"), liters(litersTotal), ""],
          [t("pu_kpi_usd"), usd0(usdTotal), formatAmd(sum("amd"))],
          [t("pu_kpi_per_l"), litersTotal > 0 ? usd(liquidTotal / litersTotal) : "—", ""],
        ]
          .map(([label, value, sub]) => `<div class="pu-kpi"><span class="pu-kpi-label">${label}</span><strong class="pu-kpi-value">${value}</strong>${sub ? `<span class="pu-kpi-sub muted">${sub}</span>` : ""}</div>`)
          .join("")
      : "";
    // supplier cards: share of the spend; a tap filters by that supplier (a second tap clears it)
    const groups = bySupplier(status === "coming" ? base : base.filter((r) => !isComing(r)));
    const topUsd = groups.reduce((a, g) => a + g.usd, 0) || 1;
    root.querySelector("#pu-suppliers").innerHTML =
      groups.length > 1 || supplier
        ? groups
            .map(
              (g) => `<button type="button" class="pu-supplier ${g.key === supplier ? "pu-supplier-active" : ""}" data-supplier="${escapeHtml(g.key)}" aria-pressed="${g.key === supplier}">
                <span class="pu-supplier-name">${supplierHtml(g.name, g.goods_from)}</span>
                <span class="pu-supplier-usd">${usd0(g.usd)}</span>
                <span class="pu-supplier-bar" aria-hidden="true"><i style="width:${Math.max(3, Math.round((g.usd / topUsd) * 100))}%"></i></span>
                <span class="pu-supplier-meta muted">${Math.round((g.usd / topUsd) * 100)}% · ${liters(g.liters)}${g.liters > 0 ? ` · ${usd(g.liquid / g.liters)}/L` : ""}</span>
                ${scoreLine(scoreOf(g.realKey))}
              </button>`
            )
            .join("")
        : "";
    const picked = supplier ? groups.find((g) => g.key === supplier) : null;
    const panel = root.querySelector("#pu-scorecard");
    panel.innerHTML = picked ? scorePanel(picked) : "";
    panel.querySelector("[data-sc-setting]")?.addEventListener("click", toLeadSetting);
    panel.querySelector("#pu-sc-open")?.addEventListener("click", () =>
      openScorecardSheet({ key: picked.realKey, name: picked.real, via: scoreOf(picked.realKey)?.via ?? [], data: scorecard, onSetting: toLeadSetting })
    );
    root.querySelectorAll("[data-supplier]").forEach((b) =>
      b.addEventListener("click", () => {
        supplier = supplier === b.dataset.supplier ? "" : b.dataset.supplier;
        paint();
      })
    );
    if (!shown.length) {
      const anyRows = rows.length > 0;
      listEl.innerHTML = `<div class="empty-state pu-empty"><p>${t(anyRows ? "pu_none_search" : "pu_none")}</p>${!anyRows && period !== "all" ? `<button type="button" class="btn" id="pu-all-time">${t("pu_show_all")}</button>` : ""}</div>`;
      listEl.querySelector("#pu-all-time")?.addEventListener("click", () => root.querySelector('[data-period="all"]').click());
      return;
    }
    // grouped by month, newest first, each month with its USD total
    const months = new Map();
    for (const r of shown) {
      const k = r.invoice_date.slice(0, 7);
      if (!months.has(k)) months.set(k, []);
      months.get(k).push(r);
    }
    listEl.innerHTML = [...months.entries()]
      .map(
        ([k, list]) => `
      <div class="pu-month"><strong>${escapeHtml(monthTitle(`${k}-01`))}</strong><span>${list.length} · ${usd(list.reduce((a, r) => a + r.usd, 0))}</span></div>
      <div class="card pu-group">${list
        .map(
          (r) => `<button type="button" class="pu-row" data-idx="${shown.indexOf(r)}">
            <span class="pu-row-main"><strong>${supplierHtml(r.supplier, r.goods_from)}</strong><span class="muted">${escapeHtml(formatDateDMY(r.invoice_date))} · ${noOf(r.invoice_no)} · ${liters(r.liters)}</span>${flowBadges(r) ? `<span class="pu-flow">${flowBadges(r)}</span>` : ""}</span>
            <span class="pu-row-cols">
              <span class="pu-col-date">${escapeHtml(formatDateDMY(r.invoice_date))}</span>
              <span class="pu-col-no">${noOf(r.invoice_no)}</span>
              <span class="pu-col-liters">${liters(r.liters)}</span>
              <span class="pu-col-perl">${r.liters > 0 ? `${usd((r.liquid_usd ?? r.usd) / r.liters)}/L` : "—"}</span>
              <span class="pu-col-amd muted">${formatAmd(r.amd)}</span>
            </span>
            <span class="pu-row-side"><strong>${usd(r.usd)}</strong>${statusBadge(r)}</span>
          </button>`
        )
        .join("")}</div>`
      )
      .join("");
    listEl.querySelectorAll("[data-idx]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const row = shown[Number(btn.dataset.idx)]; // by position: an invoice number may hold any character
        openPurchaseSheet({ id: row.id, invoiceNo: row.invoice_no, date: row.invoice_date, row }, { onSaved: load, rows, openInvoice });
      })
    );
  }

  // the open supplier price changes (owner 2026-12-10): one button above the list, a tap opens them all; a notification opens it by link
  // (#/purchases?prices=<invoice id> or ?prices=open), once
  const pricesLink = new URLSearchParams(location.hash.split("?")[1] ?? "").get("prices");
  // the screen can be drawn twice while the app starts: the link is kept until its sheet is closed, and a drawing that finds no sheet
  // open opens it again (the address loses the link at once, so a reload or Back does not repeat it)
  if (pricesLink) {
    pendingPricesLink = pricesLink;
    history.replaceState(history.state, "", "#/purchases");
  }
  const openLink = new URLSearchParams(location.hash.split("?")[1] ?? "").get("open");
  if (openLink && /^\d{1,9}$/.test(openLink)) {
    pendingOpenLink = Number(openLink);
    history.replaceState(history.state, "", "#/purchases");
  }
  function openLinkedPurchase() {
    if (!pendingOpenLink || !root.isConnected || document.querySelector(".pu-sheet")) return;
    const id = pendingOpenLink;
    pendingOpenLink = null;
    openInvoice(id);
  }
  // opened once the list has loaded (the start-up drawings are over by then; each of them removes open sheets)
  function openLinkedPrices() {
    if (!pendingPricesLink || !root.isConnected || document.querySelector(".ppc-sheet")) return;
    openPriceAlertsSheet({
      invoiceId: /^\d+$/.test(pendingPricesLink) ? Number(pendingPricesLink) : null,
      onChanged: () => load(),
      onClose: () => {
        pendingPricesLink = null;
      },
    });
  }
  function paintPrices(open) {
    const el = root.querySelector("#pu-prices");
    el.innerHTML = open?.length
      ? `<div class="pu-prices-row"><button type="button" class="btn btn-block pu-prices-btn" id="pu-prices-open"><span class="pu-prices-arrow" aria-hidden="true">↕</span><span>${t("ppc_title")}</span><span class="pu-count">${open.length}</span></button></div>`
      : "";
    el.querySelector("#pu-prices-open")?.addEventListener("click", () => openPriceAlertsSheet({ onChanged: () => load() }));
  }

  // products whose box weight cannot be right: their cost is wrong until it is corrected (views/purchases/packWeights.js)
  async function paintWeights() {
    const el = root.querySelector("#pu-weights");
    if (!canManageProducts(state.user.role) || !el) return;
    const n = await api.listPackWeights().then((r) => r.products.length).catch(() => 0);
    el.innerHTML = n ? `<div class="pu-prices-row"><button type="button" class="btn btn-block pu-prices-btn" id="pu-weights-open"><span class="pu-prices-arrow" aria-hidden="true">⚠</span><span>${escapeHtml(t("pw_title"))}</span><span class="pu-count">${n}</span></button></div>` : "";
    el.querySelector("#pu-weights-open")?.addEventListener("click", () => openPackWeightsSheet({ onChanged: () => load() }));
  }

  async function load() {
    paintWeights();
    listEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    try {
      const [list, st, open, dr] = await Promise.all([
        api.listPurchases({ from: periodFrom(period) }),
        api.getPurchasesStatus().catch(() => null),
        api.listPriceAlerts().catch(() => null),
        api.listSuggestionDrafts().then((r) => r.drafts ?? []).catch(() => null),
      ]);
      if (dr) {
        drafts = dr;
        paintDraftsCount();
      }
      // the period nobody chose yet holds nothing: the page opens on every period instead of an empty screen (owner 2026-12-10)
      if (!list.length && !periodChosen && period !== "all") {
        periodChosen = true;
        return root.querySelector('[data-period="all"]').click();
      }
      rows = list;
      excel = st;
      if (st) excelStopped = Boolean(st.excel_stopped);
      paintPrices(open);
      paintExcel();
      paint();
      openLinkedPrices();
      openLinkedPurchase();
      // the scorecard follows (12 months, whatever the period): fetched once per screen, the list never waits for it
      if (!scorecardAsked) {
        scorecardAsked = true;
        api
          .getSupplierScorecard()
          .then((sc) => {
            scorecard = sc ?? null;
            if (root.isConnected) paint();
          })
          .catch(() => {
            scorecardAsked = false;
          });
      }
    } catch (err) {
      listEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }
  refreshOnPull(root.firstElementChild, load);
  load();
}

// ---- the paper of an invoice and its history (owner plan P3, 2026-11-20) -------------------------------------------------------------
const fileUrl = (f) => `/api/purchases/files/${f.id}`;
function filesHtml(files = []) {
  const items = files
    .map((f) => {
      const isPdf = f.mime === "application/pdf";
      const name = f.original_name || (isPdf ? "PDF" : t("pu_file_photo"));
      return `<div class="pu-file">
          <a class="pu-file-open" href="${fileUrl(f)}" target="_blank" rel="noopener">${isPdf ? `<span class="pu-file-pdf" aria-hidden="true">PDF</span>` : `<img src="${fileUrl(f)}" alt="" loading="lazy" />`}<span class="pu-file-name">${escapeHtml(name)}</span></a>
          <button type="button" class="icon-btn icon-btn-danger" data-file-del="${f.id}" aria-label="${escapeHtml(`${t("pu_file_delete")}: ${name}`)}">${icons.trash}</button>
        </div>`;
    })
    .join("");
  return `<h3 class="section-title section-title-tight">${t("pu_files")}</h3>
    <div class="pu-file-list">${items || `<p class="muted pu-files-none">${t("pu_files_none")}</p>`}</div>
    <label class="btn pu-file-add"><input type="file" accept="image/*,application/pdf" multiple hidden data-file-input />${icons.plus}<span>${t("pu_file_add")}</span></label>
    <p class="form-error" data-file-err hidden></p>`;
}
function wireFiles(sheet, app, onChanged) {
  const box = sheet.querySelector("#pu-files");
  const err = (text) => {
    const el = box.querySelector("[data-file-err]");
    el.textContent = text || "";
    el.hidden = !text;
  };
  const repaint = (files, log) => {
    app.files = files;
    box.innerHTML = filesHtml(files);
    if (log) {
      app.log = log;
      const list = sheet.querySelector(".pu-log ol");
      if (list) list.innerHTML = log.map(logItemHtml).join("");
    }
    wire();
  };
  function wire() {
    box.querySelector("[data-file-input]").addEventListener("change", async (e) => {
      const files = [...(e.target.files ?? [])];
      if (!files.length) return;
      err("");
      box.querySelector(".pu-file-add").classList.add("is-busy");
      try {
        const updated = await api.addPurchaseFiles(app.id, files);
        repaint(updated.files ?? [], updated.log);
        onChanged?.();
      } catch (ex) {
        err(navigator.onLine === false ? t("pu_file_offline") : ex.message);
        box.querySelector(".pu-file-add")?.classList.remove("is-busy");
        e.target.value = ""; // the same file can be picked again
      }
    });
    box.querySelectorAll("[data-file-del]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        // one tap arms, the second deletes (no confirm dialogs in this app)
        if (!btn.dataset.armed) {
          btn.dataset.armed = "1";
          btn.classList.add("is-armed");
          setTimeout(() => {
            delete btn.dataset.armed;
            btn.classList.remove("is-armed");
          }, 3000);
          return;
        }
        try {
          await api.deletePurchaseFile(Number(btn.dataset.fileDel));
          repaint(app.files.filter((f) => f.id !== Number(btn.dataset.fileDel)));
          onChanged?.();
        } catch (ex) {
          err(navigator.onLine === false ? t("pu_file_offline") : ex.message);
        }
      })
    );
  }
  wire();
}
// the history of an invoice, folded (an empty holder when there is none yet, so a first entry has a place)
const logHtml = (log = []) =>
  log.length
    ? `<details class="pu-log" data-pu-log><summary>${t("pu_history")} <span class="muted">(${log.length})</span></summary><ol>${log.map(logItemHtml).join("")}</ol></details>`
    : `<div data-pu-log hidden></div>`;
// one entry of the history: when, who, what (the totals before -> after of an edit; the fields that changed)
function logItemHtml(g) {
  const when = new Date(g.at);
  const two = (n) => String(n).padStart(2, "0");
  const stamp = `${two(when.getDate())}-${two(when.getMonth() + 1)}-${when.getFullYear()} ${two(when.getHours())}:${two(when.getMinutes())}`;
  const d = g.details ?? {};
  const bits = [];
  if (g.action === "update") {
    // a status reads as its name (Ordered, On the way, Arrived), not its code
    const val = (k, v) => (v === null || v === undefined || v === "" ? "—" : k === "status" ? t(`pu_flow_${v}`) : k === "expected_date" ? formatDateDMY(v) : String(v));
    for (const [k, [a, b]] of Object.entries(d.fields ?? {})) bits.push(`${t(`pu_log_field_${k}`)}: ${escapeHtml(val(k, a))} → ${escapeHtml(val(k, b))}`);
    if (d.before && d.after && (d.before.usd !== d.after.usd || d.before.packs !== d.after.packs || d.before.lines !== d.after.lines)) {
      bits.push(`${usd(d.before.usd)} → ${usd(d.after.usd)} · ${groupDigits(d.before.packs)} → ${groupDigits(d.after.packs)} ${t("pu_total_packs").toLowerCase()}`);
    }
  } else if (g.action === "create" && d.after) bits.push(`${usd(d.after.usd)} · ${groupDigits(d.after.packs)} ${t("pu_total_packs").toLowerCase()}`);
  else if ((g.action === "file_add" || g.action === "file_delete") && d.files?.length) bits.push(d.files.filter(Boolean).map(escapeHtml).join(", "));
  else if (g.action.startsWith("cost_")) bits.push(...costLogBits(g));
  else if (g.action === "receive") {
    for (const x of d.differences ?? []) bits.push(`${escapeHtml(x.product)}: ${groupDigits(x.received)} / ${groupDigits(x.invoiced)}`);
    if (d.note) bits.push(escapeHtml(d.note));
  }
  // line weights typed, cleared or scaled to a new quantity (plan step C1)
  for (const w of d.weights ?? []) bits.push(`${escapeHtml(w.product)}: ${t("pu_log_field_weight")} ${w.before === null ? "—" : groupDigits(w.before)} → ${w.after === null ? "—" : groupDigits(w.after)}`);
  return `<li><span class="muted">${escapeHtml(stamp)} · ${escapeHtml(g.user_name || "—")}</span> <strong>${t(`pu_log_${g.action}`)}</strong>${bits.length ? `<br /><span class="pu-log-what">${bits.join(" · ")}</span>` : ""}</li>`;
}

// An Excel invoice's lines for the form: a line whose product the app knows is that product; the others come by their own name, brand and
// litres (they used to be dropped without a word, so the copy's total was smaller than the paper's).
function excelToFormLines(excel) {
  return (excel ?? []).map((l) =>
    l.product_id
      ? { product_id: l.product_id, product_name: l.app_product_name, qty: l.qty, cost_usd: l.cost_usd }
      : { product_id: null, product_name: [l.brand, l.product_name || l.erp_product_id].filter(Boolean).join(" "), brand: l.brand ?? null, size_l: l.size_l ?? null, qty: l.qty, cost_usd: l.cost_usd }
  );
}

// One invoice: the app lines beside the Excel lines. An app invoice can be edited (and deleted by admin / CEO); an Excel-only one copied in.
async function openPurchaseSheet({ id, invoiceNo, date, row }, { onSaved, rows = [], openInvoice }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet pu-sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  const sheet = overlay.querySelector(".sheet");
  try {
    // the invoice's supplier price changes come along (owner 2026-12-10); a failure there never blocks the invoice
    const alertsAsked = (id ? api.listPriceAlerts({ invoice_id: id }) : invoiceNo && date ? api.listPriceAlerts({ invoice_no: invoiceNo, date }) : Promise.resolve([])).catch(() => []);
    const app = id ? await api.getPurchase(id) : null;
    const excel = app ? app.excel_lines : await api.getExcelPurchase(invoiceNo, date, row?.supplier ?? "");
    const priceAlerts = await alertsAsked;
    const sumOf = (lines) => lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.cost_usd) || 0), 0);
    const litersOf = (lines) => lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.size_l) || 0), 0);
    // the count on arrival (P5): a line whose pieces received differ from the invoice says so, in red
    const recvDiff = (l) => l.received_qty !== null && l.received_qty !== undefined && Math.abs(Number(l.received_qty) - Number(l.qty)) > 0.0005;
    const lineRow = (l, side) => `<div class="pu-line${side === "app" && recvDiff(l) ? " pu-line-diff" : ""}">
        <span class="pu-line-name">${escapeHtml(l.app_product_name || l.product_name || l.erp_product_id || "")}${l.size_l ? ` <span class="muted">· ${groupDigits(l.size_l)} L</span>` : ""}${side === "excel" && !l.product_id && !app ? ` <span class="muted">(${t("pu_unknown_product")})</span>` : ""}${side === "app" && recvDiff(l) ? ` <span class="pu-recv-diff">${t("pu_received")} ${groupDigits(l.received_qty)}</span>` : ""}</span>
        <span class="pu-line-qty">${groupDigits(l.qty)} × ${usd(l.cost_usd)}</span>
        <span class="pu-line-sum">${usd((Number(l.qty) || 0) * (Number(l.cost_usd) || 0))}</span>
      </div>`;
    // by brand in the price-list order, each brand's products in the catalogue order, the brand's packs, litres and dollars on its row
    // (owner plan P2, 2026-11-20)
    const grouped = (lines, side) => {
      const byBrand = groupByName(lines, (l) => l.brand, "—"); // "Castrol" and "CASTROL" are one brand row (owner, 2026-12-11)
      const known = sortedBrands([...byBrand.keys()].filter((b) => b !== "—").map((brand) => ({ brand })));
      const order = byBrand.has("—") ? [...known, "—"] : known;
      // the product line (Edge, Magnatec, GTX...) is a word of the name: these lines carry no family of their own
      const familyOf = (name) => FAMILY_PRIORITY.find((f) => String(name ?? "").toLowerCase().split(/\s+/).includes(f.toLowerCase())) ?? "";
      const asProduct = (l) => ({ name: l.app_product_name || l.product_name || "", brand: l.brand || "", family: familyOf(l.app_product_name || l.product_name), unit: l.size_l ? `${l.size_l}L` : "" });
      return order
        .map((brand) => {
          const list = byBrand.get(brand).slice().sort((a, b) => compareProducts(asProduct(a), asProduct(b)));
          const packs = list.reduce((a, l) => a + (Number(l.qty) || 0), 0);
          const l = litersOf(list);
          return `<div class="pu-line pu-line-brand"><span>${escapeHtml(brand)} <span class="muted">· ${groupDigits(packs)} ${t("pu_total_packs").toLowerCase()}${l > 0 ? ` · ${liters(l)}` : ""}</span></span><span></span><span>${usd(sumOf(list))}</span></div>${list.map((x) => lineRow(x, side)).join("")}`;
        })
        .join("");
    };
    const block = (title, lines, side) =>
      lines?.length
        ? `<h3 class="section-title section-title-tight">${title}</h3><div class="card pu-lines">${grouped(lines, side)}
            <div class="pu-line pu-line-total"><span>${t("total")} · ${groupDigits(lines.reduce((a, l) => a + (Number(l.qty) || 0), 0))} ${t("pu_total_packs").toLowerCase()}${litersOf(lines) > 0 ? ` · ${liters(litersOf(lines))}` : ""}</span><span></span><span>${usd(sumOf(lines))}</span></div></div>`
        : "";
    const head = app ?? { supplier: row?.supplier, invoice_no: invoiceNo, invoice_date: date };
    const canDelete = app && canDeletePurchases(state.user.role);
    // the Excel's own notes of this invoice ("Total: 8441.08$ Paid: 8441.08$"): shown once each
    const notes = [...new Set((excel ?? []).map((l) => l.info).filter(Boolean))];
    const rate = app?.usd_rate;
    sheet.innerHTML = `
      <button type="button" class="icon-btn sheet-close-x" data-close aria-label="${t("close")}">${icons.close}</button>
      <h2>${supplierHtml(head.supplier, head.goods_from ?? row?.goods_from)}</h2>
      <p class="muted">${noOf(head.invoice_no)} · ${escapeHtml(formatDateDMY(head.invoice_date))}${app ? `${app.usd_rate ? ` · ${t("pu_rate")} ${groupDigits(app.usd_rate)}` : ""}${app.created_by_name ? ` · ${t("pu_by")} ${escapeHtml(app.created_by_name)}` : ""}` : ""}</p>
      ${row ? `<p class="pu-sheet-status">${statusBadge(row)}${flowBadges(app ? { ...row, flow: app.status, expected_date: app.expected_date, paper_missing: !app.invoice_no || !app.usd_rate, has_difference: app.lines.some(recvDiff) } : row)}${rate ? ` <span class="muted">${formatAmd(Math.round(sumOf(app.lines) * rate))} · ${liters(litersOf(app.lines))}</span>` : ""}</p>` : ""}
      ${app?.arrived_at && app.lines.some((l) => l.received_qty !== null) ? `<p class="muted pu-arrived">${t("pu_received_by")}: ${escapeHtml(formatDateDMY(new Date(app.arrived_at).toLocaleDateString("sv-SE", { timeZone: "Asia/Yerevan" })))}${app.arrived_by_name ? ` · ${escapeHtml(app.arrived_by_name)}` : ""}${app.arrival_note ? ` · ${escapeHtml(app.arrival_note)}` : ""}</p>` : ""}
      ${app?.note ? `<p class="muted">${escapeHtml(app.note)}</p>` : ""}
      ${priceAlerts.length ? `<section class="ppc-section" id="pu-price-alerts"><h3 class="section-title section-title-tight ppc-title">${t("ppc_title")}<button type="button" class="settings-hint-icon" data-ppc-hint aria-label="${t("more_info")}">!</button></h3>${priceAlertsHtml(priceAlerts)}</section>` : ""}
      ${notes.length ? `<p class="pu-excel-notes"><span class="muted">${t("pu_excel_notes")}:</span> ${notes.map(escapeHtml).join(" · ")}</p>` : ""}
      ${block(t("pu_app_side"), app?.lines, "app")}
      ${block(t("pu_excel_side"), excel, "excel")}
      ${app && showsExtraCosts() ? extraCostsHtml() : ""}
      ${app ? `<section class="pu-files" id="pu-files">${filesHtml(app.files)}</section>` : ""}
      ${app ? logHtml(app.log) : ""}
      <p class="form-error" id="pu-sheet-error" hidden></p>
      <div class="sheet-actions sheet-actions-floating">
        ${canDelete ? `<button type="button" class="btn btn-danger" id="pu-del">${t("pu_delete")}</button>` : ""}
        <button type="button" class="btn" id="pu-repeat">${t("pu_repeat")}</button>
        ${app && app.status !== "arrived" && canReceivePurchases(state.user.role) ? `<button type="button" class="btn" id="pu-receive">${t("pu_receive")}</button>` : ""}
        ${app ? `<button type="button" class="btn" id="pu-edit">${t("pu_edit")}</button>` : `<button type="button" class="btn btn-primary" id="pu-copy">${t("pu_copy_from_excel")}</button>`}
      </div>`;
    sheet.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
    if (app) wireFiles(sheet, app, onSaved);
    // the extra costs and the landed cost per piece (plan step C1); a saved cost shows in the history at once
    const costsEl = sheet.querySelector("#pu-costs");
    if (costsEl) {
      wireExtraCosts(costsEl, app, {
        // the warning's "Type their weight": the form, at the first line with no weight (the weight field is the form's, 1.682.0)
        onTypeWeights: () => {
          close();
          openPurchaseForm(app, { onSaved, rows, openInvoice, focusWeight: true });
        },
        onChanged: async () => {
          const fresh = await api.getPurchase(app.id).catch(() => null);
          if (!fresh) return;
          app.log = fresh.log;
          const holder = sheet.querySelector("[data-pu-log]");
          if (holder) holder.outerHTML = logHtml(app.log);
        },
      });
    }
    const alertsEl = sheet.querySelector("#pu-price-alerts");
    if (alertsEl) {
      // a corrected weight changes the figures: the sheet is drawn again
      wirePriceAlerts(alertsEl, priceAlerts, () => onSaved?.(), () => {
        onSaved?.();
        close();
        openPurchaseSheet({ id, invoiceNo, date, row }, { onSaved, rows, openInvoice });
      });
      alertsEl.querySelector("[data-ppc-hint]").addEventListener("click", priceAlertsHint);
    }
    sheet.querySelector("#pu-receive")?.addEventListener("click", () => {
      close();
      openReceiveSheet(app, { onDone: () => onSaved?.() });
    });
    sheet.querySelector("#pu-edit")?.addEventListener("click", () => {
      close();
      openPurchaseForm(app, { onSaved, rows, openInvoice });
    });
    // Repeat (owner, 2026-11-07): a new invoice with the same supplier, products, packs and prices; today's date, a new number to type
    sheet.querySelector("#pu-repeat").addEventListener("click", () => {
      close();
      const from = app ? app.lines : excelToFormLines(excel);
      openPurchaseForm({ supplier: head.supplier ?? "", usd_rate: app?.usd_rate, lines: from }, { onSaved, rows, openInvoice });
    });
    sheet.querySelector("#pu-copy")?.addEventListener("click", () => {
      close();
      // the Excel invoice as a filled form: supplier, number, date, and every line whose product the app knows
      openPurchaseForm(
        { invoice_no: invoiceNo, invoice_date: date, supplier: excel[0]?.supplier ?? row?.supplier ?? "", lines: excelToFormLines(excel) },
        { onSaved, rows, openInvoice }
      );
    });
    sheet.querySelector("#pu-del")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      // one tap arms, the second deletes (no confirm dialogs in this app)
      if (!btn.dataset.armed) {
        btn.dataset.armed = "1";
        btn.textContent = `${t("pu_delete")}?`;
        // extra costs paid from Cashflow rows (C6): the rows stay in Cashflow, unlinked -- said before the second tap
        const paid = await api.getPurchaseLandedPreview(app.id).then((p) => (p.costs ?? []).filter((c) => c.cash_entry_id).length).catch(() => 0);
        let note = null;
        if (paid && btn.dataset.armed) {
          note = document.createElement("p");
          note.className = "muted pu-del-note";
          note.setAttribute("role", "status");
          note.textContent = t("pu_delete_cash_links").replace("{n}", paid);
          btn.parentElement.classList.add("pu-del-armed");
          btn.parentElement.prepend(note);
        }
        setTimeout(() => {
          delete btn.dataset.armed;
          btn.textContent = t("pu_delete");
          note?.remove();
          btn.parentElement?.classList.remove("pu-del-armed");
        }, note ? 6000 : 3000);
        return;
      }
      try {
        await api.deletePurchase(app.id);
        close();
        showToast(t("pu_deleted"));
        onSaved?.();
      } catch (err) {
        const el = sheet.querySelector("#pu-sheet-error");
        el.textContent = err.message;
        el.hidden = false;
      }
    });
  } catch (err) {
    sheet.innerHTML = `<button type="button" class="icon-btn sheet-close-x" aria-label="${t("close")}">${icons.close}</button><p class="form-error">${escapeHtml(err.message)}</p>`;
    sheet.querySelector(".sheet-close-x").addEventListener("click", close);
  }
}

// The supplier chooser of New purchase: every supplier we buy from (as Smart suggestions group them: a transporter's goods under the real
// supplier), with how many products it sells us; and the empty form.
function openSupplierChooser({ onPick, onEmpty }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet pn-choose-sheet" role="dialog" aria-modal="true" aria-labelledby="pn-choose-title">
      <button type="button" class="icon-btn sheet-close-x" data-action="close-sheet" aria-label="${t("close")}">${icons.close}</button>
      <h2 id="pn-choose-title">${t("pn_choose")}</h2>
      <p class="muted">${t("pn_choose_hint")}</p>
      <div class="pn-suppliers" id="pn-suppliers"><p class="loading-state" role="status">${t("loading")}</p></div>
      <button type="button" class="btn btn-block" id="pn-empty">${t("pn_empty_form")}</button>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelectorAll('[data-action="close-sheet"]').forEach((b) => b.addEventListener("click", close));
  overlay.querySelector("#pn-empty").addEventListener("click", () => {
    close();
    onEmpty();
  });
  const list = overlay.querySelector("#pn-suppliers");
  api
    .getPurchaseSuggestions({ all: true })
    .then((data) => {
      if (!overlay.isConnected) return;
      const groups = (data.suppliers ?? []).filter((g) => g.supplier);
      list.innerHTML = groups.length
        ? groups
            .map(
              (g) => `<button type="button" class="pn-supplier" data-pick="${escapeHtml(g.supplier)}">
                <strong>${escapeHtml(g.supplier)}</strong>
                <span class="muted">${escapeHtml([t("pn_products").replace("{n}", g.lines.length), ...(g.via?.length ? [t("ps_via").replace("{names}", g.via.join(", "))] : [])].join(" · "))}</span>
              </button>`
            )
            .join("")
        : `<p class="empty-state">${t("pn_none")}</p>`;
    })
    .catch((err) => {
      if (overlay.isConnected) list.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    });
  list.addEventListener("click", (e) => {
    const b = e.target.closest("[data-pick]");
    if (!b) return;
    close();
    onPick(b.dataset.pick);
  });
}
