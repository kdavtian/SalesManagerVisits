// Cashflow (owner, 2026-10-23): every money movement of the company, the Excel Cashflow sheet inside the app.
// Phase 1: the ledger comes from Excel (bot push or the workbook uploaded here), shown structured and searchable: balances per account, money
// in / out per category (moves between our own accounts are not counted), and the list of movements. Admin / CEO / accountant / operations director.
import { refreshOnPull } from "../pullRefresh.js";
import { api } from "../api.js";
import { canRecordBankPayments } from "../shared/roles.js";
import { state } from "../state.js";
import { moneyTabsHtml, setMoneyCount, wireMoneyTabs } from "../moneyPages.js";
import { t } from "../i18n.js";
import { catName } from "../cashCategoryNames.js";
import { activateDialog, activateCombobox, escapeHtml, formatDateDMY, formatDateTime, showToast, formatDuration, bindAmdInput, parseAmd } from "../util.js";
import { openBankSheet } from "../bankStatements.js";
import { periodLabel, periodKey, periodAria, tapPeriod, periodDates } from "../periodButtons.js";
import { openTriStateTreeSheet } from "../regionTree.js";
import { FILTER_ICONS } from "../filterIcons.js";
import { icons } from "../icons.js";
import { searchMatches } from "../shared/searchQuery.js";
import { PURCHASE_COST_KINDS } from "../shared/purchaseCostAllocation.js";
// plan step C6: a Goods & import expense linked to the purchase cost it paid
import { askPartner, linkErrorText, pickPurchase, purchaseLineText } from "../purchaseCashLink.js";

const BASES = ["today", "week", "month", "quarter", "year"];
const KINDS = ["income", "expense", "owner", "internal"];
const PAGE = 50;

const nf = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");
const money = (n, currency = "AMD") => (currency === "USD" ? `$${nf(n)}` : nf(n));
const fill = (key, vars) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), t(key));
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export async function renderCashflow(root, navigate) {
  // dir: "" = all, "in" / "out" = the In / Out card tapped; custom = { from, to } when the calendar tab is chosen.
  const st = { base: "month", previous: false, all: false, custom: null, q: "", account: "", categories: [], dir: "", channel: null };
  let meta = null;
  let seq = 0;
  let entries = [];
  let hasMore = false;
  let payChecks = []; // "Check with Cashflow" (plan X2): refreshPayChecks below
  let payChecksLoad = Promise.resolve();

  root.innerHTML = `
    <div class="cf-view">
      <div class="cf-head">
        <h1>${t("cf_title")} <span role="button" tabindex="0" class="settings-inline-hint-icon" id="cf-hint-btn" aria-expanded="false" aria-controls="cf-hint-text" aria-label="${t("more_info")}">!</span></h1>
        <div class="cf-head-actions">
          <button type="button" class="btn" id="cf-requests" hidden>${t("cf_requests")} <span class="count-badge" id="cf-requests-badge"></span></button>
          <button type="button" class="btn" id="cf-bank" hidden>${t("bk_btn")} <span class="count-badge" id="cf-bank-badge" hidden></span></button>
          <button type="button" class="btn cf-gear" id="cf-settings" aria-label="${escapeHtml(t("cf_settings"))}" title="${escapeHtml(t("cf_settings"))}" hidden>${icons.settings}</button>
          <button type="button" class="btn btn-primary" id="cf-add" hidden>${t("cf_add")}</button>
        </div>
      </div>
      ${moneyTabsHtml("cashflow", "moves")}
      <p class="muted cf-note" id="cf-hint-text" hidden>${t("cf_hint_internal")}</p>
      <div class="cf-periods" role="tablist" id="cf-periods"></div>
      <div class="cf-custom" id="cf-custom" hidden>
        <label>${t("date_from")}<input type="date" id="cf-from" /></label>
        <label>${t("date_to")}<input type="date" id="cf-to" /></label>
      </div>
      <div id="cf-summary"></div>
      <button type="button" class="card cf-tenders" id="cf-tenders" hidden></button>
      <div id="cf-twins" role="status" hidden></div>
      <div id="cf-paychecks" role="status" hidden></div>
      <div class="cf-body">
      <div class="cf-side">
      <h2 class="section-title">${t("cf_accounts")}</h2>
      <div id="cf-accounts" class="cf-accounts"></div>
      <h2 class="section-title">${t("cf_categories")}</h2>
      <div id="cf-categories"></div>
      </div>
      <div class="cf-main">
      <h2 class="section-title">${t("cf_entries")}</h2>
      <div class="activity-search-combined cf-search">
        <input type="search" id="cf-q" placeholder="${escapeHtml(t("cf_search"))}" aria-label="${escapeHtml(t("cf_search"))}" autocomplete="off" />
        <div class="activity-search-actions">
          <button type="button" class="activity-search-filter-btn" id="cf-cat-btn" aria-label="${escapeHtml(t("cf_filter_categories"))}" title="${escapeHtml(t("cf_filter_categories"))}">${FILTER_ICONS.category}<span class="activity-search-filter-dot" aria-hidden="true" hidden></span></button>
        </div>
      </div>
      <div id="cf-list"></div>
      <button type="button" class="btn btn-block" id="cf-more" hidden>${t("cf_more")}</button>
      <p class="muted cf-foot" id="cf-foot"></p>
      <p class="cf-no-rate" id="cf-no-rate" role="status" hidden></p>
      <p class="muted cf-foot" id="cf-rate-filled" hidden></p>
      </div>
      </div>
      <input type="file" id="cf-file" accept=".xlsx,.xlsm" hidden />
      <p class="form-error" id="cf-error" hidden></p>
    </div>`;
  const $ = (id) => root.querySelector(id);
  const errorEl = $("#cf-error");
  wireMoneyTabs(root, navigate);
  // bank lines the app could not give to a customer (only who records bank payments has the tab)
  if (canRecordBankPayments(state.user.role)) api.getPay2Setup().then((s) => setMoneyCount(root, "todo", s.unspecified), () => {});

  const range = () => {
    if (st.all) return {};
    if (st.custom) return st.custom.from && st.custom.to ? { from: st.custom.from, to: st.custom.to } : {};
    const d = periodDates(periodKey(st.base, st.previous), localToday());
    return d ? { from: d.from, to: d.to } : {};
  };
  const common = () => ({ ...range(), ...(st.account ? { account: st.account } : {}) });

  // -- the period row: Today .. Year, All, and a calendar tab for any other dates --
  function paintPeriods() {
    const tab = (key, active, label, aria, extra = "") =>
      `<button type="button" role="tab" aria-selected="${active}" class="cf-period ${active ? "cf-period-active" : ""} ${extra}" data-base="${key}" aria-label="${escapeHtml(aria)}">${label}</button>`;
    $("#cf-periods").innerHTML =
      BASES.map((b) => {
        const active = !st.all && !st.custom && st.base === b;
        const prev = active && st.previous;
        return tab(b, active, escapeHtml(periodLabel(b, prev)), active ? periodAria(b, prev) : periodLabel(b), prev ? "period-prev" : "");
      }).join("") +
      // "All" and the calendar share the last cell of the 3-column grid, so Armenian labels never push a lone button onto a 3rd line
      `<div class="cf-period-pair">${tab("all", st.all, escapeHtml(t("cf_period_all")), t("cf_period_all"))}${tab("custom", Boolean(st.custom), icons.calendar, t("cf_custom"), "cf-period-icon")}</div>`;
    $("#cf-custom").hidden = !st.custom;
    root.querySelector(".cf-period-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // -- In / Out / Net: three filter cards with the number of movements in the corner --
  function paintSummary(sum) {
    const net = sum.in_amd - sum.out_amd;
    const card = (dir, label, value, klass, n) =>
      `<button type="button" class="cf-sum-card ${st.dir === dir ? "cf-sum-active" : ""}" data-dir="${dir}" aria-pressed="${st.dir === dir}">
        <span class="cf-sum-top"><span class="cf-sum-label">${label}</span><span class="cf-sum-count" aria-label="${escapeHtml(fill("cf_count_aria", { n }))}">${nf(n)}</span></span>
        <strong class="${klass}">${value}</strong></button>`;
    $("#cf-summary").innerHTML = `<div class="cf-sum">
      ${card("in", t("cf_in"), nf(sum.in_amd), "cf-in", sum.n_in)}
      ${card("out", t("cf_out"), nf(sum.out_amd), "cf-out", sum.n_out)}
      ${card("", t("cf_net"), `${net < 0 ? "−" : ""}${nf(Math.abs(net))}`, net >= 0 ? "cf-in" : "cf-out", sum.n_in + sum.n_out)}
    </div>`;
  }

  // -- account cards: tap = only that account (marked), tap again or tap the total = every account --
  function paintAccounts() {
    const rate = meta.usd_rate;
    const live = meta.accounts.filter((a) => a.balances.some((b) => Math.abs(b.balance) > 0.5) || String(a.id) === st.account);
    const totalAmd = live.reduce((s, a) => s + a.balances.reduce((x, b) => x + (b.currency === "USD" ? b.balance * (rate ?? 0) : b.balance), 0), 0);
    const card = (id, name, lines, klass = "") => {
      const active = id === "" ? !st.account : String(id) === st.account;
      return `<button type="button" class="cf-account ${klass} ${active ? "cf-account-active" : ""}" data-account="${id}" aria-pressed="${active}"><span class="cf-account-name">${escapeHtml(name)}</span>${lines.map((l) => `<span class="cf-account-bal ${l.neg ? "cf-out" : ""}">${escapeHtml(l.text)}</span>`).join("")}</button>`;
    };
    $("#cf-accounts").innerHTML =
      card("", t("cf_total_balance"), [{ text: `${totalAmd < 0 ? "−" : ""}${nf(Math.abs(totalAmd))}`, neg: totalAmd < 0 }], "cf-account-total") +
      live
        .map((a) => {
          const lines = a.balances.filter((b) => Math.abs(b.balance) > 0.5).map((b) => ({ text: `${b.balance < 0 ? "−" : ""}${money(Math.abs(b.balance), b.currency)}${b.currency === "USD" ? " USD" : ""}`, neg: b.balance < 0 }));
          return card(a.id, a.name, lines.length ? lines : [{ text: "0" }]);
        })
        .join("");
    root.querySelector(".cf-account-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function paintCategories(sum) {
    const picked = new Set(st.categories.map(String));
    $("#cf-categories").innerHTML = KINDS.map((k) => {
      // within a kind, the rows of one category (group) stay together: "Running costs › Fuel"
      const rows = sum.by_category.filter((c) => c.kind === k && (c.in_amd || c.out_amd)).sort((a, b) => String(a.parent ?? a.name).localeCompare(String(b.parent ?? b.name)));
      // the customer payments, once tapped, open into what each sales direction collected (owner, 2026-12-06); a direction filters the list
      const channelsOf = (r) =>
        r.name.toLowerCase() === "oil order" && st.categories.length === 1 && picked.has(String(r.id)) && sum.oil_by_channel?.length
          ? `<div class="cf-cat-subs" role="group" aria-label="${escapeHtml(t("cf_by_channel"))}">${sum.oil_by_channel
              .map((c) => {
                const on = st.channel !== null && st.channel.toLowerCase() === c.channel.toLowerCase();
                return `<button type="button" class="cf-cat cf-cat-sub ${on ? "cf-cat-active" : ""}" data-channel="${escapeHtml(c.channel)}" aria-pressed="${on}"><span>${escapeHtml(c.channel || t("cf_no_channel"))} <small class="muted">${c.n}</small></span><span>${c.in_amd ? `<span class="cf-in">+${nf(c.in_amd)}</span>` : ""}${c.out_amd ? `<span class="cf-out">−${nf(c.out_amd)}</span>` : ""}</span></button>`;
              })
              .join("")}</div>`
          : "";
      if (!rows.length) return "";
      const kin = rows.reduce((s, r) => s + r.in_amd, 0);
      const kout = rows.reduce((s, r) => s + r.out_amd, 0);
      return `<details class="cf-kind" ${k === "internal" ? "" : "open"}>
        <summary><span>${t(`cf_kind_${k}`)}</span><span class="cf-kind-total">${kin ? `<span class="cf-in">+${nf(kin)}</span>` : ""}${kout ? `<span class="cf-out">−${nf(kout)}</span>` : ""}</span></summary>
        ${rows
          .map((r) => `<button type="button" class="cf-cat ${picked.has(String(r.id)) ? "cf-cat-active" : ""}" data-category="${r.id}" aria-pressed="${picked.has(String(r.id))}"><span>${r.parent ? `<small class="muted">${escapeHtml(catName(r.parent))} › </small>` : ""}${escapeHtml(catName(r.name))} <small class="muted">${r.n}</small></span><span>${r.in_amd ? `<span class="cf-in">+${nf(r.in_amd)}</span>` : ""}${r.out_amd ? `<span class="cf-out">−${nf(r.out_amd)}</span>` : ""}</span></button>${channelsOf(r)}`)
          .join("")}
      </details>`;
    }).join("");
  }

  function paintCategoryButton() {
    const btn = $("#cf-cat-btn");
    const on = st.categories.length > 0;
    btn.classList.toggle("activity-search-filter-btn-active", on);
    btn.querySelector(".activity-search-filter-dot").hidden = !on;
    btn.setAttribute("aria-label", on ? `${t("cf_filter_categories")} · ${fill("cf_cat_selected", { n: st.categories.length })}` : t("cf_filter_categories"));
  }

  function rowHtml(e) {
    const neg = e.amount < 0;
    const who = e.customer_name || (e.erp_customer_id ? `#${e.erp_customer_id}` : "");
    const sub = [e.account, who, e.info || e.ref].filter(Boolean).join(" · ");
    // the purchase cost this row paid (C6)
    const paidFor = e.purchase_id ? `<span class="cf-row-purchase">${escapeHtml(purchaseLineText({ invoice_no: e.purchase_no, invoice_id: e.purchase_id, kind: e.purchase_kind }))}</span>` : "";
    return `<button type="button" data-entry="${e.id}" class="cf-row">
      <div class="cf-row-main"><strong>${escapeHtml(catName(e.category) || "—")}</strong>${e.category_kind === "internal" ? `<span class="badge badge-neutral">${t("cf_kind_internal_short")}</span>` : ""}${e.payment_id ? `<span class="badge badge-success">${t("cf_from_payment")}</span>` : e.origin !== "excel" ? `<span class="badge badge-info">${t("cf_manual")}</span>` : ""}${e.bank_ok ? `<span class="badge badge-success" title="${escapeHtml(t("bk_matched"))}">✓ ${t("bk_bank_ok")}</span>` : ""}<span class="muted cf-row-sub">${escapeHtml(sub)}</span>${paidFor}</div>
      <div class="cf-row-amt ${neg ? "cf-out" : "cf-in"}">${neg ? "−" : "+"}${money(Math.abs(e.amount), e.currency)}${e.currency === "USD" ? `<small class="muted">${nf(Math.abs(e.amount_amd))}</small>` : ""}</div>
    </button>`;
  }

  function paintList() {
    const byDay = new Map();
    for (const e of entries) {
      if (!byDay.has(e.date)) byDay.set(e.date, []);
      byDay.get(e.date).push(e);
    }
    $("#cf-list").innerHTML = entries.length
      ? [...byDay.entries()].map(([d, list]) => `<div class="cf-day"><div class="list-group-heading">${escapeHtml(formatDateDMY(d))}</div>${list.map(rowHtml).join("")}</div>`).join("")
      : `<p class="muted">${t("cf_none")}</p>`;
    $("#cf-more").hidden = !hasMore;
  }

  function listParams(offset = 0) {
    return {
      ...common(),
      ...(st.categories.length ? { categories: st.categories.join(",") } : {}),
      ...(st.q ? { q: st.q } : {}),
      ...(st.channel !== null ? { channel: st.channel } : {}),
      ...(st.dir ? { dir: st.dir, real: "1" } : {}),
      limit: PAGE,
      offset,
    };
  }

  // The list and the In / Out / Net cards (the cards count everything filtered except the card itself).
  async function reloadList() {
    const my = ++seq;
    try {
      const r = await api.getCashEntries(listParams(0));
      if (my !== seq) return;
      entries = r.entries;
      hasMore = r.has_more;
      paintSummary(r);
      paintList();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }

  let sumSeq = 0;
  let lastSummary = null;
  async function loadSummary() {
    const my = ++sumSeq;
    const sum = await api.getCashSummary(common());
    if (my !== sumSeq) return;
    lastSummary = sum;
    paintCategories(sum);
  }

  // another period or account: the direction chosen under the customer payments may not exist there, so it is let go
  const reloadScope = () => {
    st.channel = null;
    return reload();
  };

  async function reload() {
    errorEl.hidden = true;
    paintPeriods();
    paintCategoryButton();
    const asOf = range().to;
    try {
      const [m] = await Promise.all([api.getCashMeta(asOf ? { as_of: asOf } : {}), loadSummary(), reloadList()]);
      meta = m;
      paintAccounts();
      paintFoot();
      $("#cf-add").hidden = !meta.can_edit;
      // the tender deposits still to get back: always there for who edits (a new one starts here)
      $("#cf-tenders").hidden = !meta.tenders || (!meta.can_edit && !meta.tenders.n);
      $("#cf-tenders").innerHTML = `<span>${escapeHtml(t("tn_title"))}${meta.tenders?.owed_amd ? ` <small class="muted">${escapeHtml(t("tn_owed"))}</small>` : ""}</span><strong>${meta.tenders?.owed_amd ? escapeHtml(nf(meta.tenders.owed_amd)) : "›"}</strong>`;
      $("#cf-settings").hidden = !meta.can_manage_categories && !meta.can_edit;
      $("#cf-bank").hidden = !meta.can_edit;
      $("#cf-requests").hidden = !meta.pending_requests;
      $("#cf-requests-badge").textContent = String(meta.pending_requests || "");
      refreshBankBadge();
      payChecksLoad = refreshPayChecks();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }

  // The red number on "Bank": statement lines that have no ledger row yet.
  async function refreshBankBadge() {
    if (!meta?.can_edit) return;
    try {
      const r = await api.getBankLines({ limit: 1 });
      const n = r.counts?.unmatched ?? 0;
      $("#cf-bank-badge").textContent = String(n);
      $("#cf-bank-badge").hidden = !n;
    } catch {
      /* the badge is a hint only */
    }
  }
  $("#cf-bank").addEventListener("click", () => openBankSheet(meta, () => reload()));
  const openTenders = async (start = {}) => (await import("./tenders.js")).openTenders({ meta, start, onChanged: () => reload() });
  $("#cf-tenders").addEventListener("click", () => openTenders());

  // ---- "Check with Cashflow" (plan X2): approved rep payments the app did not record, because the customer has rows she typed herself
  // near the day. She answers each: these rows of mine hold it ("Already in Cashflow"), or it is other money ("Add a row").
  async function refreshPayChecks() {
    const box = $("#cf-paychecks");
    if (!meta?.can_edit) {
      box.hidden = true;
      return;
    }
    try {
      payChecks = (await api.getPaymentChecks()).checks ?? [];
    } catch {
      payChecks = []; // the card is a hint only
    }
    box.hidden = !payChecks.length;
    box.innerHTML = payChecks.length
      ? `<button type="button" class="cf-twins-btn" id="cf-paychecks-open"><span>! ${escapeHtml(fill("cf_pc_count", { n: payChecks.length }))}</span><strong>${escapeHtml(t("cf_twins_check"))} ›</strong></button>`
      : "";
  }
  function openPayChecks() {
    const overlay = openSheet(`<h2>${t("cf_pc_title")}</h2><p class="muted cf-twins-hint">${escapeHtml(t("cf_pc_hint"))}</p><div id="cf-pc-list"></div>`, "cf-twins-sheet cf-pc-sheet");
    const listEl = overlay.querySelector("#cf-pc-list");
    const paint = () => {
      if (!payChecks.length) return overlay.remove();
      listEl.innerHTML = payChecks
        .map(
          (c) => `<div class="cf-twin cf-pc" data-pc="${c.id}">
            <div class="cf-twin-main"><span><strong>${escapeHtml(c.customer_name || "—")}</strong><span class="muted cf-row-sub">${escapeHtml([formatDateDMY(c.date), c.rep_name, `app ${c.id}`].filter(Boolean).join(" · "))}</span></span><span class="cf-row-amt cf-in">+${money(c.amount, "AMD")}</span></div>
            ${c.reason === "before_stop" ? `<p class="cf-pc-note">${escapeHtml(t("cf_pc_before_stop"))}</p>${c.excel?.length ? `<p class="muted cf-pc-pick">${escapeHtml(t("cf_pc_excel"))}: ${escapeHtml(c.excel.map((x) => `${formatDateDMY(x.date)} · ${nf(x.amount)}`).join("; "))}</p>` : ""}` : ""}
            ${c.rows.length ? `<p class="muted cf-pc-pick">${escapeHtml(t("cf_pc_pick"))}</p>` : ""}
            ${c.rows
              .map(
                (r) => `<label class="cf-pc-row"><input type="checkbox" value="${r.id}" /><span>${escapeHtml(formatDateDMY(r.date))} · +${money(r.amount, "AMD")}${r.free < r.amount ? ` <small class="muted">${escapeHtml(fill("cf_pc_free", { a: nf(r.free) }))}</small>` : ""}${r.info ? `<br /><small class="muted">${escapeHtml(r.info)}</small>` : ""}</span></label>`
              )
              .join("")}
            <p class="form-error" hidden></p>
            <div class="cf-twin-actions">${c.reason === "before_stop" ? `<button type="button" class="btn" data-pc-excel="${c.id}">${t("cf_pc_in_excel")}</button>` : ""}${c.rows.length ? `<button type="button" class="btn" data-pc-in="${c.id}">${t("cf_pc_in")}</button>` : ""}<button type="button" class="btn btn-primary" data-pc-add="${c.id}">${t("cf_pc_add")}</button></div>
          </div>`
        )
        .join("");
    };
    listEl.addEventListener("click", async (ev) => {
      const btn = ev.target.closest("[data-pc-in], [data-pc-add], [data-pc-excel]");
      if (!btn) return;
      const card = btn.closest("[data-pc]");
      const err = card.querySelector(".form-error");
      const rowIds = [...card.querySelectorAll("input[type=checkbox]:checked")].map((x) => Number(x.value));
      if (btn.dataset.pcIn && !rowIds.length) {
        err.textContent = t("cf_pc_pick");
        err.hidden = false;
        return;
      }
      btn.disabled = true;
      try {
        const body = btn.dataset.pcIn ? { decision: "in_cashflow", row_ids: rowIds } : btn.dataset.pcExcel ? { decision: "in_excel" } : { decision: "add_row" };
        await api.decidePaymentCheck(card.dataset.pc, body);
        showToast(t("cf_saved"));
        await reload();
        await payChecksLoad; // the list as it is now: a decided payment leaves the sheet
        paint();
      } catch (er) {
        err.textContent = er.message;
        err.hidden = false;
        btn.disabled = false;
      }
    });
    paint();
  }
  $("#cf-paychecks").addEventListener("click", (e) => e.target.closest("#cf-paychecks-open") && openPayChecks());

  function paintFoot() {
    const s = meta.last_sync;
    const ago = s ? formatDuration(Math.round((Date.now() - new Date(s.at).getTime()) / 60000)) : "";
    $("#cf-foot").textContent = s ? fill("cf_synced", { t: ago, n: s.rows_in }) + (meta.usd_rate ? ` · ${fill("cf_usd_note", { rate: meta.usd_rate })}` : "") : t("cf_never_synced");
    // dollar rows of the Excel sheet with no rate (plan 0.9): counted as 0 AMD until the accountant types the rate; which Excel rows
    const warn = $("#cf-no-rate");
    const nr = meta.no_rate;
    warn.hidden = !nr?.n;
    if (nr?.n) warn.textContent = `! ${fill("cf_no_rate", { n: nr.n })}${nr.excel_rows?.length ? ` ${fill("cf_no_rate_rows", { rows: nr.excel_rows.join(", ") + (nr.n > nr.excel_rows.length ? "…" : "") })}` : ""}`;
    // rows made in the app that Excel now holds too: one line here, the check itself in a sheet (openTwins)
    const twins = $("#cf-twins");
    const tw = meta.excel_twins;
    twins.hidden = !tw?.n;
    twins.innerHTML = tw?.n ? `<button type="button" class="cf-twins-btn" id="cf-twins-open"><span>! ${escapeHtml(fill("cf_twins", { n: tw.n }))}</span><strong>${escapeHtml(t("cf_twins_check"))} ›</strong></button>` : "";
    const filled = $("#cf-rate-filled");
    filled.hidden = !s?.rows_rate_filled;
    if (s?.rows_rate_filled) filled.textContent = fill("cf_rate_filled", { n: s.rows_rate_filled });
  }

  // ---- one movement: details, history with date and time, edit / delete / request ---------------------------------------------------
  async function openDetails(id) {
    const overlay = openSheet(`<h2>${t("cf_details")}</h2><p class="loading-state" role="status">${t("loading")}</p>`);
    let d;
    try {
      d = await api.getCashEntry(id);
    } catch (err) {
      overlay.querySelector(".sheet").innerHTML = `<h2>${t("cf_details")}</h2><p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    const e = d.entry;
    const line = (label, value) => (value ? `<div class="cf-d-line"><span class="muted">${escapeHtml(label)}</span><span>${value}</span></div>` : "");
    const logLine = (l) =>
      `<li><span class="cf-log-when">${escapeHtml(formatDateTime(l.at, { year: true }))}</span> · <strong>${escapeHtml(t(`cf_log_${l.action}`))}</strong>${l.user_name ? ` · ${escapeHtml(l.user_name)}` : ""}${l.note ? `<br /><small class="muted">${escapeHtml(l.note)}</small>` : ""}</li>`;
    const neg = e ? e.amount < 0 : false;
    overlay.querySelector(".sheet").innerHTML = e
      ? `<div class="cf-d-head"><h2>${escapeHtml(catName(e.category) || t("cf_details"))}</h2><span class="cf-chip-static">${escapeHtml(formatDateDMY(e.date))}</span></div>
        <p class="cf-d-amount ${neg ? "cf-out" : "cf-in"}">${neg ? "−" : "+"}${money(Math.abs(e.amount), e.currency)}${e.currency === "USD" ? ` USD <small class="muted">${nf(Math.abs(e.amount_amd))}</small>` : ""}</p>
        <div class="cf-d-lines">
          ${line(t("cf_d_account"), escapeHtml(e.account || ""))}
          ${line(t("cf_d_customer"), e.erp_customer_id ? `${escapeHtml(e.customer_name || "")} <span class="muted">#${escapeHtml(e.erp_customer_id)}</span>` : "")}
          ${line(t("cf_d_channel"), escapeHtml(e.sales_rep || ""))}
          ${line(t("cf_d_note"), escapeHtml(e.info || ""))}
          ${line(t("cf_d_ref"), escapeHtml(e.ref || ""))}
          ${line(t("cf_d_rate"), e.currency === "USD" && e.fx_rate ? escapeHtml(String(e.fx_rate)) : "")}
          ${line(t("cf_d_source"), escapeHtml(t(`cf_src_${e.origin}`)))}
        </div>
        ${e.payment_id ? `<p class="muted cf-d-hint">${escapeHtml(t("cf_from_payment_hint"))}</p><button type="button" class="btn btn-block" id="cf-d-payment">${t("cf_open_payment")}</button>` : ""}
        ${e.expense_id ? `<p class="muted cf-d-hint">${escapeHtml(t("exp_row_hint"))}</p>` : ""}
        ${e.desk_move_id ? `<p class="muted cf-d-hint">${escapeHtml(t("rec_move_hint"))}</p>` : ""}
        ${e.customer_id ? `<button type="button" class="btn btn-block" id="cf-d-customer">${t("cf_open_customer")}</button>` : ""}
        ${d.purchase_link ? `<button type="button" class="btn btn-block cf-d-purchase" id="cf-d-purchase" aria-label="${escapeHtml(`${t("pcl_open_purchase")}: ${purchaseLineText(d.purchase_link)}`)}">${escapeHtml(purchaseLineText(d.purchase_link))}</button>` : ""}
        ${d.tender ? `<button type="button" class="btn btn-block" id="cf-d-tender">${escapeHtml(t("tn_one"))} ${escapeHtml(d.tender.code)}</button>` : ""}
        ${!d.tender && e.origin === "excel" && meta.excel_stopped && meta.is_management && !e.payment_id && e.currency === "AMD" ? `<button type="button" class="btn btn-block" id="cf-d-to-tender">${escapeHtml(t("tn_link"))}</button>` : ""}
        ${d.pending_request ? `<p class="cf-d-pending">${escapeHtml(fill("cf_request_waiting", { a: t(`cf_req_${d.pending_request.action}`) }))}${d.pending_request.reason ? ` · ${escapeHtml(d.pending_request.reason)}` : ""}</p>` : ""}
        ${d.right === "request" && !d.pending_request ? `<p class="muted cf-d-hint">${escapeHtml(fill("cf_too_old_hint", { n: meta.edit_window_days }))}</p>` : ""}
        <h3 class="cf-d-subtitle">${t("cf_history")}</h3>
        <ul class="cf-log">${d.log.length ? d.log.map(logLine).join("") : `<li class="muted">${escapeHtml(e.origin === "excel" ? t("cf_src_excel") : formatDateTime(e.created_at, { year: true }))}</li>`}</ul>
        <p class="form-error" id="cf-d-error" hidden></p>
        <div class="cf-request-box" id="cf-req-box" hidden>
          <label>${t("cf_request_reason")}<input id="cf-req-reason" maxlength="300" /></label>
          <button type="button" class="btn btn-primary btn-block" id="cf-req-send">${t("cf_request_send")}</button>
        </div>
        <div class="sheet-actions cf-d-actions">
          ${d.right === "now" ? `<button type="button" class="btn btn-danger" id="cf-d-del">${t("cf_delete_short")}</button><button type="button" class="btn btn-primary" id="cf-d-edit">${t("cf_edit")}</button>` : ""}
          ${d.right === "request" && !d.pending_request ? `<button type="button" class="btn btn-danger" id="cf-d-reqdel">${t("cf_request_delete")}</button><button type="button" class="btn btn-primary" id="cf-d-reqedit">${t("cf_request_edit")}</button>` : ""}
        </div>`
      : `<h2>${t("cf_details")}</h2><ul class="cf-log">${d.log.map(logLine).join("")}</ul>`;
    const fail = (m) => {
      const el = overlay.querySelector("#cf-d-error");
      el.textContent = m;
      el.hidden = false;
    };
    overlay.querySelector("[data-close]")?.addEventListener("click", () => overlay.remove());
    overlay.querySelector("#cf-d-payment")?.addEventListener("click", () => {
      overlay.remove();
      navigate(`#/payments/${e.payment_id}`);
    });
    overlay.querySelector("#cf-d-customer")?.addEventListener("click", () => {
      overlay.remove();
      navigate(`#/customers/${e.customer_id}`);
    });
    overlay.querySelector("#cf-d-tender")?.addEventListener("click", () => {
      overlay.remove();
      openTenders({ id: d.tender.id });
    });
    overlay.querySelector("#cf-d-to-tender")?.addEventListener("click", () => {
      overlay.remove();
      openTenders({ entry: e });
    });
    overlay.querySelector("#cf-d-purchase")?.addEventListener("click", () => {
      overlay.remove();
      navigate(`#/purchases?open=${d.purchase_link.invoice_id}`);
    });
    const withLink = { ...e, purchase_link: d.purchase_link ?? null };
    overlay.querySelector("#cf-d-edit")?.addEventListener("click", () => {
      overlay.remove();
      openEntrySheet(withLink, "now");
    });
    overlay.querySelector("#cf-d-reqedit")?.addEventListener("click", () => {
      overlay.remove();
      openEntrySheet(withLink, "request");
    });
    // a row that paid a purchase cost (C6): deleting it asks what happens to the cost, "Delete both" first
    const askLinked = () => (d.purchase_link ? askPartner(overlay.querySelector(".cf-d-actions"), "pcl_del_cash_q") : Promise.resolve("none"));
    let armed = false;
    let partner = null;
    overlay.querySelector("#cf-d-del")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      if (d.purchase_link) {
        partner = await askLinked();
        if (!partner) return;
      } else if (!armed) {
        armed = true;
        btn.textContent = t("cf_delete_confirm");
        return;
      }
      btn.disabled = true;
      try {
        await api.deleteCashEntry(e.id, d.purchase_link ? partner : null);
        overlay.remove();
        showToast(t("cf_saved"));
        await reload();
      } catch (er) {
        fail(linkErrorText(er) ?? er.message);
        btn.disabled = false;
      }
    });
    overlay.querySelector("#cf-d-reqdel")?.addEventListener("click", async () => {
      partner = await askLinked();
      if (!partner) return;
      overlay.querySelector("#cf-req-box").hidden = false;
      overlay.querySelector("#cf-req-reason").focus();
    });
    overlay.querySelector("#cf-req-send")?.addEventListener("click", async (ev) => {
      ev.currentTarget.disabled = true;
      try {
        await api.requestCashChange(e.id, { action: "delete", reason: overlay.querySelector("#cf-req-reason").value, ...(d.purchase_link ? { partner } : {}) });
        overlay.remove();
        showToast(t("cf_request_sent"));
        await reload();
      } catch (er) {
        fail(er.message);
        ev.currentTarget.disabled = false;
      }
    });
  }

  // ---- possibly entered twice (owner, 2026-12-06: "too confusing ... user should also be able to mark checked") ---------------------
  // One row per app movement that Excel holds too, with the two answers right on it: delete the app copy, or both are right.
  function openTwins() {
    const overlay = openSheet(`<h2>${t("cf_twins_title")}</h2><p class="muted cf-twins-hint">${escapeHtml(t("cf_twins_hint"))}</p><div id="cf-twins-list"></div>`, "cf-twins-sheet");
    const listEl = overlay.querySelector("#cf-twins-list");
    const paint = () => {
      const rows = meta.excel_twins?.rows ?? [];
      if (!rows.length) return overlay.remove();
      listEl.innerHTML = rows
        .map(
          (r) => `<div class="cf-twin" data-twin="${r.id}">
            <button type="button" class="cf-twin-main" data-open="${r.id}"><span><strong>${escapeHtml(r.customer_name || catName(r.category) || "—")}</strong><span class="muted cf-row-sub">${escapeHtml([formatDateDMY(r.date), r.customer_name ? catName(r.category) : "", r.account].filter(Boolean).join(" · "))}</span></span><span class="cf-row-amt ${r.amount < 0 ? "cf-out" : "cf-in"}">${r.amount < 0 ? "−" : "+"}${money(Math.abs(r.amount), r.currency)}</span></button>
            <div class="cf-twin-actions"><button type="button" class="btn btn-danger" data-twin-del="${r.id}">${t("cf_twin_delete")}</button><button type="button" class="btn" data-twin-ok="${r.id}">${t("cf_twin_keep")}</button></div>
          </div>`
        )
        .join("");
    };
    listEl.addEventListener("click", async (ev) => {
      const open = ev.target.closest("[data-open]");
      if (open) {
        overlay.remove();
        return openDetails(open.dataset.open);
      }
      const btn = ev.target.closest("[data-twin-del], [data-twin-ok]");
      if (!btn) return;
      // deleting asks a second tap, as in the row's own sheet
      if (btn.dataset.twinDel && !btn.dataset.armed) {
        btn.dataset.armed = "1";
        btn.textContent = t("cf_delete_confirm");
        return;
      }
      btn.disabled = true;
      try {
        if (btn.dataset.twinOk) await api.markCashTwinOk(btn.dataset.twinOk);
        else await api.deleteCashEntry(btn.dataset.twinDel);
        showToast(t(btn.dataset.twinOk ? "cf_twin_kept" : "cf_saved"));
        await reload();
        paint();
      } catch (er) {
        // an older row is deleted through a request to management: the row's own sheet has it
        showToast(er.message);
        btn.disabled = false;
        if (er.body?.needs_request) {
          overlay.remove();
          openDetails(btn.dataset.twinDel);
        }
      }
    });
    paint();
  }

  // ---- requests waiting for management (management decides; the accountant sees their own) ----------------------------------------
  async function openRequests() {
    const overlay = openSheet(`<h2>${t("cf_requests")}</h2><div id="cf-req-list"><p class="loading-state" role="status">${t("loading")}</p></div>
`);
    const listEl = overlay.querySelector("#cf-req-list");
    const paint = async () => {
      const r = await api.getCashRequests();
      listEl.innerHTML = r.requests.length
        ? r.requests
            .map((q) => {
              const neg = q.amount < 0;
              return `<div class="cf-req">
                <button type="button" class="cf-row" data-open="${q.entry_id}">
                  <div class="cf-row-main"><strong>${escapeHtml(catName(q.category) || "—")} · ${escapeHtml(t(`cf_req_${q.action}`))}</strong>
                    <span class="muted cf-row-sub">${escapeHtml([formatDateDMY(q.date), q.account, q.info, q.requested_by_name, q.reason].filter(Boolean).join(" · "))}</span></div>
                  <div class="cf-row-amt ${neg ? "cf-out" : "cf-in"}">${q.amount == null ? "" : `${neg ? "−" : "+"}${money(Math.abs(q.amount), q.currency)}`}</div>
                </button>
                ${r.can_decide ? `<div class="cf-req-actions"><button type="button" class="btn" data-reject="${q.id}">${t("cf_reject")}</button><button type="button" class="btn btn-primary" data-approve="${q.id}">${t("cf_approve")}</button></div>` : ""}
              </div>`;
            })
            .join("")
        : `<p class="muted">${t("cf_requests_none")}</p>`;
    };
    listEl.addEventListener("click", async (ev) => {
      const open = ev.target.closest("[data-open]");
      const decide = ev.target.closest("[data-approve], [data-reject]");
      // Reject opens the request card: a denial needs a written reason, which the accountant receives (owner, 2026-11-08)
      if (decide?.dataset.reject) {
        location.hash = `#/requests/cashflow/${decide.dataset.reject}`;
        return;
      }
      if (decide) {
        decide.disabled = true;
        try {
          await api.decideCashRequest(decide.dataset.approve || decide.dataset.reject, decide.dataset.approve ? "approve" : "reject");
          showToast(t("cf_decided"));
          await paint();
          reload();
        } catch (er) {
          showToast(er.status === 409 ? t("cf_request_stale") : er.message);
          decide.disabled = false;
        }
      } else if (open) openDetails(open.dataset.open);
    });
    try {
      await paint();
    } catch (er) {
      listEl.innerHTML = `<p class="form-error">${escapeHtml(er.message)}</p>`;
    }
  }

  // ---- add / edit (owner, 2026-10-27): Add + date chip / account + currency chips / amount / category chip / customer + channel / note -----
  let customersPromise = null;
  const loadCustomers = () => (customersPromise ??= api.getCashCustomers().then((r) => r.customers).catch(() => []));

  async function openEntrySheet(e = null, mode = "now") {
    await (meta ? null : reload());
    const catById = new Map(meta.categories.map((c) => [String(c.id), c]));
    const accById = new Map(meta.accounts.map((a) => [String(a.id), a]));
    const oil = meta.categories.find((c) => c.name.toLowerCase() === "oil order");
    const cash = meta.accounts.find((a) => a.name.toLowerCase() === "cash") ?? meta.accounts[0];
    // IN / OUT / Transfer -> category (a group) -> subcategory (owner, 2026-11-07). Groups say which way their money goes; "both" groups
    // (owner, loans) are offered under IN and OUT. A subcategory the Excel invented and nobody sorted yet sits under "Unsorted".
    // (a request to change an old row cannot name a tender, so it is not offered there)
    const cats = meta.categories.filter((c) => (c.active !== false && (mode !== "request" || c.name.toLowerCase() !== "tender deposits")) || String(c.id) === String(e?.category_id));
    const groupOk = (g, dir) => (dir === "transfer" ? g.direction === "transfer" : g.direction === dir || g.direction === "both");
    const groupsFor = (dir) => {
      const list = cats.filter((c) => c.is_group && groupOk(c, dir));
      const unsorted = cats.some((c) => !c.is_group && !c.parent_id && (dir === "transfer" ? c.kind === "internal" : c.kind !== "internal"));
      return unsorted ? [...list, { id: "unsorted", name: t("cf_unsorted"), is_group: true }] : list;
    };
    const subsOf = (gid) =>
      gid === "unsorted"
        ? cats.filter((c) => !c.is_group && !c.parent_id)
        : cats.filter((c) => !c.is_group && String(c.parent_id) === String(gid));
    const groupOf = (leafId) => {
      const c = catById.get(String(leafId));
      if (!c) return "";
      if (c.is_group) return String(c.id);
      return c.parent_id ? String(c.parent_id) : "unsorted";
    };
    const startLeaf = String(e?.category_id ?? oil?.id ?? "");
    const startGroup = catById.get(groupOf(startLeaf));
    const f = {
      date: e?.date ?? localToday(),
      account: String(e?.account_id ?? cash?.id ?? ""),
      currency: e?.currency ?? (/usd/i.test(cash?.name ?? "") ? "USD" : "AMD"),
      dir: startGroup?.direction === "transfer" || (catById.get(startLeaf)?.kind === "internal" && startGroup?.direction !== "both") ? "transfer" : e ? (e.amount < 0 ? "out" : "in") : "in",
      flow: e ? (e.amount < 0 ? "out" : "in") : "out", // a transfer: into this account, or out of it
      group: groupOf(startLeaf),
      category: startLeaf,
    };
    // "For purchase" (C6): an expense under Goods & import may name the purchase whose cost it paid; the server says which categories
    // and the kind each starts with. An edited row that already paid a cost shows it, fixed (it is changed or unlinked on the purchase).
    const link = meta.purchase_link ?? { category_ids: [], default_kind: {}, can_link: false };
    const fp = { purchase: null, kind: null, ref: globalThis.crypto?.randomUUID ? crypto.randomUUID() : `cf-${Date.now()}-${Math.random().toString(36).slice(2)}` };
    const linkedNow = e?.purchase_link ?? null;
    const forPurchaseShown = () => mode !== "request" && link.can_link && dirOf() === "out" && link.category_ids.includes(Number(f.category));
    const purchaseKind = () => fp.kind ?? link.default_kind[f.category] ?? "other";
    const isOil = () => (catById.get(f.category)?.name ?? "").toLowerCase() === "oil order";
    const isSalary = () => (catById.get(f.category)?.name ?? "").toLowerCase() === "salary";
    // the sign of the row: IN = in, OUT = out, a transfer = the way it goes for the chosen account
    const dirOf = () => (f.dir === "transfer" ? f.flow : f.dir);
    // a direction change keeps the category when it still fits, otherwise the first category of that direction
    const fitGroup = () => {
      const groups = groupsFor(f.dir);
      if (!groups.some((g) => String(g.id) === f.group)) {
        f.group = groups[0] ? String(groups[0].id) : "";
        const subs = subsOf(f.group);
        f.category = subs.length === 1 ? String(subs[0].id) : subs.length ? "" : f.group;
      }
    };
    const title = mode === "request" ? t("cf_request_edit") : e ? t("cf_edit_entry") : t("cf_add");
    const overlay = openSheet(`
      <form id="cf-form" class="cf-form">
        <div class="cf-f-row cf-f-row1">
          <h2>${title}</h2>
          <label class="cf-chip cf-date-chip">${icons.calendar}<span id="cf-date-text"></span><input type="date" name="date" required value="${f.date}" aria-label="${escapeHtml(t("cf_f_date"))}" /></label>
        </div>
        <div class="cf-dir3" id="cf-dir3" role="group" aria-label="${escapeHtml(t("cf_dir_label"))}">
          <button type="button" data-dir="in">${t("cf_dir_in")}</button><button type="button" data-dir="out">${t("cf_dir_out")}</button><button type="button" data-dir="transfer">${t("cf_dir_transfer")}</button>
        </div>
        <div class="cf-f-row cf-f-chips">
          <button type="button" class="cf-chip cf-chip-grow" id="cf-acc-chip"><span class="cf-chip-label">${t("cf_pick_account")}</span><strong id="cf-acc-text"></strong></button>
          <button type="button" class="cf-chip" id="cf-cur-chip"><span class="cf-chip-label">${t("cf_pick_currency")}</span><strong id="cf-cur-text"></strong></button>
        </div>
        <div id="cf-new-account" class="cf-f-row cf-f-chips" hidden>
          <input name="new_account" maxlength="60" placeholder="${escapeHtml(t("cf_f_name"))}" aria-label="${escapeHtml(t("cf_f_name"))}" />
          <select name="new_account_kind" aria-label="${escapeHtml(t("cf_f_account_kind"))}">${["cash", "bank", "credit", "other"].map((k) => `<option value="${k}">${t(`cf_account_kind_${k}`)}</option>`).join("")}</select>
        </div>
        <div class="cf-f-row cf-amount-row">
          <input name="amount" class="cf-amount" inputmode="decimal" required placeholder="${escapeHtml(t("cf_amount_ph"))}" aria-label="${escapeHtml(t("cf_f_amount"))}" value="${e ? nf(Math.abs(e.amount)) : ""}" />
          <span class="cf-amount-cur" id="cf-amount-cur"></span>
        </div>
        <label class="cf-f-row" id="cf-fx-row" hidden>${t("cf_f_rate")}<input name="fx_rate" inputmode="decimal" value="${e?.fx_rate ?? meta.usd_rate ?? ""}" /></label>
        <div class="cf-f-row cf-f-chips">
          <button type="button" class="cf-chip cf-chip-grow" id="cf-group-chip"><span class="cf-chip-label">${t("cf_pick_category")}</span><strong id="cf-group-text"></strong></button>
          <button type="button" class="cf-chip cf-chip-grow" id="cf-cat-chip"><span class="cf-chip-label">${t("cf_pick_subcategory")}</span><strong id="cf-cat-text"></strong></button>
        </div>
        <div class="cf-dir" id="cf-flow" role="group" hidden>
          <button type="button" data-flow="in">${t("cf_flow_in")}</button><button type="button" data-flow="out">${t("cf_flow_out")}</button>
        </div>
        <div id="cf-new-category" class="cf-f-row cf-f-chips" hidden>
          <input name="new_category" maxlength="60" placeholder="${escapeHtml(t("cf_new_subcategory_ph"))}" aria-label="${escapeHtml(t("cf_f_name"))}" />
        </div>
        <div id="cf-purchase" class="cf-f-row cf-f-chips cf-purchase" hidden>
          ${linkedNow
            ? `<p class="cf-purchase-fixed"><span class="cf-chip-label">${t("pcl_for_purchase")}</span><strong>${escapeHtml(purchaseLineText(linkedNow))}</strong></p>`
            : `<button type="button" class="cf-chip cf-chip-grow" id="cf-pur-chip"><span class="cf-chip-label">${t("pcl_for_purchase")} <span class="muted">(${t("pcl_optional")})</span></span><strong id="cf-pur-text"></strong></button>
          <button type="button" class="cf-chip" id="cf-pur-kind" hidden><span class="cf-chip-label">${t("pcl_kind")}</span><strong id="cf-pur-kind-text"></strong></button>`}
        </div>
        <div id="cf-salary" class="cf-f-row cf-f-chips" hidden>
          <select name="staff" aria-label="${escapeHtml(t("cf_f_staff"))}"><option value="">${escapeHtml(t("cf_f_staff"))}</option></select>
          <input name="month" type="month" aria-label="${escapeHtml(t("cf_f_month"))}" value="${(e?.date ?? localToday()).slice(0, 7)}" />
        </div>
        <div class="cf-f-row cf-customer-row" id="cf-customer-row">
          <div class="erp-suggest-wrap cf-customer-wrap">
            <input name="erp_customer_id" id="cf-cust-input" maxlength="40" autocomplete="off" placeholder="${escapeHtml(t("cf_customer_search"))}" aria-label="${escapeHtml(t("cf_f_customer"))}" value="${escapeHtml(e?.erp_customer_id ?? "")}" />
            <div class="erp-suggest-list" id="cf-cust-list" hidden></div>
          </div>
          <input name="sales_rep" maxlength="40" class="cf-channel" placeholder="${escapeHtml(t("cf_d_channel"))}" aria-label="${escapeHtml(t("cf_channel_auto"))}" title="${escapeHtml(t("cf_channel_auto"))}" value="${escapeHtml(e?.sales_rep ?? "")}" />
        </div>
        <p class="cf-cust-name" id="cf-cust-name"></p>
        <input class="cf-f-row" name="info" maxlength="300" placeholder="${escapeHtml(t("cf_note_ph"))}" aria-label="${escapeHtml(t("cf_f_info"))}" value="${escapeHtml(e?.info ?? "")}" />
        ${mode === "request" ? `<label class="cf-f-row">${t("cf_request_reason")}<input name="reason" maxlength="300" /></label>` : ""}
        <p class="form-error" id="cf-form-error" hidden></p>
        <div class="cf-twin-ask" id="cf-twin-ask" role="alert" hidden><p>${escapeHtml(t("cf_twin_save_q"))}</p><button type="button" class="btn" id="cf-twin-yes">${t("cf_twin_save_yes")}</button></div>
        <div class="sheet-actions sheet-actions-floating">
          <button type="button" class="btn" id="cf-cancel">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary">${mode === "request" ? t("cf_request_send") : t("save")}</button>
        </div>
      </form>`, "cf-entry-sheet");
    const form = overlay.querySelector("#cf-form");
    const el = form.elements;
    const err = overlay.querySelector("#cf-form-error");
    const fail = (m) => ((err.textContent = m), (err.hidden = false));
    bindAmdInput(el.amount);
    // a new movement starts at the amount: the rest is already filled with the usual choice (cash, Oil order, today)
    if (!e) requestAnimationFrame(() => el.amount.focus());

    let customers = [];
    const custName = overlay.querySelector("#cf-cust-name");
    const paintCustomerName = () => {
      const id = el.erp_customer_id.value.trim();
      const c = id ? customers.find((x) => x.erp_customer_id === id) : null;
      custName.textContent = !isOil() ? "" : c ? c.name : id && customers.length ? t("cf_customer_unknown") : "";
      custName.classList.toggle("cf-cust-unknown", Boolean(id && !c && customers.length));
      return c;
    };

    const paint = () => {
      overlay.querySelector("#cf-date-text").textContent = formatDateDMY(el.date.value || f.date);
      overlay.querySelector("#cf-acc-text").textContent = f.account === "__new" ? t("cf_new_account") : accById.get(f.account)?.name ?? "—";
      overlay.querySelector("#cf-cur-text").textContent = f.currency;
      overlay.querySelector("#cf-amount-cur").textContent = f.currency === "USD" ? "USD" : "AMD";
      overlay.querySelectorAll("#cf-dir3 [data-dir]").forEach((b) => {
        b.classList.toggle("cf-dir-on", b.dataset.dir === f.dir);
        b.setAttribute("aria-pressed", String(b.dataset.dir === f.dir));
      });
      overlay.querySelector("#cf-group-text").textContent = f.group === "unsorted" ? t("cf_unsorted") : catName(catById.get(f.group)?.name) || "—";
      const subs = subsOf(f.group);
      // a category without subcategories is chosen as it is: the second chip says so
      overlay.querySelector("#cf-cat-chip").hidden = !subs.length && f.category !== "__new";
      overlay.querySelector("#cf-cat-text").textContent = f.category === "__new" ? t("cf_new_subcategory") : f.category && f.category !== f.group ? catName(catById.get(f.category)?.name) || "—" : t("cf_choose");
      overlay.querySelector("#cf-fx-row").hidden = f.currency !== "USD";
      overlay.querySelector("#cf-new-account").hidden = f.account !== "__new";
      overlay.querySelector("#cf-new-category").hidden = f.category !== "__new";
      overlay.querySelector("#cf-salary").hidden = !isSalary();
      overlay.querySelector("#cf-purchase").hidden = linkedNow ? false : !forPurchaseShown();
      if (!linkedNow) {
        overlay.querySelector("#cf-pur-text").textContent = fp.purchase ? [fp.purchase.invoice_no, fp.purchase.supplier].filter(Boolean).join(" · ") : "—";
        overlay.querySelector("#cf-pur-kind").hidden = !fp.purchase;
        overlay.querySelector("#cf-pur-kind-text").textContent = t(`pcost_kind_${purchaseKind()}`);
      }
      const flowEl = overlay.querySelector("#cf-flow");
      flowEl.hidden = f.dir !== "transfer";
      flowEl.querySelectorAll("[data-flow]").forEach((b) => b.classList.toggle("cf-dir-on", b.dataset.flow === f.flow));
      // Customer ID: active for Oil order, a ghost otherwise (kept, not cleared, so switching back does not lose it)
      const oilRow = isOil();
      overlay.querySelector("#cf-customer-row").hidden = !oilRow;
      el.erp_customer_id.disabled = !oilRow;
      el.sales_rep.disabled = !oilRow;
      paintCustomerName();
      // any choice made after "Yes, save it" is another movement: the question is asked again
      confirmTwin = false;
      twinAsk.hidden = true;
    };
    let confirmTwin = false;
    const twinAsk = overlay.querySelector("#cf-twin-ask");
    paint();
    loadCustomers().then((list) => {
      customers = list;
      paintCustomerName();
    });

    el.date.addEventListener("change", paint);
    overlay.querySelector("#cf-acc-chip").addEventListener("click", async () => {
      const v = await pickOne(t("cf_pick_account"), [...meta.accounts.map((a) => ({ value: String(a.id), label: a.name })), { value: "__new", label: t("cf_new_account") }], f.account);
      if (v == null) return;
      f.account = v;
      // a USD account (ABB Bank USD, EvocaBank USD) means USD; any other account means AMD -- the chip can still change it
      if (v !== "__new") f.currency = /usd/i.test(accById.get(v)?.name ?? "") ? "USD" : "AMD";
      paint();
    });
    overlay.querySelector("#cf-cur-chip").addEventListener("click", async () => {
      const v = await pickOne(t("cf_pick_currency"), [{ value: "AMD", label: "AMD" }, { value: "USD", label: "USD" }], f.currency);
      if (v == null) return;
      f.currency = v;
      paint();
    });
    overlay.querySelector("#cf-dir3").addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-dir]");
      if (!b) return;
      f.dir = b.dataset.dir;
      fitGroup();
      paint();
    });
    overlay.querySelector("#cf-flow").addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-flow]");
      if (!b) return;
      f.flow = b.dataset.flow;
      paint();
    });
    overlay.querySelector("#cf-group-chip").addEventListener("click", async () => {
      const groups = groupsFor(f.dir);
      const v = await pickOne(t("cf_pick_category"), groups.map((g) => ({ value: String(g.id), label: catName(g.name) })), f.group);
      if (v == null) return;
      // a tender deposit is made (or this row put on a tender) in its own sheet: it needs the tender's ID
      if (mode !== "request" && catById.get(v)?.name.toLowerCase() === "tender deposits") {
        overlay.remove();
        openTenders(e ? { entry: e } : f.dir === "out" ? { create: true } : {});
        return;
      }
      f.group = v;
      const subs = subsOf(v);
      f.category = subs.length === 1 ? String(subs[0].id) : subs.length ? "" : v;
      paint();
      // straight on to the subcategory when there is a choice to make
      if (subs.length > 1) overlay.querySelector("#cf-cat-chip").click();
    });
    overlay.querySelector("#cf-cat-chip").addEventListener("click", async () => {
      const subs = subsOf(f.group);
      const opts = subs.map((c) => ({ value: String(c.id), label: catName(c.name) }));
      const canAdd = f.group && f.group !== "unsorted";
      const v = await pickOne(t("cf_pick_subcategory"), canAdd ? [...opts, { value: "__new", label: t("cf_new_subcategory") }] : opts, f.category);
      if (v == null) return;
      f.category = v;
      paint();
    });

    overlay.querySelector("#cf-pur-chip")?.addEventListener("click", async () => {
      const opts = [{ value: "__pick", label: t("pcl_pick_purchase") }, ...(fp.purchase ? [{ value: "", label: t("pcl_remove_purchase") }] : [])];
      const v = fp.purchase ? await pickOne(t("pcl_for_purchase"), opts, "__pick") : "__pick";
      if (v == null) return;
      if (v === "") fp.purchase = null;
      else {
        const p = await pickPurchase();
        if (p) fp.purchase = p;
      }
      paint();
    });
    overlay.querySelector("#cf-pur-kind")?.addEventListener("click", async () => {
      const v = await pickOne(t("pcl_kind"), PURCHASE_COST_KINDS.map((k) => ({ value: k, label: t(`pcost_kind_${k}`) })), purchaseKind());
      if (v == null) return;
      fp.kind = v;
      paint();
    });

    // Customer ID: search by ID or name (like the ERP ID of a customer); choosing one fills the sales channel of its rep.
    const list = overlay.querySelector("#cf-cust-list");
    const suggest = () => {
      const q = el.erp_customer_id.value.trim().toLowerCase();
      // the one search rule (shared/searchQuery.js): a 5-digit ID finds that customer exactly, never 100012 or a name
      const matches = (q ? customers.filter((c) => searchMatches(q, { erpId: c.erp_customer_id, text: `${c.erp_customer_id} ${c.name || ""}` })) : customers).slice(0, 30);
      list.innerHTML = matches
        .map((c) => `<div class="erp-suggest-item" data-id="${escapeHtml(c.erp_customer_id)}"><span>${escapeHtml(c.name || "")}</span><span class="muted">#${escapeHtml(c.erp_customer_id)}</span></div>`)
        .join("");
      list.hidden = !matches.length;
    };
    const fillChannel = () => {
      const c = paintCustomerName();
      if (c?.channel) el.sales_rep.value = c.channel;
    };
    el.erp_customer_id.addEventListener("focus", suggest);
    el.erp_customer_id.addEventListener("input", () => {
      suggest();
      fillChannel();
    });
    el.erp_customer_id.addEventListener("blur", () => setTimeout(() => (list.hidden = true), 150));
    activateCombobox(el.erp_customer_id, list, (item) => {
      el.erp_customer_id.value = item.dataset.id;
      fillChannel();
    });

    // salary: pick the person and the month, the note becomes "<position> YYYY MON" -- what Staff matches payments on
    let staff = [];
    api.getStaffPeople().then((r) => {
      staff = r.people.filter((p) => p.active);
      el.staff.innerHTML = `<option value="">${escapeHtml(t("cf_f_staff"))}</option>${staff.map((p) => `<option value="${p.id}">${escapeHtml(p.name)} · ${escapeHtml(p.position)}</option>`).join("")}`;
    }).catch(() => {});
    const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    const composeSalary = () => {
      const p = staff.find((x) => String(x.id) === el.staff.value);
      const [y, m] = (el.month.value || "").split("-");
      if (p && y && m) el.info.value = `${p.position} ${y} ${MON[Number(m) - 1]}`;
    };
    el.staff.addEventListener("change", composeSalary);
    el.month.addEventListener("change", composeSalary);

    overlay.querySelector("#cf-cancel").addEventListener("click", () => overlay.remove());
    // Excel already holds the same movement: the person confirms it is a second one, then it is saved (and not listed as a duplicate)
    overlay.querySelector("#cf-twin-yes").addEventListener("click", () => {
      confirmTwin = true;
      form.requestSubmit();
    });
    form.addEventListener("input", () => ((confirmTwin = false), (twinAsk.hidden = true)));
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      err.hidden = true;
      twinAsk.hidden = true;
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        let accountId = f.account;
        if (accountId === "__new") {
          // made once: a second try (after "Yes, save it" or a failed save) uses it instead of making another account of the same name
          accountId = (await api.addCashAccount({ name: el.new_account.value, kind: el.new_account_kind.value })).id;
          meta.accounts.push({ id: accountId, name: el.new_account.value, balances: [] });
          accById.set(String(accountId), meta.accounts.at(-1));
          f.account = String(accountId);
        }
        let categoryId = f.category;
        if (!categoryId) throw new Error(t("cf_need_subcategory"));
        if (categoryId === "__new") categoryId = (await api.addCashCategory({ name: el.new_category.value, parent_id: Number(f.group) })).id;
        const oilRow = isOil();
        const data = {
          date: el.date.value, direction: dirOf(),
          amount: parseAmd(el.amount.value) || Number(String(el.amount.value).replace(/,/g, "")),
          currency: f.currency, fx_rate: f.currency === "USD" ? Number(el.fx_rate.value) : null,
          account_id: Number(accountId), category_id: Number(categoryId),
          erp_customer_id: oilRow ? el.erp_customer_id.value.trim() : "", sales_rep: oilRow ? el.sales_rep.value.trim() : e?.sales_rep ?? "", info: el.info.value,
        };
        // the row and the purchase's cost in one save; client_ref: a retry after a lost answer makes no second pair (C6)
        if (!linkedNow && fp.purchase && forPurchaseShown()) data.purchase = { invoice_id: fp.purchase.id, kind: purchaseKind(), client_ref: fp.ref };
        if (mode === "request") {
          await api.requestCashChange(e.id, { action: "update", data, reason: el.reason.value });
          showToast(t("cf_request_sent"));
        } else {
          if (e) await api.updateCashEntry(e.id, confirmTwin ? { ...data, confirm_twin: true } : data);
          else await api.addCashEntry(confirmTwin ? { ...data, confirm_twin: true } : data);
          showToast(t("cf_saved"));
        }
        overlay.remove();
        await reload();
      } catch (er) {
        if (er.body?.code === "excel_twin" || er.body?.code === "twin_of_payment") {
          // Excel, or an app payment already in Cashflow (plan X2), holds the same money: she confirms it is a second one
          twinAsk.querySelector("p").textContent = er.body.code === "twin_of_payment" ? fill("cf_twin_pay_q", { id: er.body.payment_id }) : t("cf_twin_save_q");
          twinAsk.hidden = false;
        }
        else fail(linkErrorText(er) ?? er.message);
        btn.disabled = false;
      } finally {
        confirmTwin = false;
      }
    });
  }

  // --- wiring ---
  // the IN / OUT -> category -> subcategory tree (admin / CEO): cashflowCategories.js
  // the gear (owner, 2026-12-06): what is set up rarely -- the category tree, the Excel import -- sits behind one icon, not in the header
  $("#cf-settings").addEventListener("click", async () => {
    const options = [
      ...(meta?.can_manage_categories ? [{ value: "categories", label: t("ccm_title") }] : []),
      // Excel stopped (plan X1): no Excel workbook to import -- the server refuses it (423); the menu says why instead
      ...(meta?.can_edit && !meta?.excel_stopped ? [{ value: "import", label: t("cf_import") }] : []),
    ];
    if (meta?.can_edit && meta?.excel_stopped) showToast(t("xst_sync_refused"));
    const v = await pickOne(t("cf_settings"), options, null);
    if (v === "categories") (await import("./cashflowCategories.js")).openCashCategoryManager({ onChanged: () => reload() });
    if (v === "import") $("#cf-file").click();
  });
  const hintBtn = $("#cf-hint-btn");
  const hintText = $("#cf-hint-text");
  const toggleHint = () => {
    const open = hintBtn.getAttribute("aria-expanded") === "true";
    hintBtn.setAttribute("aria-expanded", String(!open));
    hintText.hidden = open;
  };
  hintBtn.addEventListener("click", toggleHint);
  hintBtn.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggleHint()));
  $("#cf-periods").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-base]");
    if (!btn) return;
    const base = btn.dataset.base;
    if (base === "all") Object.assign(st, { all: true, previous: false, custom: null });
    else if (base === "custom") {
      // The calendar tab: the current window as the starting dates, then the two date fields change it.
      const r = range();
      st.custom = { from: r.from ?? localToday().slice(0, 8) + "01", to: r.to ?? localToday() };
      st.all = false;
      $("#cf-from").value = st.custom.from;
      $("#cf-to").value = st.custom.to;
    } else {
      const next = tapPeriod({ base: st.all || st.custom ? "" : st.base, previous: st.previous }, base);
      Object.assign(st, { all: false, custom: null, base: next.base, previous: next.previous });
    }
    reloadScope();
  });
  const onCustom = () => {
    const from = $("#cf-from").value;
    const to = $("#cf-to").value;
    if (!from || !to) return;
    st.custom = from <= to ? { from, to } : { from: to, to: from };
    reloadScope();
  };
  $("#cf-from").addEventListener("change", onCustom);
  $("#cf-to").addEventListener("change", onCustom);
  $("#cf-summary").addEventListener("click", (e) => {
    const card = e.target.closest("[data-dir]");
    if (!card) return;
    // In / Out filter the list; tapping the chosen one again, or Net, shows everything again
    st.dir = card.dataset.dir && st.dir !== card.dataset.dir ? card.dataset.dir : "";
    reloadList();
  });
  $("#cf-accounts").addEventListener("click", (e) => {
    const b = e.target.closest("[data-account]");
    if (!b) return;
    st.account = b.dataset.account === "" || st.account === b.dataset.account ? "" : b.dataset.account;
    reloadScope();
  });
  $("#cf-categories").addEventListener("click", (e) => {
    const ch = e.target.closest("[data-channel]");
    if (ch) {
      st.channel = st.channel !== null && st.channel.toLowerCase() === ch.dataset.channel.toLowerCase() ? null : ch.dataset.channel;
      if (lastSummary) paintCategories(lastSummary);
      reloadList();
      return;
    }
    const b = e.target.closest("[data-category]");
    if (!b) return;
    const id = Number(b.dataset.category);
    st.categories = st.categories.length === 1 && st.categories[0] === id ? [] : [id];
    st.channel = null;
    paintCategoryButton();
    if (lastSummary) paintCategories(lastSummary);
    reloadList();
  });
  $("#cf-cat-btn").addEventListener("click", () => {
    if (!meta) return;
    const counts = new Map((lastSummary?.by_category ?? []).map((c) => [String(c.id), c.n]));
    // one branch per category (group), its subcategories as the leaves; a group's own rows count as one more leaf; the Excel names nobody
    // sorted yet sit under "Unsorted"
    const groups = [...meta.categories.filter((c) => c.is_group), { id: null, name: t("cf_unsorted") }];
    const tree = groups
      .map((g, i) => {
        const cats = meta.categories.filter((c) => (g.id ? String(c.parent_id) === String(g.id) || c.id === g.id : !c.is_group && !c.parent_id));
        return {
          key: `g${i}`,
          name: catName(g.name),
          allIds: cats.map((c) => String(c.id)),
          customerCount: cats.reduce((s, c) => s + (counts.get(String(c.id)) ?? 0), 0),
          leaves: cats.map((c) => ({ id: String(c.id), name: `${catName(c.name)}${counts.get(String(c.id)) ? ` (${counts.get(String(c.id))})` : ""}` })),
          children: null,
        };
      })
      .filter((n) => n.leaves.length);
    openTriStateTreeSheet(t("cf_filter_categories"), {
      tree,
      initialSelectedIds: st.categories.map(String),
      countUnitLabel: t("cf_rows_unit"),
      totalLabel: (n) => fill("cf_cat_selected", { n }),
      searchPlaceholder: t("cf_search"),
      onApply: (ids) => {
        st.categories = [...ids].map(Number);
        st.channel = null;
        paintCategoryButton();
        if (lastSummary) paintCategories(lastSummary);
        reloadList();
      },
    });
  });
  $("#cf-list").addEventListener("click", (e) => {
    const row = e.target.closest("[data-entry]");
    if (row) openDetails(row.dataset.entry);
  });
  $("#cf-twins").addEventListener("click", (e) => e.target.closest("#cf-twins-open") && openTwins());
  let qTimer;
  $("#cf-q").addEventListener("input", (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      st.q = e.target.value.trim();
      reloadList();
    }, 250);
  });
  $("#cf-more").addEventListener("click", async () => {
    const btn = $("#cf-more");
    btn.disabled = true;
    try {
      const r = await api.getCashEntries(listParams(entries.length));
      entries = entries.concat(r.entries);
      hasMore = r.has_more;
      paintList();
    } catch (err) {
      showToast(err.message);
    }
    btn.disabled = false;
  });
  $("#cf-add").addEventListener("click", () => openEntrySheet(null));
  $("#cf-requests").addEventListener("click", openRequests);
  $("#cf-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    showToast(t("cf_importing"));
    try {
      const r = await api.importCashWorkbook(file);
      showToast(fill("cf_import_done", { n: r.rows }));
      await reload();
    } catch (err) {
      showToast(err.message);
    }
  });

  // a link to one row (#/cashflow?entry=<id>: the "Paid" chip of a purchase cost, plan step C6): opened once, the address loses it
  const entryLink = new URLSearchParams(location.hash.split("?")[1] ?? "").get("entry");
  if (entryLink && /^\d{1,9}$/.test(entryLink)) history.replaceState(history.state, "", "#/cashflow");
  refreshOnPull(root.firstElementChild, reload);
  await reload();
  if (entryLink && /^\d{1,9}$/.test(entryLink) && root.isConnected) openDetails(Number(entryLink));
}

function openSheet(html, klass = "") {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet ${klass}">${html}</div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (ev) => ev.target === overlay && overlay.remove());
  return overlay;
}

// A small list sheet for the chips of the Add sheet: resolves with the chosen value, or null when closed.
function pickOne(title, options, current) {
  return new Promise((resolve) => {
    let html = "";
    let group = null;
    for (const o of options) {
      if (o.group && o.group !== group) {
        group = o.group;
        html += `<div class="list-group-heading">${escapeHtml(group)}</div>`;
      }
      const on = o.value === current;
      html += `<button type="button" class="cf-pick ${on ? "cf-pick-on" : ""}" data-value="${escapeHtml(o.value)}" aria-pressed="${on}"><span>${escapeHtml(o.label)}</span>${on ? "<span aria-hidden=\"true\">✓</span>" : ""}</button>`;
    }
    const overlay = openSheet(`<h2>${escapeHtml(title)}</h2><div class="cf-pick-list">${html}</div>`, "cf-pick-sheet");
    const done = (v) => {
      overlay.remove();
      resolve(v);
    };
    overlay.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-value]");
      if (b) done(b.dataset.value);
      else if (ev.target === overlay) resolve(null);
    });
    overlay.querySelector(".cf-pick-on")?.scrollIntoView({ block: "center" });
  });
}
