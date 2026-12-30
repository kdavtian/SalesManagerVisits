import { api, isNoSignal } from "../api.js";
import { escapeHtml, formatAmd, formatDateTime, activateDialog, channelDisplayLabel, customerNameLinkHtml, activateCustomerNameLinks, leaveSheetTo, labelColon, formatDateDMY, compressImage, showToast, noCustomersFoundText, bindAmdInput } from "../util.js";
import { openSignaturePad, ensureOwnSignature, clearPendingOwnSignature } from "../signaturePad.js";
import { customerSignStatement } from "../signStatement.js";
import { enqueuePayment, paymentForm, fileBytes, isRefusedMoney, keepRefused } from "../offlineQueue.js";

// the same camera as the check-in's photo buttons (checkin.js)
const CAMERA_ICON = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <path d="M4 8a2 2 0 0 1 2-2h1.5l1-1.5h7l1 1.5H18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>
  <circle cx="12" cy="13" r="3.5"/>
</svg>`;
import { deskHeadHtml, wireDeskHead, paintDeskHead } from "../deskTable.js";
import { periodDates, periodKeyLabel } from "../periodButtons.js";
import { hasText, t } from "../i18n.js";
import { state } from "../state.js";
import { CASH_PLACES } from "../shared/cashPlace.js";
import { cashPlaceChipHtml, cashPlaceText, lateNoteText, withName } from "../cashPlaceChip.js";
import { canRecordPayments, canReviewPayments, correctsCashHandoffs, canSubmitPaymentsForOthers, seesAllPayments, canDeletePayments, validHandoffRecipientRoles } from "../shared/roles.js";
import { cashRowHtml } from "../cashRow.js";
import { moneyTabsHtml, setMoneyCount, wireMoneyTabs } from "../moneyPages.js";
import { loadCashTurn } from "../cashTurn.js";
import { paintCached, showWhenReady } from "../firstPaint.js";
import { openRecordMany, openUnrecord, recordBadgeHtml, recordErrorText, recordOne } from "../paymentRecordSheet.js";
import { loadWithCache } from "../listCache.js";
import { openPaymentFilter } from "./payments/filterSheet.js";
import { nativeDate } from "../nativeDate.js";
import { icons } from "../icons.js";
import { installClearButton, installInlineClearButton } from "../searchBar.js";
import { openHandoverSheet, groupByDay, sumAmd } from "../handoverSheet.js";
import { personName } from "../peopleNames.js";


const STATUS_META = {
  pending: { key: "payment_status_pending", cls: "badge-warning" },
  approved: { key: "payment_status_approved", cls: "badge-success" },
  rejected: { key: "payment_status_rejected", cls: "badge-danger" },
};

// Where the cash is = the cards on top (owner, 2026-12-27: only people and the office); these narrow the list by time, by what is not in Cashflow yet, or show
// the refused ones, which nobody holds.
const QUICK_FILTERS = ["", "today", "this_month", "unrecorded", "rejected"];
const QUICK_FILTER_KEY = {
  "": "filter_all",
  today: "filter_today",
  this_month: "filter_this_month",
  unrecorded: "rec_no",
  rejected: "filter_rejected",
};
// asked by a link only ("waiting" = "Not in Cashflow", plan X5a: waiting for approval or held on "Check with Cashflow", Home's tile)
const QUICK_STATUS_KEY = { pending: "filter_pending", approved: "filter_approved", waiting: "filter_waiting_cashflow", excel_missing: "filter_excel_missing" };
const clockOf = (iso) => {
  const d = new Date(iso);
  // added with a date only ("+"): kept as midnight UTC, which is no time anybody chose
  return Number.isNaN(d.getTime()) || d.getTime() % 86400000 === 0 ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// A drill-down link from the Payments report (see reports.js's
// renderPaymentsReport/drillLink) carries the report's *period* select
// alongside status -- e.g. "#/payments?period=today&status=pending" for
// its "4 pending" KPI card. Before this, that period was silently
// dropped: the page would show every pending payment ever, not just
// today's 4. period_label/PERIOD_TO_PARAMS mirror the same period values
// (and the same date math) reports.js's own periodBounds() uses server-
// side, so a drilled-in list matches the count that was tapped exactly.
const PERIOD_KEYS = ["today", "yesterday", "week", "last_week", "month", "last_month", "quarter", "last_quarter", "year", "last_year"];

function periodFilterParams(period) {
  // Browser-local calendar day (reps are in Yerevan), same windows as the server's reports.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return periodDates(period, today) ?? {}; // "all" (or anything unrecognized): no date constraint
}


// YYYY-MM-DD in Yerevan time (UTC+4 all year): the day the server counts the payment in. toISOString() alone gave YESTERDAY's date between
// midnight and 04:00, so "Today" and the default payment date were a day behind in the early hours.
function formatDateInput(date) {
  const d = date instanceof Date ? date : new Date(date);
  return new Date(d.getTime() + 4 * 3600 * 1000).toISOString().slice(0, 10);
}

// Two taps, no browser pop-up (owner: no "are you sure?" dialogs): the first tap turns the button into "Confirm?", the second does it.
function armedTap(btn, go) {
  if (btn.dataset.armed === "1") {
    clearTimeout(btn._armTimer);
    btn.dataset.armed = "";
    return go();
  }
  btn.dataset.armed = "1";
  const label = btn.textContent;
  btn.textContent = t("pay_tap_confirm");
  btn._armTimer = setTimeout(() => {
    btn.dataset.armed = "";
    btn.textContent = label;
  }, 4000);
}

// Where the cash is now: ONE mark (owner, 2026-11-23), from the server's cash_place. It replaces the "awaiting approval / approved" badge
// and the "From ERP" badge (the Excel has its own mark next to it). An older server sends no cash_place: the old status badge then.
function placeBadgeHtml(p) {
  if (p.cash_place) return cashPlaceChipHtml(p.cash_place, { extraClass: "payment-status-badge" });
  const meta = STATUS_META[p.status] ?? STATUS_META.pending;
  return `<span class="badge payment-status-badge ${meta.cls}">${t(meta.key)}</span>`;
}

// A payment collected at a visit that the customer neither signed nor confirmed on a photographed slip (owner, 2026-10-27).
// Dated several days before it was entered (owner, 2026-11-05: look at payments dated far back): a flag, never a block.
const BACKDATED_FROM_DAYS = 3;
function backdatedBadgeHtml(p) {
  return p.days_back >= BACKDATED_FROM_DAYS ? ` <span class="badge badge-warning">${t("pay_backdated").replace("{n}", p.days_back)}</span>` : "";
}

// The customer is not the collector's now (server money/lateMoney.js); the payment's sheet and its request card say whose it is.
function lateBadgeHtml(p) {
  return p.late ? ` <span class="badge badge-warning">${t("pay_late")}</span>` : "";
}

function confirmationBadgeHtml(p) {
  return p.customer_confirmation === "none" ? ` <span class="badge badge-warning">${t("pay_conf_none")}</span>` : "";
}
const CONFIRMATIONS = ["signed", "photo", "none"];

function notifyPaymentsChanged() {
  window.dispatchEvent(new Event("payments-changed"));
}

// Plain (not async) so app.js keeps the returned cleanup and its onRestore refreshes the list when this screen comes back from the Back cache.
export function renderPayments(root, navigate, focusPaymentId, initialQuery) {
  // A payment-detail sheet is appended to document.body, not to `root`, so
  // it survives a normal view re-render -- and this view can be re-entered
  // via a hash change alone (e.g. tapping a payment push notification while
  // a *different* payment's detail sheet is already open, since both are
  // just `#/payments/:id`). Without this, that leaves two stacked overlays
  // instead of replacing one.
  document.querySelectorAll(".sheet-overlay").forEach((el) => el.remove());

  const canSeeAll = seesAllPayments(state.user.role);
  const canReview = canReviewPayments(state.user.role);
  // Approve is offered only where the server accepts it (money/cashRoute.js: cash that was not handed over is approved by its hand-over;
  // admin and the CEO always). An older server sends no can_approve: the role rule alone, as before.
  const canApprove = (p) => p.status === "pending" && canReview && p.can_approve !== false;

  root.innerHTML = `
    <div class="detail-view pay-view">
      <div class="list-header-row pay-head">
        <button class="icon-btn" id="payments-back-btn" aria-label="${t("back")}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <h1>${t("payments_title")}</h1>
        <button type="button" class="icon-btn" id="payments-select-btn" aria-pressed="false" aria-label="${t("pay_select")}" title="${t("pay_select")}">${icons.checkCircle}<span class="pay-btn-text">${t("pay_select_short")}</span></button>
        <button type="button" class="icon-btn" id="payments-new-btn" aria-label="${t("add_payment")}">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg><span class="pay-btn-text">${t("pay_new_short")}</span>
        </button>
        <p class="muted" id="payments-pending-summary">&nbsp;</p>
      </div>
      ${moneyTabsHtml("payments", "list")}
      <section class="card cash-card" id="cash-turn" hidden></section>
      <div class="pay-wallets" id="payments-wallets" role="group" aria-label="${t("wallets_label")}" hidden></div>
      <section class="card pay-desk" id="payments-desk" aria-label="${t("desk_label")}" hidden></section>
      <div class="pay-tools">
      <div class="order-status-filter-row" id="payment-quick-filters"></div>
      <div class="order-status-filter-row pay-active-filters" id="payment-active-filters" hidden></div>
      <div class="list-toolbar">
        <input type="search" id="payment-search" placeholder="${t("search_payments")}" aria-label="${t("search_payments")}" />
        <button type="button" class="icon-btn" id="payment-filter-btn" aria-label="${t("filter")}" aria-haspopup="dialog">${icons.filter}</button>
      </div>
      </div>
      <div class="card-list" id="payments-list"><p class="loading-state" role="status">${t("loading")}</p></div>
      <div class="orders-select-bar" id="payments-select-bar" hidden>
        <div class="osb-summary">
          <span id="payments-select-count"></span>
          <button type="button" class="rps-link osb-all" id="payments-select-all">${t("pay_select_all")}</button>
        </div>
        <div class="pay-select-presets" id="payments-select-presets"></div>
        <div class="osb-actions" id="payments-select-actions"></div>
      </div>
    </div>
  `;

  root.querySelector("#payments-back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));
  wireMoneyTabs(root, navigate);
  const summaryEl = root.querySelector("#payments-pending-summary");
  const filterRow = root.querySelector("#payment-quick-filters");
  const activeFiltersRow = root.querySelector("#payment-active-filters");
  const listEl = root.querySelector("#payments-list");
  const walletsEl = root.querySelector("#payments-wallets");
  const deskEl = root.querySelector("#payments-desk");
  const searchInput = root.querySelector("#payment-search");
  const filterBtn = root.querySelector("#payment-filter-btn");

  // Everything not refused, in the groups of who holds it, is the default. A link may ask for one status (Reports, Home): "pending",
  // "approved" and "waiting" are no filters of this screen any more, they come as a chip with an x.
  const asked = initialQuery?.get("status");
  const initialStatusFilter = ["rejected", "unrecorded"].includes(asked) ? asked : "";
  // "Not recorded" is for people who see everybody's payments; a rep's own list has no use for it.
  filterRow.innerHTML = QUICK_FILTERS.filter((f) => f !== "unrecorded" || canSeeAll).map(
    (f) => `<button class="map-filter-chip ${f === initialStatusFilter ? "chip-active" : ""}" data-filter="${f}" aria-pressed="${f === initialStatusFilter ? "true" : "false"}">${t(QUICK_FILTER_KEY[f])}</button>`
  ).join("");

  let activeFilter = initialStatusFilter;
  let statusFilter = ["pending", "approved", ...(canSeeAll ? ["waiting", "excel_missing"] : [])].includes(asked) ? asked : "";
  let wallet = initialQuery?.get("holder") ?? ""; // the chosen card: a user id, "0" (holder deleted) or "office"
  let walletData = null;
  const cardNames = new Map(); // id -> name of every card seen, for the chip when a card goes away
  let channelFilter = initialQuery?.get("sales_channel") || "";
  let managerFilter = initialQuery?.get("sales_manager_id") || "";
  // signed / photo / none (owner, 2026-10-27: unconfirmed payments must be findable)
  let confirmationFilter = CONFIRMATIONS.includes(initialQuery?.get("confirmation")) ? initialQuery.get("confirmation") : "";
  // where the cash is now (a tile of the Cash screen opens the list on it); cleared with its chip
  let placeFilter = CASH_PLACES.includes(initialQuery?.get("place")) ? initialQuery.get("place") : "";
  let receivedToday = initialQuery?.get("received") === "today"; // the Cash screen's "received at the office today"
  // Only ever arrives via a Reports drill-down (no on-page control sets
  // this) -- see PERIOD_LABEL_KEY/periodFilterParams above.
  let periodFilter = PERIOD_KEYS.includes(initialQuery?.get("period")) ? initialQuery.get("period") : "";
  let sort = canSeeAll ? "holder" : "date";
  // Tapping the already-active sort option again reverses the payment-date
  // direction (oldest-first instead of newest-first) -- same convention as
  // every other list's sort menu. The groups themselves have no direction
  // to reverse, only the date ordering within them does.
  let orderReversed = false;
  let selectMode = false;
  const selected = new Map(); // id -> the payment row as it was ticked
  let payments = [];
  let hasMore = false;
  let totals = null; // [{ place, name, to, count, amd }] (sorted by date: per direction, only added up) of the whole filtered list, not only the loaded pages (an older server sends none)
  let loadingMore = false;
  let searchDebounce = null;

  // The line under the title: how many payments and how much money are in the list below it, whatever it is filtered by.
  function paintListTotal() {
    summaryEl.hidden = !totals?.length;
    if (totals?.length) summaryEl.textContent = `${t("handoff_items_n").replace("{n}", totals.reduce((n, g) => n + g.count, 0))} · ${formatAmd(totals.reduce((n, g) => n + g.amd, 0))}`;
  }

  // ---- The cards: who holds the cash now ----
  let walletSeq = 0;
  async function loadWallets() {
    const mine = ++walletSeq; // a slow older answer never replaces a newer one
    const cards = paintCached("payments-wallets", () => api.getWallets(), (data) => {
      if (mine !== walletSeq) return;
      walletData = data;
      paintWallets();
      paintHolderDesk(); // "Hand over" is offered from the balance, which may come after the hand-overs
      paintActiveFilters();
    }).catch(() => {}); // the list works without the cards
    await Promise.all([loadDesk(), cards]);
  }
  function paintWallets() {
    const { people = [], office } = walletData ?? {};
    for (const c of people) cardNames.set(String(c.id), c.name);
    // right after an update the page may not have these texts yet: t() fetches them, meanwhile the line says it without words
    const line = (key, x) => {
      const text = t(key);
      const pattern = hasText(key) ? text : key === "wallet_from" ? "+{amount} · {name}" : "{amount} → {name}";
      return `<span class="pay-wallet-line">${withName(pattern, escapeHtml(x.name)).replace("{amount}", () => formatAmd(x.amd))}</span>`;
    };
    const card = (id, name, sub, c) => {
      const on = String(id) === wallet;
      return `<button type="button" class="pay-wallet${on ? " is-on" : ""}" data-wallet="${id}" aria-pressed="${on}">
        <span class="pay-wallet-name">${escapeHtml(name)}${sub ? ` <span class="muted">· ${sub}</span>` : ""}</span>
        <strong class="text-amount">${formatAmd(c.amd)}</strong>
        ${(c.incoming ?? []).map((x) => line("wallet_from", x)).join("")}${(c.outgoing ?? []).map((x) => line("wallet_to", x)).join("")}
      </button>`;
    };
    const html = people.map((c) => card(c.id, c.name, "", c)).join("") + (office ? card("office", t("wallet_office"), t("wallet_month"), office) : "");
    walletsEl.hidden = !html;
    if (walletsEl.dataset.sig === html) return;
    walletsEl.dataset.sig = html;
    const left = walletsEl.scrollLeft;
    walletsEl.innerHTML = html;
    walletsEl.scrollLeft = left;
    walletsEl.querySelectorAll("[data-wallet]").forEach((btn) =>
      btn.addEventListener("click", () => {
        wallet = wallet === btn.dataset.wallet ? "" : btn.dataset.wallet;
        // the card's number is what is there now, whatever the status in a link said; nobody holds a refused payment
        statusFilter = "";
        placeFilter = "";
        receivedToday = false;
        if (activeFilter === "rejected") activeFilter = "";
        paintQuickFilters();
        paintWallets();
        loadDesk();
        load();
      })
    );
  }

  // ---- The chosen person's cash desk (owner, 2026-12-27: inside the cards, no screen of its own): his hand-overs. Somebody who sees only his
  // own card has it open without choosing. ----
  const DESK_FIRST = 3; // a long queue says how many more there are
  const deskOf = () => wallet || (canSeeAll ? "" : String(state.user.id));
  let desk = null; // { holder, data }
  let deskSeq = 0;
  let deskAll = false; // every waiting one, not the first few
  let deskHistory = false; // the history is unfolded
  let deskTake = 10; // how much of it: "Load more" asks for more from the top, a refresh for as much as is shown
  async function loadDesk() {
    const holder = deskOf();
    const mine = ++deskSeq;
    if (desk?.holder !== holder) {
      desk = null;
      deskAll = deskHistory = false;
      deskTake = 10;
      paintHolderDesk();
    }
    if (!holder) return;
    try {
      await paintCached(`payments-desk:${holder}:${deskTake}`, () => api.getCashDesk(holder, deskTake), (data) => {
        if (mine !== deskSeq) return;
        desk = { holder, data };
        paintHolderDesk();
      });
    } catch {
      /* the card and its list work without it (an older server has no such address) */
      const more = deskEl.querySelector("[data-desk-more]");
      if (more) more.disabled = false;
    }
  }
  function paintHolderDesk() {
    const d = desk?.data;
    if (!d) {
      deskEl.hidden = true;
      deskEl.innerHTML = deskEl.dataset.sig = "";
      return;
    }
    const me = state.user.id;
    const own = desk.holder === String(me);
    const line = (h) =>
      cashRowHtml({ label: `${escapeHtml(h.from)} → ${escapeHtml(h.to)}`, sub: [formatDateTime(h.at), t("cash_turn_payments_n").replace("{n}", h.n), h.old ? t("desk_closed_old") : ""].filter(Boolean).join(" · "), amd: h.amd, href: `#/cash-handoffs/${h.id}` });
    // what waits for ME to approve first, then what waits for somebody else
    const now = d.waiting.filter((h) => !h.old);
    const sorted = [...now.filter((h) => h.to_id === me), ...now.filter((h) => h.to_id !== me)];
    // never confirmed and in the books long ago: not in the card's money, so one line of its own, to be cleaned up together
    const old = d.waiting.filter((h) => h.old);
    const oldRow = old.length ? cashRowHtml({ label: t("old_title"), sub: t("old_n").replace("{n}", old.length), amd: old.reduce((n, h) => n + h.amd, 0), href: correctsCashHandoffs(state.user.role) ? "#/cash-handoffs?old=1" : "#/cash-handoffs" }) : "";
    const waiting = deskAll ? sorted : sorted.slice(0, DESK_FIRST);
    const rest = sorted.length - waiting.length;
    const rows = (list) => list.map((h) => line(h)).join("");
    const part = (title, body) => (body ? `<h2 class="cash-card-title">${title}</h2>${body}` : "");
    const holds = walletData?.people?.find((c) => String(c.id) === desk.holder)?.amd > 0;
    const html =
      (own && holds && handsOver ? `<button type="button" class="btn btn-primary btn-block desk-inline" data-go="#/cash-handoffs?handover=1">${t("cash_turn_hand_over")}</button>` : "") +
      part(t("desk_waiting_me"), rows(waiting.filter((h) => h.to_id === me))) +
      part(t("desk_waiting"), rows(waiting.filter((h) => h.to_id !== me))) +
      (rest ? `<button type="button" class="link-btn" data-desk-all>${t("desk_more_waiting").replace("{n}", rest)}</button>` : "") +
      part(
        t("desk_returned"),
        d.returned
          .map((r) => cashRowHtml({ label: `→ ${escapeHtml(r.to_name)}`, sub: [formatDateTime(r.at), r.by_me ? t("handover_ev_taken_back") : escapeHtml(r.by_name ?? ""), escapeHtml(r.note ?? "")].filter(Boolean).join(" · "), amd: r.amd, href: `#/cash-handoffs/${r.id}`, action: own ? t("cash_turn_fix") : "" }))
          .join("")
      ) +
      oldRow +
      (d.shortfall_amd ? cashRowHtml({ label: t("desk_shortfall"), amd: d.shortfall_amd, href: "#/cash-handoffs", tone: "danger" }) : "") +
      (d.history.length
        ? `<details class="pay-desk-history"${deskHistory ? " open" : ""}><summary>${t("handover_events")}</summary>${d.history.map((h) => line(h)).join("")}${d.more ? `<button type="button" class="link-btn" data-desk-more>${t("load_more")}</button>` : ""}</details>`
        : !d.waiting.length && !d.returned.length
          ? `<p class="muted pay-desk-none">${t("desk_none")}</p>`
          : "");
    deskEl.hidden = false;
    if (deskEl.dataset.sig === html) return; // a refresh that changed nothing redraws nothing
    deskEl.dataset.sig = html;
    deskEl.innerHTML = html;
    deskEl.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    deskEl.querySelector(".pay-desk-history")?.addEventListener("toggle", (e) => (deskHistory = e.currentTarget.open));
    deskEl.querySelector("[data-desk-all]")?.addEventListener("click", () => {
      deskAll = true;
      paintHolderDesk();
    });
    deskEl.querySelector("[data-desk-more]")?.addEventListener("click", (e) => {
      e.currentTarget.disabled = true;
      deskTake = d.history.length + 10;
      loadDesk();
    });
  }
  function paintQuickFilters() {
    const nothing = !wallet && !statusFilter && !placeFilter && !receivedToday && !periodFilter && !channelFilter && !managerFilter && !confirmationFilter;
    filterRow.querySelectorAll("[data-filter]").forEach((b) => {
      const on = b.dataset.filter ? b.dataset.filter === activeFilter : !activeFilter && nothing;
      b.setAttribute("aria-pressed", String(on));
      b.classList.toggle("chip-active", on);
    });
  }

  function buildParams(extra = {}) {
    const params = { ...extra };
    if (sort) params.sort = sort;
    if (orderReversed) params.order = "asc";
    if (channelFilter) params.sales_channel = channelFilter;
    if (managerFilter) params.sales_manager_id = managerFilter;
    if (confirmationFilter) params.confirmation = confirmationFilter;
    if (placeFilter) params.place = placeFilter;
    if (receivedToday) params.received = "today";
    if (wallet) params.holder = wallet;
    if (statusFilter === "waiting") params.waiting = "1";
    else if (statusFilter === "excel_missing") params.excel = "missing";
    else if (statusFilter) params.status = statusFilter;
    // refused payments only under their own filter (and where a link asks for that place)
    if (activeFilter === "rejected") params.status = "rejected";
    else if (placeFilter !== "rejected") params.rejected = "0";
    if (activeFilter === "today") {
      params.from = formatDateInput(new Date());
      params.to = formatDateInput(new Date());
    } else if (activeFilter === "this_month") {
      params.month = formatDateInput(new Date()).slice(0, 7);
    } else if (activeFilter === "unrecorded") {
      params.recorded = "no";
    }
    // The quick-filter row above already covers "today"/"this month" as a
    // status-exclusive chip; a drilled-in periodFilter only ever combines
    // with a *status* activeFilter (pending/approved/rejected/""), never
    // with those two, so this never double-applies a date constraint.
    if (periodFilter && activeFilter !== "today" && activeFilter !== "this_month") {
      Object.assign(params, periodFilterParams(periodFilter));
    }
    const q = searchInput.value.trim();
    if (q) params.q = q;
    return params;
  }

  // channelFilter/managerFilter can arrive from a Reports drill-down link
  // with no UI element that set them (see app.js's #/payments route
  // passing along the query string) -- without this, a manager landing
  // here from a report would be stuck silently filtered with no way back
  // except re-navigating. Channel needs no lookup (it's already the
  // display string); manager only has an id, so its name is read off
  // whatever's already loaded rather than firing an extra request for it.
  function paintActiveFilters() {
    paintQuickFilters();
    filterBtn.classList.toggle("activity-search-filter-btn-active", Boolean(confirmationFilter));
    const chips = [];
    // the chosen person's card went away (his last payment was approved) or the cards did not load: still said, with a way out
    if (wallet && ![...walletsEl.querySelectorAll("[data-wallet]")].some((c) => c.dataset.wallet === wallet)) {
      const label = wallet === "office" ? t("wallet_office") : cardNames.get(wallet) ?? payments.find((p) => String(p.current_holder_id) === wallet)?.current_holder_name ?? "—";
      chips.push({ label, clear: () => (wallet = "") });
    }
    if (statusFilter) chips.push({ label: t(QUICK_STATUS_KEY[statusFilter]), clear: () => (statusFilter = "") });
    // Shown (and clearable) for the same reason channel/manager are below --
    // a drilled-in period has no home in the quick-filter row above (that
    // row's own "today"/"this month" chips are status-exclusive), so
    // without this a filtered list showing fewer rows than expected would
    // have no visible explanation and no way back except re-navigating.
    if (periodFilter && activeFilter !== "today" && activeFilter !== "this_month") {
      chips.push({ label: periodKeyLabel(periodFilter), clear: () => (periodFilter = "") });
    }
    if (receivedToday) chips.push({ label: t("cash_now_office_today"), clear: () => (receivedToday = false) });
    if (placeFilter) chips.push({ label: t(`cash_now_${placeFilter === "office" ? "office" : placeFilter}`), clear: () => (placeFilter = "") });
    if (channelFilter) chips.push({ label: channelDisplayLabel(channelFilter), clear: () => (channelFilter = "") });
    if (confirmationFilter) chips.push({ label: t(`pay_conf_${confirmationFilter}`), clear: () => (confirmationFilter = "") });
    if (managerFilter) {
      const managerName = payments.find((p) => String(p.sales_manager_id) === String(managerFilter))?.sales_manager_name_snapshot;
      chips.push({ label: managerName || t("payment_manager_label"), clear: () => (managerFilter = "") });
    }
    if (!chips.length) {
      activeFiltersRow.hidden = true;
      activeFiltersRow.innerHTML = "";
      return;
    }
    activeFiltersRow.hidden = false;
    activeFiltersRow.innerHTML = chips
      .map((c, i) => `<button type="button" class="map-filter-chip chip-active" data-clear-filter="${i}">${escapeHtml(c.label)} &times;</button>`)
      .join("");
    activeFiltersRow.querySelectorAll("[data-clear-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        chips[Number(btn.dataset.clearFilter)].clear();
        load();
        loadWallets();
      });
    });
  }

  // Stale-while-revalidate (listCache.js): the saved copy of this exact list paints at once, the live page replaces it; a quiet refresh
  // (the screen coming back, the app back in front) changes nothing on screen when nothing changed.
  let loadSeq = 0;
  let lastLoadedAt = 0;
  let lastSig = null;
  let pagesLoaded = 1;
  async function load({ silent = false, onFirst = null } = {}) {
    const mine = ++loadSeq;
    const params = buildParams();
    if (silent) {
      try {
        const result = await api.listPayments(params);
        if (mine !== loadSeq) return;
        lastLoadedAt = Date.now();
        const sig = JSON.stringify([result.rows, result.has_more, result.totals]);
        if (sig === lastSig && pagesLoaded === 1) return;
        lastSig = sig;
        payments = result.rows;
        hasMore = result.has_more;
        totals = result.totals ?? null;
        pagesLoaded = 1;
        paintActiveFilters();
        paint();
      } catch {
        /* the next refresh tries again; the rows on screen stay */
      }
      return;
    }
    // the rows on screen stay, dimmed, until the new ones are here: the page does not collapse and grow again on every filter tap
    if (listEl.querySelector("[data-payment-id]")) listEl.classList.add("is-refreshing");
    else listEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    pagesLoaded = 1;
    let painted = false;
    try {
      await loadWithCache(
        `payments-list:${new URLSearchParams(params).toString()}`,
        () => api.listPayments(params),
        (result) => {
          if (mine !== loadSeq) return;
          lastLoadedAt = Date.now();
          const sig = JSON.stringify([result.rows, result.has_more, result.totals]);
          if (painted && sig === lastSig) return;
          lastSig = sig;
          payments = result.rows;
          hasMore = result.has_more;
          totals = result.totals ?? null;
          paintActiveFilters();
          paint();
          painted = true;
          onFirst?.();
        }
      );
    } catch (err) {
      if (!painted && mine === loadSeq) {
        listEl.classList.remove("is-refreshing");
        listEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      }
    }
  }

  function refreshIfStale(maxAgeMs) {
    if (!listEl.isConnected || document.visibilityState === "hidden" || Date.now() - lastLoadedAt < maxAgeMs) return;
    loadTurn(); // a hand-over approved on the screen before leaves "Your turn"
    loadWallets(); // the cards also when the list itself is left alone (more pages loaded, payments being ticked)
    if (pagesLoaded > 1 || selectMode || listEl.classList.contains("is-refreshing")) return; // (or an answer is on its way already)
    load({ silent: true });
  }
  const onVisible = () => document.visibilityState === "visible" && refreshIfStale(8000);
  document.addEventListener("visibilitychange", onVisible);

  async function loadMore() {
    if (loadingMore || !hasMore) return;
    loadingMore = true;
    const btn = listEl.querySelector("#payments-load-more");
    if (btn) btn.disabled = true;
    try {
      const list = loadSeq;
      const result = await api.listPayments(buildParams({ offset: payments.length }));
      if (list !== loadSeq) return; // another card or filter was chosen meanwhile: these rows are not of that list
      payments = payments.concat(result.rows);
      hasMore = result.has_more;
      pagesLoaded += 1;
    } finally {
      loadingMore = false;
    }
    paint();
  }

  // the receipt and the order of the list, in a sheet like every other filter: every row reachable, one tap chooses and closes
  filterBtn.addEventListener("click", () =>
    openPaymentFilter({
      confirmation: confirmationFilter,
      sort: sort === "holder" ? "holder" : orderReversed ? "oldest" : "newest",
      canSortByHolder: canSeeAll,
      onPick: (pick) => {
        if ("confirmation" in pick) confirmationFilter = pick.confirmation;
        if (pick.sort) {
          sort = pick.sort === "holder" ? "holder" : "date";
          orderReversed = pick.sort === "oldest";
        }
        load();
      },
    })
  );

  filterRow.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeFilter = activeFilter === btn.dataset.filter ? "" : btn.dataset.filter;
      // "All" is everything: the card and what came with a link go too
      if (!btn.dataset.filter) {
        activeFilter = wallet = statusFilter = placeFilter = periodFilter = channelFilter = managerFilter = confirmationFilter = "";
        receivedToday = false;
      }
      if (activeFilter === "rejected") {
        wallet = statusFilter = placeFilter = "";
        receivedToday = false;
      }
      paintWallets();
      if (desk?.holder !== deskOf()) loadDesk();
      // A manual "today"/"this month" tap is the user overriding whatever
      // period a Reports drill-down landed them on -- never stack both.
      if (activeFilter === "today" || activeFilter === "this_month") periodFilter = "";
      load();
    });
  });

  searchInput.addEventListener("input", () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(load, 300);
  });
  enhancePayments(root); // the combined search pill: filter inside the field, clear "x" (searchBar.js)

  // The status chip says what the list filter already says when the list is filtered by that status (every row of "Pending" was
  // "Pending" -- the long Armenian label wrapped onto three lines and pushed Approve off the card, owner screenshot 2026-11-13).
  // The place mark says more than the status filter (with the rep, handed over, counted), so it stays under Pending and Approved; under
  // Rejected it would only repeat the filter on every row. The old badge of an older server is still hidden under its own filter.
  const statusChipShown = (p) => (p.cash_place ? !(activeFilter === "rejected" && p.cash_place.place === "rejected") : !(activeFilter && activeFilter === p.status));
  function paymentRowHtml(p) {
    const chips = `${statusChipShown(p) ? placeBadgeHtml(p) : ""}${recordBadgeHtml(p)}${confirmationBadgeHtml(p)}${backdatedBadgeHtml(p)}${lateBadgeHtml(p)}`;
    const approve = canApprove(p) && !selectMode ? `<button type="button" class="btn btn-primary btn-sm payment-approve-btn" data-approve-id="${p.id}">${t("approve")}</button>` : "";
    const on = selected.has(p.id);
    return `
      <div class="card list-row pay-row${selectMode ? " pay-row-selecting" : ""}${on ? " pay-row-selected" : ""}" data-payment-id="${p.id}">
        ${selectMode ? `<span class="pay-select-slot" aria-hidden="true"><span class="order-select-check${on ? " is-on" : ""}"></span></span>` : ""}
        <div class="pay-row-body">
          <button class="payment-row-main" data-payment-id="${p.id}" ${selectMode ? `role="checkbox" aria-checked="${on}"` : ""}>
            <div class="list-row-top">
              <strong>${escapeHtml(p.customer_name_snapshot)}</strong>
              <span class="list-row-trailing-text text-amount">${formatAmd(Number(p.amount_amd))}</span>
            </div>
            <div class="muted list-row-meta">
              ${p.erp_customer_id_snapshot ? `${t("customer_id_label")}${labelColon()}${escapeHtml(p.erp_customer_id_snapshot)} · ` : ""}${[escapeHtml(p.sales_manager_name_snapshot), clockOf(p.payment_date)].filter(Boolean).join(" · ")}
            </div>
          </button>
          ${chips || approve ? `<div class="payment-row-bottom-line"><span class="pay-row-chips">${chips}</span>${approve}</div>` : ""}
        </div>
      </div>
    `;
  }

  // Desktop (owner, 2026-10-25: Payments as a table, like Debt balances): date, customer, who collected it, status, whether it is recorded in Cashflow, amount, and
  // Approve on the row. The list is paged by the server, so only the date heading sorts (it uses the same server sort as the phone's menu).
  const deskQuery = window.matchMedia("(min-width: 1024px)");
  const onDeskChange = () => {
    if (!listEl.isConnected) return deskQuery.removeEventListener("change", onDeskChange);
    paint();
  };
  deskQuery.addEventListener("change", onDeskChange);
  // read when the table is drawn, not when the screen opens: a text that arrives a moment later must not stay as its name ("DESK_COL_TIME")
  const deskCells = () => [
    { items: [{ label: t("desk_col_time"), key: "date" }] },
    { items: [{ label: t("desk_col_customer") }] },
    { items: [{ label: t("desk_col_collected") }] },
    { items: [{ label: t("desk_col_status") }] },
    { items: [{ label: t("rec_col") }] },
    { align: "end", items: [{ label: t("desk_col_amount") }] },
    { items: [] },
  ];
  function deskRowHtml(p) {
    const cell = (main, sub, cls = "") => `<div class="dtl-cell ${cls}"><span class="dtl-main">${main}</span>${sub ? `<span class="dtl-sub muted">${sub}</span>` : ""}</div>`;
    const record = recordBadgeHtml(p).trim();
    const on = selected.has(p.id);
    return `<div class="list-row dtl-row pay-desk-row${on ? " pay-row-selected" : ""}" role="${selectMode ? "checkbox" : "button"}" ${selectMode ? `aria-checked="${on}"` : ""} tabindex="0" data-payment-id="${p.id}">
      ${selectMode ? `<span class="pay-desk-check"><span class="order-select-check${on ? " is-on" : ""}"></span></span>` : "<span></span>"}
      ${cell(clockOf(p.payment_date), "")}
      ${cell(`<strong>${escapeHtml(p.customer_name_snapshot)}</strong>`, p.erp_customer_id_snapshot ? `ID ${escapeHtml(p.erp_customer_id_snapshot)}` : "", "dtl-name")}
      ${cell(escapeHtml(p.sales_manager_name_snapshot || ""), "")}
      ${cell(`<span class="pay-desk-chips">${statusChipShown(p) ? placeBadgeHtml(p) : ""}${confirmationBadgeHtml(p)}${backdatedBadgeHtml(p)}${lateBadgeHtml(p)}</span>`, "")}
      ${cell(record || `<span class="muted">&mdash;</span>`, "")}
      ${cell(`<strong class="text-amount">${formatAmd(Number(p.amount_amd))}</strong>`, "", "dtl-end")}
      <div class="dtl-cell dtl-end">${canApprove(p) && !selectMode ? `<button type="button" class="btn btn-primary btn-sm payment-approve-btn" data-approve-id="${p.id}">${t("approve")}</button>` : ""}</div>
      <span></span>
    </div>`;
  }
  function paintDesk() {
    const byDate = sort === "date" || !canSeeAll;
    const groups = topGroups();
    listEl.classList.add("dtl-list", "pay-desk-list");
    listEl.classList.toggle("pay-selecting", selectMode);
    // no row to approve: its column closes and the amounts stand at the right edge
    listEl.classList.toggle("pay-no-approve", selectMode || !payments.some(canApprove));
    listEl.innerHTML = `${deskHeadHtml("desk-thead-pay", deskCells())}<div>${groups
      .map(
        (g) =>
          (g.label === null ? "" : `<div class="dtl-group"><strong>${escapeHtml(g.label)}</strong><span class="muted">${groupSumText(g)}</span></div>`) +
          groupByDay(g.rows)
            .map((d) => `<div class="dtl-group pay-day-group"><span>${escapeHtml(d.label)}</span><span class="muted">${groupSumText(d)}</span></div>${d.rows.map(deskRowHtml).join("")}`)
            .join("")
      )
      .join("")}</div>${hasMore ? `<button type="button" class="btn btn-block" id="payments-load-more">${t("load_more")}</button>` : ""}`;
    const headEl = listEl.querySelector(".desk-thead");
    paintDeskHead(headEl, byDate ? "date" : "", orderReversed);
    wireDeskHead(headEl, () => {
      if (sort === "date") orderReversed = !orderReversed;
      else {
        sort = "date";
        orderReversed = false;
      }
      load();
    });
    listEl.querySelector("#payments-load-more")?.addEventListener("click", loadMore);
    listEl.querySelectorAll(".pay-desk-row").forEach((row) => {
      const open = () => (selectMode ? toggleSelected(Number(row.dataset.paymentId)) : openPaymentDetail(Number(row.dataset.paymentId)));
      row.addEventListener("click", open);
      row.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && e.target === row && (e.preventDefault(), open()));
    });
    listEl.querySelectorAll(".payment-approve-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        quickApprove(Number(btn.dataset.approveId), btn);
      });
    });
  }

  // "3 · 1,250,000 AMD" next to a group's name: how many payments and how much money are in it (the desktop table already did this)
  // A group's numbers are the server's (the whole list); the last day may go on below "Load more": "2+", without a sum that is not final.
  function groupSumText(group) {
    if (group.totals) return `${group.totals.count} &middot; ${formatAmd(group.totals.amd)}`;
    if (hasMore && group.rows.at(-1) === payments.at(-1)) return `${group.rows.length}+`;
    return `${group.rows.length} &middot; ${formatAmd(sumAmd(group.rows))}`;
  }
  const groupSumHtml = (group) => `<span class="muted list-group-sum">${groupSumText(group)}</span>`;

  // The top level of the list: who holds the cash (people who see everyone) or nothing (sorted by date: the days are the groups).
  // label null = no heading.
  function topGroups() {
    if (sort === "date" || !canSeeAll || payments.some((p) => !p.cash_place)) return [{ label: null, rows: payments }];
    const groups = [];
    for (const p of payments) {
      const at = p.cash_place;
      const place = at.place === "with_director" ? "with_rep" : at.place;
      const name = place === "office" || place === "rejected" ? null : (at.name ?? "");
      const to = place === "on_the_way" ? (at.to ?? null) : null;
      const holder = name === null ? null : (p.current_holder_id ?? null);
      const key = JSON.stringify([place, holder, name, to]);
      if (groups.at(-1)?.key !== key) groups.push({ key, label: cashPlaceText(at), rows: [], totals: totals?.find((x) => x.place === place && x.name === name && x.to === to && (x.holder_id ?? null) === holder) });
      groups.at(-1).rows.push(p);
    }
    return groups;
  }

  // ---- Select several (owner, 2026-11-13: approve and hand over cash one by one, the chosen ones) ----
  // The check button in the header (or a row's check circle) starts it; a tap on a row ticks it. The bar at the bottom says how many and how
  // much, and offers what fits the ticked payments: Approve (the reviewer: pending ones) and Hand over (the cash this person holds).
  // What this person may hand over is the server's answer (GET /cash-handoffs/available: cashCustody.js CASH_IN_HAND_SQL, the cut-over date,
  // not already in a handover), read when select mode starts -- not a guess on the client. A role that hands cash to nobody (accountant,
  // admin) gets no Hand over at all.
  const handsOver = validHandoffRecipientRoles(state.user.role).length > 0;
  let handable = { ids: new Set(), recipients: [] };
  async function loadHandable() {
    if (!handsOver) return;
    try {
      const data = await api.getHandoffAvailable();
      handable = { ids: new Set((data.payments || []).map((p) => p.id)), recipients: data.recipients || [] };
    } catch {
      handable = { ids: new Set(), recipients: [] };
    }
    if (selectMode) updateSelectBar();
  }
  const canHandOver = (p) => handable.ids.has(p.id);
  const fitsApprove = (p) => canApprove(p) && !p.pending_handoff_id;
  const mayRecord = canRecordPayments(state.user.role);
  const fitsRecord = (p) => mayRecord && p.recorded === false && p.status !== "rejected";
  const selectedRows = () => [...selected.keys()].map((id) => selected.get(id));
  function toggleSelected(id) {
    const p = payments.find((r) => r.id === id);
    if (!p) return;
    if (selected.has(id)) selected.delete(id);
    else selected.set(id, p);
    updateSelectBar();
    paint();
  }
  function setSelectMode(on) {
    selectMode = on;
    if (!on) selected.clear();
    else loadHandable();
    updateSelectBar();
    paint();
  }
  function updateSelectBar() {
    const bar = root.querySelector("#payments-select-bar");
    const btn = root.querySelector("#payments-select-btn");
    bar.hidden = !selectMode;
    btn.setAttribute("aria-pressed", String(selectMode));
    btn.classList.toggle("is-active", selectMode);
    root.querySelector(".detail-view").classList.toggle("pay-select-mode", selectMode);
    if (!selectMode) return;
    const rows = selectedRows();
    root.querySelector("#payments-select-count").textContent = rows.length
      ? t("pay_selected").replace("{n}", String(rows.length)).replace("{amount}", formatAmd(sumAmd(rows)))
      : t("pay_pick_hint");
    // quick picks: what is not recorded yet, the cash I hold
    const presets = [];
    const toRecordAll = payments.filter(fitsRecord);
    if (toRecordAll.length) presets.push({ key: "record", label: t("rec_pick").replace("{n}", String(toRecordAll.length)), rows: toRecordAll });
    const mine = payments.filter(canHandOver);
    if (mine.length) presets.push({ key: "mine", label: t("pay_pick_my_cash").replace("{n}", String(mine.length)), rows: mine });
    const presetsEl = root.querySelector("#payments-select-presets");
    presetsEl.innerHTML = presets.map((x) => `<button type="button" class="map-filter-chip" data-preset="${x.key}">${escapeHtml(x.label)}</button>`).join("");
    presetsEl.hidden = !presets.length;
    presetsEl.querySelectorAll("[data-preset]").forEach((b) =>
      b.addEventListener("click", () => {
        selected.clear();
        for (const p of presets.find((x) => x.key === b.dataset.preset).rows) selected.set(p.id, p);
        updateSelectBar();
        paint();
      })
    );
    const toApprove = rows.filter(fitsApprove);
    const toHand = rows.filter(canHandOver);
    const toRecord = rows.filter(fitsRecord);
    const actionsEl = root.querySelector("#payments-select-actions");
    actionsEl.innerHTML =
      `<button type="button" class="btn osb-secondary" id="payments-select-cancel">${t("cancel")}</button>` +
      // nothing to approve among the ticked ones but something to record: Record is the main button
      (canReview && (toApprove.length || !toRecord.length) ? `<button type="button" class="btn btn-primary" id="payments-select-approve" ${toApprove.length ? "" : "disabled"}>${t("pay_approve_n").replace("{n}", String(toApprove.length))}</button>` : "") +
      (mayRecord ? `<button type="button" class="btn ${toRecord.length && !toApprove.length ? "btn-primary" : "osb-secondary"}" id="payments-select-record" ${toRecord.length ? "" : "disabled"}>${t("rec_n").replace("{n}", String(toRecord.length))}</button>` : "") +
      (mine.length || toHand.length ? `<button type="button" class="btn ${canReview ? "" : "btn-primary"}" id="payments-select-handover" ${toHand.length ? "" : "disabled"}>${t("pay_handover_n").replace("{n}", String(toHand.length))}</button>` : "");
    actionsEl.querySelector("#payments-select-cancel").addEventListener("click", () => setSelectMode(false));
    actionsEl.querySelector("#payments-select-approve")?.addEventListener("click", () => openApproveSelected(toApprove, rows.length - toApprove.length));
    actionsEl.querySelector("#payments-select-record")?.addEventListener("click", () =>
      openRecordMany(toRecord, () => {
        setSelectMode(false);
        load();
      })
    );
    actionsEl.querySelector("#payments-select-handover")?.addEventListener("click", () => startHandoverSelected(toHand));
  }

  // Approve the chosen ones: one review sheet with what deserves a second look (the customer did not confirm, entered
  // days later), then ONE explicit button. The server approves each on its own and says which could not be.
  function openApproveSelected(rows, skipped) {
    if (!rows.length) return;
    const unconfirmed = rows.filter((p) => p.customer_confirmation === "none").length;
    const backdated = rows.filter((p) => Number(p.days_back) > 0).length;
    const late = rows.filter((p) => p.late).length;
    const warn = (n, key) => (n ? `<li>${t(key).replace("{n}", String(n))}</li>` : "");
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.id = "payments-approve-overlay";
    overlay.innerHTML = `
      <div class="sheet">
        <h2>${t("pay_approve_title")}</h2>
        <p class="handover-sheet-total"><strong>${t("handoff_items_n").replace("{n}", rows.length)}</strong> <strong class="text-amount">${formatAmd(sumAmd(rows))}</strong></p>
        <div class="handover-sheet-days">${groupByDay(rows)
          .map((d) => `<div class="handover-sheet-day"><span>${escapeHtml(d.label)}</span><span class="muted">${d.rows.length}</span><span class="text-amount">${formatAmd(sumAmd(d.rows))}</span></div>`)
          .join("")}</div>
        ${unconfirmed || backdated || late ? `<ul class="pay-approve-warnings">${warn(unconfirmed, "pay_warn_unconfirmed")}${warn(backdated, "pay_warn_backdated")}${warn(late, "pay_warn_late")}</ul>` : ""}
        ${skipped ? `<p class="muted">${t("pay_approve_skipped").replace("{n}", String(skipped))}</p>` : ""}
        <p class="form-error" id="payments-approve-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="payments-approve-cancel">${t("cancel")}</button>
          <button type="button" class="btn btn-primary" id="payments-approve-go">${t("pay_approve_n").replace("{n}", String(rows.length))}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener("click", (e) => e.target === overlay && close());
    overlay.querySelector("#payments-approve-cancel").addEventListener("click", close);
    overlay.querySelector("#payments-approve-go").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      const errorEl = overlay.querySelector("#payments-approve-error");
      errorEl.hidden = true;
      try {
        const { approved, failed } = await api.approvePayments(rows);
        close();
        setSelectMode(false);
        notifyPaymentsChanged();
        loadWallets();
        load();
        showToast(
          failed.length
            ? t("pay_bulk_partial").replace("{ok}", String(approved.length)).replace("{fail}", String(failed.length)).replace("{why}", failed[0].error)
            : t("pay_approved_n").replace("{n}", String(approved.length)),
          { ms: failed.length ? 6000 : 3000 }
        );
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        btn.disabled = false;
      }
    });
  }

  async function startHandoverSelected(rows) {
    if (!rows.length) return;
    openHandoverSheet({
      payments: rows,
      recipients: handable.recipients,
      onStale: async (message) => {
        showToast(message, { ms: 6000 });
        await Promise.all([loadHandable(), load()]);
      },
      onDone: async () => {
        setSelectMode(false);
        loadWallets();
        await load();
        showToast(t("pay_handed_over_n").replace("{n}", String(rows.length)));
      },
    });
  }

  function paint() {
    listEl.classList.remove("is-refreshing");
    paintListTotal();
    // the selection follows the list: a ticked payment no longer shown (another filter, approved meanwhile) is dropped, the others are
    // replaced by their fresh row, so the bar's count, money and buttons are always what is on screen
    if (selected.size) {
      const fresh = new Map(payments.map((p) => [p.id, p]));
      for (const id of [...selected.keys()]) {
        if (fresh.has(id)) selected.set(id, fresh.get(id));
        else selected.delete(id);
      }
      if (selectMode) updateSelectBar();
    }
    if (!payments.length) {
      listEl.classList.remove("dtl-list", "pay-desk-list", "pay-no-approve");
      listEl.innerHTML = `<p class="empty-state">${
        canSeeAll ? t("pay_none_here") : t("no_payments_yet_manager")
      }</p>`;
      return;
    }
    if (deskQuery.matches) return paintDesk();
    listEl.classList.remove("dtl-list", "pay-desk-list", "pay-selecting", "pay-no-approve");

    // Grouped by day (owner, 2026-11-13: "group also by day"): sorted by date, one heading per day; else who holds the cash and under it
    // the days. Every heading has its count and money.
    listEl.innerHTML = topGroups()
      .map(
        (g) =>
          (g.label === null ? "" : `<h3 class="list-group-heading">${escapeHtml(g.label)} ${groupSumHtml(g)}</h3>`) +
          groupByDay(g.rows)
            .map((d) => `<h4 class="pay-day-heading"><span>${escapeHtml(d.label)}</span> ${groupSumHtml(d)}</h4>${d.rows.map(paymentRowHtml).join("")}`)
            .join("")
      )
      .join("");

    if (hasMore) {
      listEl.insertAdjacentHTML("beforeend", `<button type="button" class="btn btn-block" id="payments-load-more">${t("load_more")}</button>`);
      listEl.querySelector("#payments-load-more").addEventListener("click", loadMore);
    }

    listEl.querySelectorAll(".payment-row-main").forEach((row) => {
      row.addEventListener("click", () => (selectMode ? toggleSelected(Number(row.dataset.paymentId)) : openPaymentDetail(Number(row.dataset.paymentId))));
    });
    listEl.querySelectorAll(".pay-select-slot").forEach((slot) => {
      slot.addEventListener("click", () => toggleSelected(Number(slot.closest("[data-payment-id]").dataset.paymentId)));
    });
    listEl.querySelectorAll(".payment-approve-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        quickApprove(Number(btn.dataset.approveId), btn);
      });
    });
  }

  // One tap arms the button ("Confirm?"), the second approves; an error is a toast, not a browser alert.
  function quickApprove(paymentId, btn) {
    armedTap(btn, async () => {
      btn.disabled = true;
      try {
        await api.approvePayment(paymentId, payments.find((p) => p.id === paymentId)?.amount_amd);
        notifyPaymentsChanged();
        loadWallets();
        load();
      } catch (err) {
        const changed = err.body?.code === "changed";
        showToast(changed ? t("pay_amount_changed") : err.message, { ms: 5000 });
        btn.disabled = false;
        if (changed) load();
      }
    });
  }

  root.querySelector("#payments-new-btn").addEventListener("click", () => openAddPaymentSheet());
  root.querySelector("#payments-select-btn").addEventListener("click", () => setSelectMode(!selectMode));
  root.querySelector("#payments-select-all").addEventListener("click", () => {
    // every loaded row something can be done with (approve, or hand over)
    for (const p of payments) if (fitsApprove(p) || canHandOver(p)) selected.set(p.id, p);
    updateSelectBar();
    paint();
  });

  // the hand-overs that wait for this person, on top; their number on the tab too (an older server: neither)
  const turnEl = root.querySelector("#cash-turn");
  const loadTurn = () => loadCashTurn(turnEl, navigate, (n) => setMoneyCount(root, "handovers", n)).catch(() => {});

  let reopenPaymentId = null;
  async function openPaymentDetail(paymentId) {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `<div class="sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

    let payment;
    try {
      payment = await api.getPayment(paymentId);
    } catch (err) {
      overlay.querySelector(".sheet").innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    renderDetail(payment);

    function renderDetail(p) {
      overlay.querySelector(".sheet").innerHTML = `
        <h2>${t("payment_detail_title")}</h2>
        <p>${placeBadgeHtml(p)}${recordBadgeHtml(p)}${confirmationBadgeHtml(p)}${backdatedBadgeHtml(p)}${lateBadgeHtml(p)}</p>
        <div class="card-list" style="margin:12px 0;">
          <div class="order-line-row">
            <div class="order-line-top">${customerNameLinkHtml(p.customer_name_snapshot, p.customer_id, "span", "order-line-name")}<strong class="text-amount">${formatAmd(Number(p.amount_amd))}</strong></div>
            <span class="order-line-meta">${p.erp_customer_id_snapshot ? `${t("customer_id_label")}${labelColon()}${escapeHtml(p.erp_customer_id_snapshot)} · ` : ""}${formatDateTime(p.payment_date)}</span>
          </div>
        </div>
        <p class="muted">${t("payment_manager_label")}${labelColon()}${escapeHtml(p.sales_manager_name_snapshot)}</p>
        ${p.late && canReview ? `<p class="req-warn" role="note">${escapeHtml(lateNoteText(p.late_rep_name, p.created_at))}</p>` : ""}
        ${
          // under the mark: the approval state in words (a reopened payment at the office still waits for approval) and who holds
          // the notes right now (the mark of a hand-over names the receiver, "At the office" names nobody)
          `<p class="muted">${t((STATUS_META[p.status] ?? STATUS_META.pending).key)}${
            p.current_holder_name && p.status !== "rejected" ? ` · ${t("payment_current_holder_label")}${labelColon()}${escapeHtml(p.current_holder_name)}` : ""
          }${p.pending_handoff_to_name && !p.cash_place ? ` · ${t("payment_handoff_pending_to").replace("{name}", escapeHtml(p.pending_handoff_to_name))}` : ""}</p>`
        }
        ${p.cash_linked && p.recorded_desk ? `<p class="muted pay-recorded">${[`${t("rec_in")}${labelColon()}${escapeHtml(p.recorded_desk)}`, formatDateTime(p.recorded_at), p.recorded_by_name ? escapeHtml(p.recorded_by_name) : ""].filter(Boolean).join(" · ")}</p>` : ""}
        ${p.pending_handoff_id && p.can_open_handoff ? `<button type="button" class="btn btn-block pay-open-handoff">${t("payment_open_handover")}</button>` : ""}
        ${p.note ? `<p class="muted">${escapeHtml(p.note)}</p>` : ""}
        ${p.rejection_reason ? `<p class="form-error" style="position:static;">${escapeHtml(p.rejection_reason)}</p>` : ""}
        <h3 class="list-group-heading">${t("payment_history_title")}</h3>
        <div class="card-list" style="margin:8px 0 12px;">
          ${p.history
            .map(
              (h) => `
            <div class="order-line-row pay-hist-row">
              <span class="order-line-meta"><strong>${escapeHtml(paymentStepLabel(h))}</strong> · ${[formatDateTime(h.changed_at), h.changed_by_name ? escapeHtml(h.changed_by_name) : "", escapeHtml(paymentHistoryNote(h.reason))].filter(Boolean).join(" · ")}</span>
            </div>`
            )
            .join("")}
        </div>
        <p class="form-error" id="payment-detail-error" hidden></p>
        <div class="sheet-actions sheet-actions-stack" id="payment-detail-actions"></div>
      `;

      const actionsEl = overlay.querySelector("#payment-detail-actions");
      const errorEl = overlay.querySelector("#payment-detail-error");

      activateCustomerNameLinks(overlay, (hash) => leaveSheetTo(overlay, navigate, hash));
      // what it waits for, one tap away: the hand-over its receiver has to count and confirm
      overlay.querySelector(".pay-open-handoff")?.addEventListener("click", () => {
        reopenPaymentId = p.id; // Back opens the sheet again with fresh data: the hand-over may have been confirmed there
        overlay.remove();
        navigate(`#/cash-handoffs/${p.pending_handoff_id}`);
      });

      const buttons = [];
      let approveHint = "";
      if (p.status === "pending" && canReview) {
        if (canApprove(p)) buttons.push({ label: t("approve_payment"), action: "approve", cls: "btn btn-primary" });
        // one route for cash: not handed over yet = no Approve here, and the reason stands next to the buttons (not only in a toast)
        else approveHint = `<p class="muted payment-approve-hint">${t(p.pending_handoff_id ? "payment_approve_in_handover" : "payment_approve_by_handover")}</p>`;
        // inside a waiting hand-over the server refuses a rejection too: not offered (the hint above says what it waits for); counted /
        // received cash is rejected by admin / CEO only (plan 0.16): the server says per payment (an older server sends no can_reject)
        if (!p.pending_handoff_id && p.can_reject !== false) buttons.push({ label: t("reject_payment"), action: "reject", cls: "btn btn-danger" });
        else if (!p.pending_handoff_id) approveHint += `<p class="muted payment-approve-hint">${t("payment_counted_management_only")}</p>`;
      } else if (p.status !== "pending" && canReview) {
        if (p.can_reopen !== false) buttons.push({ label: t("return_to_pending"), action: "return", cls: "btn" });
        else approveHint = `<p class="muted payment-approve-hint">${t("payment_counted_management_only")}</p>`;
      }
      if (p.can_record) buttons.push({ label: t("rec_do"), action: "record", cls: "btn" });
      if (p.can_unrecord) buttons.push({ label: t("rec_out"), action: "unrecord", cls: "btn" });
      // the real amount, while the money is still with the person who collected it (admin: also for him)
      if (p.can_correct_amount) buttons.push({ label: t("pay_fix_amount"), action: "amount", cls: "btn" });
      if (canDeletePayments(state.user.role)) buttons.push({ label: t("delete_payment"), action: "delete", cls: "btn btn-danger" });

      // the reason sits above the buttons as its own line (the buttons row lays its children side by side)
      overlay.querySelectorAll(".payment-approve-hint").forEach((el) => el.remove());
      if (approveHint) actionsEl.insertAdjacentHTML("beforebegin", approveHint);
      actionsEl.innerHTML = buttons
        .map((b) => `<button type="button" class="${b.cls}" data-action="${b.action}">${b.label}</button>`)
        .join("");

      function askAmount() {
        actionsEl.innerHTML = `<form class="pay-fix" novalidate>
            <label>${t("hc_real_amount")}<input id="payment-new-amount" value="${Math.round(Number(p.amount_amd))}" /></label>
            <label>${t("hc_reason")}<input id="payment-amount-reason" maxlength="300" autocomplete="off" /></label>
            <p class="muted">${t(p.customer_confirmation === "signed" || p.customer_confirmation === "photo" ? "pay_fix_signed" : "pay_fix_hint")}</p>
            <div class="sheet-actions"><button type="button" class="btn" id="payment-amount-cancel">${t("cancel")}</button><button type="submit" class="btn btn-primary" id="payment-amount-go">${t("hc_save")}</button></div>
          </form>`;
        const amountEl = actionsEl.querySelector("#payment-new-amount");
        const reasonEl = actionsEl.querySelector("#payment-amount-reason");
        bindAmdInput(amountEl);
        amountEl.focus();
        amountEl.select();
        const say = (key, el) => {
          errorEl.textContent = t(key);
          errorEl.hidden = false;
          el.focus();
        };
        actionsEl.querySelector("form").addEventListener("input", () => (errorEl.hidden = true));
        actionsEl.querySelector("#payment-amount-cancel").addEventListener("click", () => renderDetail(p));
        actionsEl.querySelector("form").addEventListener("submit", async (ev) => {
          ev.preventDefault();
          const amount = Number(amountEl.value.replace(/\D/g, ""));
          if (!amount || amount === Math.round(Number(p.amount_amd))) return say("hc_amount_needed", amountEl);
          if (reasonEl.value.trim().length < 3) return say("hc_reason_needed", reasonEl);
          const go = actionsEl.querySelector("#payment-amount-go");
          if (go.disabled) return;
          go.disabled = true;
          try {
            await api.correctPaymentAmount(p.id, amount, reasonEl.value.trim());
            notifyPaymentsChanged();
            loadWallets();
            load();
            payment = await api.getPayment(p.id);
            renderDetail(payment);
            showToast(t(p.recorded && payment.recorded === false ? "rec_again" : "hc_saved"), { ms: 5000 });
          } catch (err) {
            const known = ["in_stopped_excel", "in_handover", "received", "in_confirmed", "recorded"].includes(err.body?.code);
            errorEl.textContent = known ? t(`hc_err_${err.body.code}`) : err.message;
            errorEl.hidden = false;
            go.disabled = false;
          }
        });
      }

      actionsEl.querySelectorAll("[data-action]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const action = btn.dataset.action;
          if (action === "delete") {
            // Two steps, no browser dialog: the button turns into a reason field + "Delete for good" (the payment is archived, not lost).
            actionsEl.innerHTML = `<div class="payment-delete-box" style="width:100%;">
                <p class="muted">${t("delete_payment_hint")}</p>
                <input type="text" id="payment-delete-reason" maxlength="300" placeholder="${t("delete_payment_reason")}" aria-label="${t("delete_payment_reason")}" />
                <div class="sheet-actions" style="margin-top:8px;"><button type="button" class="btn" id="payment-delete-cancel">${t("cancel")}</button><button type="button" class="btn btn-danger" id="payment-delete-go">${t("delete_payment_confirm")}</button></div>
              </div>`;
            actionsEl.querySelector("#payment-delete-cancel").addEventListener("click", () => renderDetail(p));
            actionsEl.querySelector("#payment-delete-go").addEventListener("click", async (ev) => {
              // a payment is deleted for good: the reason is written down (owner, 2026-11-05)
              if (actionsEl.querySelector("#payment-delete-reason").value.trim().length < 3) {
                errorEl.textContent = t("payment_reason_required");
                errorEl.hidden = false;
                return;
              }
              ev.currentTarget.disabled = true;
              try {
                await api.deletePayment(p.id, actionsEl.querySelector("#payment-delete-reason").value.trim());
                notifyPaymentsChanged();
                loadWallets();
                overlay.remove();
                load();
              } catch (err) {
                errorEl.textContent = err.message;
                errorEl.hidden = false;
                ev.currentTarget.disabled = false;
              }
            });
            return;
          }
          if (action === "amount") return askAmount();
          if (action === "record" || action === "unrecord") {
            const again = async () => {
              notifyPaymentsChanged();
              load();
              payment = await api.getPayment(p.id);
              renderDetail(payment);
            };
            btn.disabled = true;
            try {
              await (action === "record" ? recordOne(p, again) : openUnrecord(p, again));
            } catch (err) {
              errorEl.textContent = recordErrorText(err);
              errorEl.hidden = false;
            }
            btn.disabled = false;
            return;
          }
          if (action === "approve") {
            armedTap(btn, async () => {
              actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
              try {
                await api.approvePayment(p.id, p.amount_amd);
                notifyPaymentsChanged();
                loadWallets();
                load();
                payment = await api.getPayment(p.id);
                renderDetail(payment);
              } catch (err) {
                errorEl.textContent = err.message;
                errorEl.hidden = false;
                actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = false));
              }
            });
            return;
          }
          if (action === "reject" || action === "return") {
            // The reason is asked inline (a browser prompt() blocked the screen on the phone): a field and two buttons, like Delete.
            const hint = t(action === "reject" ? "reject_payment_reason_label" : "return_to_pending_reason_label");
            actionsEl.innerHTML = `<div class="payment-delete-box" style="width:100%;">
                <input type="text" id="payment-reason" maxlength="300" placeholder="${escapeHtml(hint)}" aria-label="${escapeHtml(hint)}" />
                <div class="sheet-actions" style="margin-top:8px;"><button type="button" class="btn" id="payment-reason-cancel">${t("cancel")}</button><button type="button" class="${action === "reject" ? "btn btn-danger" : "btn btn-primary"}" id="payment-reason-go">${t(action === "reject" ? "reject_payment" : "return_to_pending")}</button></div>
              </div>`;
            const reasonEl = actionsEl.querySelector("#payment-reason");
            reasonEl.focus();
            actionsEl.querySelector("#payment-reason-cancel").addEventListener("click", () => renderDetail(p));
            actionsEl.querySelector("#payment-reason-go").addEventListener("click", async (ev) => {
              const reason = reasonEl.value.trim();
              if (!reason || (p.cash_counted && reason.length < 3)) {
                errorEl.textContent = t("payment_reason_required");
                errorEl.hidden = false;
                return;
              }
              ev.currentTarget.disabled = true;
              try {
                if (action === "reject") await api.rejectPayment(p.id, reason);
                else await api.returnPaymentToPending(p.id, reason);
                notifyPaymentsChanged();
                loadWallets();
                load();
                payment = await api.getPayment(p.id);
                renderDetail(payment);
              } catch (err) {
                errorEl.textContent = err.message;
                errorEl.hidden = false;
                ev.currentTarget.disabled = false;
              }
            });
          }
        });
      });
    }
  }

  function openAddPaymentSheet() {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    document.body.appendChild(overlay);
    activateDialog(overlay);
    overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

    let selectedCustomer = null;
    let selectedManager = canSubmitPaymentsForOthers(state.user.role) ? null : { id: state.user.id, name: state.user.name, position: state.user.position };
    let managers = null;
    let pendingSubmit = null; // holds payload while a duplicate-warning confirm is showing
    const typed = { amount: "", date: "", note: "" };
    const slipPhotos = []; // { blob, url }
    let customerSignature = null; // { blob, url, amount }
    let repSignaturePending = null; // the rep's own signature drawn without signal (travels with the payment)
    let warnedNoProof = false;

    // ---- the customer's proof: slip photos + signature (as in checkin.js) ----
    function wireProof() {
      const grid = overlay.querySelector("#pay-slip-grid");
      const input = overlay.querySelector("#pay-slip-input");
      const paintThumbs = () => {
        grid.innerHTML = slipPhotos
          .map((ph, i) => `<div class="photo-thumb"><img src="${ph.url}" alt="${t("slip_photo_button")}" /><button type="button" class="photo-remove-btn" data-index="${i}" aria-label="${t("remove_photo")}">&times;</button></div>`)
          .join("");
        overlay.querySelector("#pay-slip-btn span").textContent = slipPhotos.length ? t("add_another_photo") : t("slip_photo_button");
      };
      const paintSign = () => {
        overlay.querySelector("#pay-sign-chip").hidden = !customerSignature;
        overlay.querySelector("#pay-sign-btn").hidden = Boolean(customerSignature);
        if (customerSignature) overlay.querySelector("#pay-sign-img").src = customerSignature.url;
      };
      grid.addEventListener("click", (e) => {
        const btn = e.target.closest(".photo-remove-btn");
        if (!btn) return;
        URL.revokeObjectURL(slipPhotos[Number(btn.dataset.index)].url);
        slipPhotos.splice(Number(btn.dataset.index), 1);
        paintThumbs();
      });
      overlay.querySelector("#pay-slip-btn").addEventListener("click", () => input.click());
      input.addEventListener("change", async () => {
        const file = input.files[0];
        input.value = "";
        if (!file) return;
        try {
          const compressed = await compressImage(file, { maxDimension: 2400, quality: 0.9 });
          slipPhotos.push({ blob: compressed, bytes: await fileBytes(compressed), url: URL.createObjectURL(compressed) });
          overlay.querySelector("#payment-add-warn").hidden = true;
          paintThumbs();
        } catch (err) {
          showError(err.message);
        }
      });
      overlay.querySelector("#pay-sign-btn").addEventListener("click", async (e) => {
        const amount = Math.round(Number(overlay.querySelector("#payment-amount-input").value));
        // the customer reads the amount he signs for: customer and amount first
        if (!selectedCustomer) return showError(t("payment_customer_required"));
        if (!(amount > 0)) return showError(t("payment_amount_required"));
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const own = await ensureOwnSignature();
          if (!own.ok) return;
          repSignaturePending = own.pending ? await fileBytes(own.pending) : null;
          const statement = await customerSignStatement(selectedCustomer.id, { paymentAmd: amount });
          const blob = await openSignaturePad({ title: t("signature_customer_title"), hint: t("signature_slip_hint"), doneLabel: t("signature_sign"), statement });
          if (!blob) return;
          customerSignature = { blob, bytes: await fileBytes(blob), url: URL.createObjectURL(blob), amount };
          overlay.querySelector("#payment-add-warn").hidden = true;
          paintSign();
        } catch (err) {
          showError(err.message);
        } finally {
          btn.disabled = false;
        }
      });
      overlay.querySelector("#pay-sign-remove").addEventListener("click", () => {
        customerSignature = null;
        paintSign();
      });
      paintThumbs();
      paintSign();
    }
    function showError(message) {
      const errorEl = overlay.querySelector("#payment-add-error");
      errorEl.textContent = message;
      errorEl.hidden = false;
    }

    async function ensureManagers() {
      if (managers || !canSubmitPaymentsForOthers(state.user.role)) return;
      try {
        managers = await api.getEligiblePaymentManagers();
      } catch {
        managers = [];
      }
    }

    // The customer's own sales manager, chosen by itself (owner, 2026-12-30); it can be changed. One chosen by hand while the answer was on
    // its way stays; a customer nobody holds leaves the choice to the person.
    let managerPick = 0;
    let managerByHand = false;
    async function pickManagerOf(customer) {
      const select = overlay.querySelector("#payment-manager-select");
      if (!select) return;
      const mine = ++managerPick;
      if (!managerByHand) setManager(null);
      const [answer] = await Promise.all([api.getPaymentManagerOf(customer.id).catch(() => null), ensureManagers()]);
      if (mine !== managerPick) return;
      const found = (managers || []).find((m) => m.id === answer?.id);
      if (!found) return; // nobody: what was chosen by hand stays
      managerByHand = false;
      setManager(found);
    }
    function setManager(manager) {
      selectedManager = manager;
      const select = overlay.querySelector("#payment-manager-select");
      if (select) select.value = manager ? String(manager.id) : "";
    }

    function paintForm() {
      overlay.innerHTML = `
        <div class="sheet">
          <h2>${t("add_payment")}</h2>
          <form id="payment-add-form">
          <label>${t("select_customer")}
            <button type="button" class="btn btn-block" id="payment-pick-customer" style="text-align:left;">
              ${selectedCustomer ? escapeHtml(selectedCustomer.name) : t("select_customer")}
            </button>
          </label>
          ${
            canSubmitPaymentsForOthers(state.user.role)
              ? `<label for="payment-manager-select">${t("payment_manager_label")}
              <select id="payment-manager-select">
                <option value="">—</option>
              </select>
            </label>`
              : `<label>${t("payment_manager_label")}
              <p class="muted">${escapeHtml(personName(state.user.name))}</p>
            </label>`
          }
          <label for="payment-amount-input">${t("payment_amount_amd")}
            <input type="number" id="payment-amount-input" min="1" step="any" inputmode="numeric" />
          </label>
          <label for="payment-date-btn">${t("payment_date_label")}
            <input type="hidden" id="payment-date-input" value="${typed.date || formatDateInput(new Date())}" />
            <button type="button" class="btn btn-block" id="payment-date-btn" style="text-align:left;">${formatDateDMY(typed.date || formatDateInput(new Date()))}</button>
          </label>
          <label for="payment-note-input">${t("payment_note_label")}
            <textarea id="payment-note-input" rows="2"></textarea>
          </label>
          <!-- The customer's proof (release 3b, owner 2026-11-02: "keep both, upgrade +"): signature on the phone or a photo of the signed
               paper slip, the same as at a check-in; neither is forced -- without it the payment shows "Not confirmed". -->
          <div class="slip-sign-block pay-proof">
            <span class="delivered-orders-title">${t("slip_sign_hint")}</span>
            <div class="photo-thumb-grid" id="pay-slip-grid"></div>
            <input type="file" id="pay-slip-input" accept="image/*" capture="environment" class="visually-hidden" />
            <div class="blank-actions">
              <button type="button" class="camera-btn" id="pay-slip-btn">${CAMERA_ICON}<span>${t("slip_photo_button")}</span></button>
              <button type="button" class="camera-btn" id="pay-sign-btn">${icons.pencil}<span>${t("signature_button")}</span></button>
            </div>
            <div class="sign-chip" id="pay-sign-chip" hidden>
              <img id="pay-sign-img" alt="" />
              <span>${t("slip_signed")}</span>
              <button type="button" class="photo-remove-btn sign-chip-remove" id="pay-sign-remove" aria-label="${t("remove_photo")}">&times;</button>
            </div>
          </div>
          <div class="pay-warn" id="payment-add-warn" hidden></div>
          <p class="form-error" id="payment-add-error" hidden></p>
          <div class="sheet-actions sheet-actions-floating">
            <button type="button" class="btn" id="payment-add-cancel">${t("cancel")}</button>
            <button type="submit" class="btn btn-primary" id="payment-add-submit">${t("submit_payment")}</button>
          </div>
          </form>
        </div>
      `;
      if (typed.amount) overlay.querySelector("#payment-amount-input").value = typed.amount;
      const dateEl = overlay.querySelector("#payment-date-input");
      const dateBtn = overlay.querySelector("#payment-date-btn");
      nativeDate(dateBtn, {
        value: () => dateEl.value,
        label: t("payment_date_label"),
        onPick: (day) => {
          dateEl.value = typed.date = day;
          dateBtn.textContent = formatDateDMY(day);
        },
      });
      if (typed.note) overlay.querySelector("#payment-note-input").value = typed.note;
      ["#payment-amount-input", "#payment-note-input"].forEach((sel, i) =>
        overlay.querySelector(sel).addEventListener("input", (e) => (typed[["amount", "note"][i]] = e.target.value))
      );
      wireProof();

      overlay.querySelector("#payment-add-cancel").addEventListener("click", () => overlay.remove());
      overlay.querySelector("#payment-pick-customer").addEventListener("click", openCustomerPicker);

      const managerSelect = overlay.querySelector("#payment-manager-select");
      if (managerSelect) {
        ensureManagers().then(() => {
          managerSelect.innerHTML =
            `<option value="">—</option>` +
            (managers || [])
              .map((m) => `<option value="${m.id}" ${selectedManager?.id === m.id ? "selected" : ""}>${escapeHtml(m.name)}</option>`)
              .join("");
        });
        managerSelect.addEventListener("change", () => {
          managerPick += 1; // chosen by hand: a late answer about the customer changes nothing
          managerByHand = Boolean(managerSelect.value);
          selectedManager = (managers || []).find((m) => m.id === Number(managerSelect.value)) || null;
        });
      }

      overlay.querySelector("#payment-add-form").addEventListener("submit", (e) => {
        e.preventDefault();
        submit(false);
      });
    }

    function openCustomerPicker() {
      const picker = document.createElement("div");
      picker.className = "sheet-overlay";
      picker.innerHTML = `
        <div class="sheet">
          <h2>${t("select_customer")}</h2>
          <input type="search" id="payment-customer-search" placeholder="${t("search_customers")}" aria-label="${t("search_customers")}" autofocus />
          <div class="card-list" id="payment-customer-results" style="margin:12px 0; height:45vh; overflow-y:auto;"></div>
          <div class="sheet-actions">
            <button type="button" class="btn" id="payment-customer-cancel">${t("cancel")}</button>
          </div>
        </div>
      `;
      document.body.appendChild(picker);
      activateDialog(picker);
      picker.addEventListener("click", (e) => e.target === picker && picker.remove());
      picker.querySelector("#payment-customer-cancel").addEventListener("click", () => picker.remove());

      const searchEl = picker.querySelector("#payment-customer-search");
      installInlineClearButton(searchEl);
      const resultsEl = picker.querySelector("#payment-customer-results");
      let seq = 0;

      async function search(query) {
        const mySeq = ++seq;
        resultsEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
        let results;
        try {
          results = await api.listCustomers(query ? { search: query, limit: 30, closed: 1 } : { limit: 30 }); // a closed customer may still pay its debt (found by name)
        } catch (err) {
          if (mySeq === seq) resultsEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
          return;
        }
        if (mySeq !== seq) return;
        if (!results.length) {
          resultsEl.innerHTML = `<p class="empty-state">${escapeHtml(noCustomersFoundText(query))}</p>`;
          return;
        }
        resultsEl.innerHTML = results
          .slice(0, 30)
          .map(
            (c) => `
          <button type="button" class="card" style="text-align:left; width:100%;" data-customer-id="${c.id}">
            <strong>${escapeHtml(c.name)}</strong>${c.closed_at ? ` <span class="badge">${t("customer_closed_tag")}</span>` : ""}
            ${c.erp_customer_id ? `<div class="muted">${t("customer_id_label")}${labelColon()}${escapeHtml(c.erp_customer_id)}</div>` : ""}
          </button>`
          )
          .join("");
        resultsEl.querySelectorAll("[data-customer-id]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const customer = results.find((c) => c.id === Number(btn.dataset.customerId));
            selectedCustomer = customer;
            picker.remove();
            overlay.querySelector("#payment-pick-customer").textContent = customer.name;
            // a warning or an error was about the customer before
            for (const id of ["#payment-add-warn", "#payment-add-error"]) {
              overlay.querySelector(id).hidden = true;
              overlay.querySelector(id).textContent = "";
            }
            pickManagerOf(customer);
          });
        });
      }

      let debounceTimer = null;
      searchEl.addEventListener("input", () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => search(searchEl.value.trim()), 200);
      });
      search("");
    }

    async function submit(confirmDuplicate, { noProofOk = false } = {}) {
      const errorEl = overlay.querySelector("#payment-add-error");
      const warnEl = overlay.querySelector("#payment-add-warn");
      errorEl.hidden = true;
      if (!selectedCustomer) {
        errorEl.textContent = t("payment_customer_required");
        errorEl.hidden = false;
        return;
      }
      // Rounded here, not just step="1" on the input -- a decimal amount
      // used to silently block the browser's own native form submission
      // with no visible error at all.
      const amount = Math.round(Number(overlay.querySelector("#payment-amount-input").value));
      if (!Number.isFinite(amount) || amount <= 0) {
        errorEl.textContent = t("payment_amount_required");
        errorEl.hidden = false;
        return;
      }
      const chosenDate = overlay.querySelector("#payment-date-input").value;
      if (chosenDate && chosenDate > formatDateInput(new Date(Date.now() + 86400000))) {
        errorEl.textContent = t("payment_date_future");
        errorEl.hidden = false;
        return;
      }
      if (canSubmitPaymentsForOthers(state.user.role) && !selectedManager) {
        errorEl.textContent = t("payment_manager_required");
        errorEl.hidden = false;
        return;
      }
      // the signature is for the amount the customer saw: a changed amount needs a new signature
      if (customerSignature && customerSignature.amount !== amount) {
        customerSignature = null;
        wireProof();
        errorEl.textContent = t("pay_sign_again");
        errorEl.hidden = false;
        return;
      }
      // A rep without the customer's proof: one inline warning (no pop-up), then "Save anyway" (the check-in rule).
      const isRep = state.user.role === "sales_manager";
      if (isRep && !customerSignature && !slipPhotos.length && !noProofOk && !warnedNoProof) {
        warnedNoProof = true;
        warnEl.innerHTML = `<p>${t("pay_no_proof_warning")}</p><button type="button" class="btn btn-block" id="pay-save-anyway">${t("pay_save_anyway")}</button>`;
        warnEl.hidden = false;
        warnEl.querySelector("#pay-save-anyway").addEventListener("click", () => submit(confirmDuplicate, { noProofOk: true }));
        return;
      }
      const submitBtn = overlay.querySelector("#payment-add-submit");
      submitBtn.disabled = true;

      const entry = {
        customerId: selectedCustomer.id,
        customerName: selectedCustomer.name,
        amount,
        paymentDate: overlay.querySelector("#payment-date-input").value || formatDateInput(new Date()),
        note: overlay.querySelector("#payment-note-input").value.trim() || undefined,
        salesManagerId: canSubmitPaymentsForOthers(state.user.role) && selectedManager ? selectedManager.id : undefined,
        clientRef: pendingSubmit?.clientRef || `${state.user.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        confirmDuplicate,
        slipPhotos: slipPhotos.map((p) => p.bytes),
        customerSignature: customerSignature?.bytes ?? null,
        repSignature: repSignaturePending,
      };
      pendingSubmit = entry;
      const withProof = entry.slipPhotos.length || entry.customerSignature || entry.repSignature;

      const done = () => {
        overlay.remove();
        if (repSignaturePending) clearPendingOwnSignature();
        // without signal the list keeps what it shows (a reload would only fail); it refreshes once the payment is sent
        if (!navigator.onLine) return;
        notifyPaymentsChanged();
        loadWallets();
        load();
      };
      try {
        if (!navigator.onLine) throw new TypeError("offline");
        if (withProof) await api.createPaymentForm(paymentForm(entry));
        else
          await api.createPayment({
            customer_id: entry.customerId,
            amount_amd: entry.amount,
            payment_date: entry.paymentDate,
            note: entry.note,
            client_ref: entry.clientRef,
            confirm_duplicate: confirmDuplicate,
            ...(entry.salesManagerId ? { sales_manager_id: entry.salesManagerId } : {}),
          });
        done();
      } catch (err) {
        if (err.status === 409 && err.body?.error === "duplicate_warning") {
          // inline, no confirm() (owner: no "are you sure?" pop-ups)
          warnEl.innerHTML = `<p><strong>${t("duplicate_payment_warning")}</strong> ${t("duplicate_payment_warning_body")}</p><button type="button" class="btn btn-block" id="pay-dup-anyway">${t("pay_record_anyway")}</button>`;
          warnEl.hidden = false;
          warnEl.querySelector("#pay-dup-anyway").addEventListener("click", () => submit(true, { noProofOk: true }));
          submitBtn.disabled = false;
          return;
        }
        // no signal: the payment waits on the phone (with its photos and signature) and is sent when the signal is back
        // refused because the customer is no longer his: the money is kept there too, with the reason, or closing this sheet would lose it
        const refused = isRefusedMoney(err, entry.amount);
        if (isNoSignal(err) || refused) {
          try {
            // no signal: "record anyway" as always (the background send cannot ask); a slow answer / 502 / update: the rep's own choice,
            // and a duplicate warning then waits in the waiting-to-send sheet with "Record anyway" (offlineQueue.js)
            await enqueuePayment({ ...entry, confirmDuplicate: err instanceof TypeError ? true : confirmDuplicate, ...(refused ? keepRefused(err) : {}) });
            showToast(t(refused ? "money_refused_kept" : "pay_saved_offline"), refused ? { ms: 8000 } : undefined);
            done();
          } catch (queueErr) {
            showError(queueErr.message);
            submitBtn.disabled = false;
          }
          return;
        }
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        submitBtn.disabled = false;
      }
    }

    paintForm();
  }

  // everything asked at once, shown together
  showWhenReady(root.querySelector(".detail-view"), [loadTurn(), loadWallets(), new Promise((resolve) => load({ onFirst: resolve }).then(resolve, resolve))]);

  if (focusPaymentId) openPaymentDetail(Number(focusPaymentId));

  const cleanup = () => {
    document.removeEventListener("visibilitychange", onVisible);
    deskQuery.removeEventListener("change", onDeskChange);
    clearTimeout(searchDebounce);
  };
  cleanup.onRestore = () => {
    refreshIfStale(0);
    if (reopenPaymentId) openPaymentDetail(reopenPaymentId);
    reopenPaymentId = null;
  };
  return cleanup;
}

// Payments' search bar was still the older plain-input-plus-separate-button
// layout every other list screen has already moved off of (see
// enhanceCustomers/enhanceOrders above) -- reported as not matching
// Customers/Activity and the filter icon sitting outside the search field
// instead of inside it. Same reparent-in-place approach: the button
// already exists in payments.js's own markup (so their click
// handlers survive being moved, DOM listeners aren't lost on reparenting),
// this just wraps them into the shared combined-search look.
function enhancePayments(root) {
  const input = root.querySelector("#payment-search");
  const toolbar = input?.closest(".list-toolbar");
  if (!input || !toolbar) return;

  if (!toolbar.dataset.unifiedPaymentsSearch) {
    toolbar.dataset.unifiedPaymentsSearch = "true";
    toolbar.classList.add("activity-search-combined", "payments-search-combined");
    const actions = document.createElement("div");
    actions.className = "activity-search-actions payments-search-actions";
    toolbar.appendChild(actions);

    const filterBtn = toolbar.querySelector("#payment-filter-btn");
    if (filterBtn) {
      const wrap = document.createElement("div");
      wrap.className = "activity-icon-dropdown payments-filter-wrap";
      actions.appendChild(wrap);
      wrap.append(filterBtn);
      filterBtn.classList.remove("icon-btn");
      filterBtn.classList.add("activity-search-filter-btn");
      filterBtn.innerHTML = icons.filter; // the menu filters by receipt and sorts; it chooses no people
    }
  }

  const actions = toolbar.querySelector(":scope > .activity-search-actions");
  installClearButton(input, toolbar, actions);
}

// A payment's history in the reader's language (owner, 2026-12-07; same as the order timeline): each step says what happened (Submitted,
// Approved, Rejected, back to waiting), then when, who, and a note. The server writes its own notes in English: the known ones are
// translated, a note that only repeats the step is left out, and a person's own words (why it was rejected or reopened) stay as typed.
function paymentStepLabel(h) {
  if (!h.old_status && h.new_status === "pending") return t("pay_hist_submitted");
  if (/^Amount corrected: /.test(h.reason ?? "")) return t("pay_hist_corrected");
  if (/^Recorded in Cashflow: /.test(h.reason ?? "")) return t("rec_yes");
  if (/^Taken out of Cashflow \(/.test(h.reason ?? "")) return t("rec_out_done");
  if (h.old_status && h.new_status === "pending") return t("pay_hist_reopened");
  return t(`payment_status_${h.new_status}`);
}
const PAY_HISTORY_SAME = new Set(["Submitted", "Approved"]);
const PAY_HISTORY_PATTERNS = [
  [/^Amount corrected: (\d+) -> (\d+)\. ([\s\S]*)$/, "pay_hist_amount"],
  [/^Recorded in Cashflow: ([\s\S]*)$/, null],
  [/^Taken out of Cashflow \(([\s\S]*?)\): ([\s\S]*)$/, null],
  [/^From ERP \(payment found in the workbook\)$/, "pay_hist_from_erp"],
  [/^Cash handoff #(\d+) confirmed$/, "pay_hist_handoff_confirmed"],
  [/^Cash handoff #(\d+) recorded in the Excel \(Balance\)$/, "pay_hist_handoff_excel"],
];
function paymentHistoryNote(reason) {
  const text = String(reason ?? "").trim();
  if (!text || PAY_HISTORY_SAME.has(text)) return "";
  for (const [re, key] of PAY_HISTORY_PATTERNS) {
    const m = text.match(re);
    if (m && key === null) return m.slice(1).join(" · "); // the desk, and why (the label says the rest)
    if (m && key === "pay_hist_amount") return t(key).replace("{from}", () => formatAmd(Number(m[1]))).replace("{to}", () => formatAmd(Number(m[2]))).replace("{why}", () => m[3]);
    if (m) return t(key).replace("{n}", () => m[1] ?? "");
  }
  return text;
}
