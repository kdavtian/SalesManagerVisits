import { refreshOnPull } from "../pullRefresh.js";
import { api } from "../api.js";
import { escapeHtml, formatAmd, activateDialog, labelColon } from "../util.js";
import { icons } from "../icons.js";
import { t } from "../i18n.js";
import { state, seesAllPerformance, isPerfCeo, canEditChannelPlan, canReviewPerfPlan, canCloseMonth, canReopenPerfPlanAsDraft } from "../state.js";

// A red hexagon "!" -- distinct in shape from the round/triangular warning
// glyphs used elsewhere (Activity's rejected-status octagon is the closest
// relative), used only as the one icon that reveals the Needs Attention
// panel below.
const HEXAGON_ALERT_ICON = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><path d="M15.75 2.5a2 2 0 0 1 1.73 1L21.96 11a2 2 0 0 1 0 2l-4.48 7.5a2 2 0 0 1-1.73 1H8.25a2 2 0 0 1-1.73-1L2.04 13a2 2 0 0 1 0-2l4.48-7.5a2 2 0 0 1 1.73-1Z" fill="currentColor"/><path d="M12 7.5v5.25" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="16.25" r="1.15" fill="#fff"/></svg>`;

const PACE_COLOR = {
  excellent: "success",
  on_track: "accent",
  slightly_behind: "warning",
  at_risk: "danger",
};

function currentMonthStart() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
}

function formatMonthLabel(monthStr) {
  const [y, m] = String(monthStr).slice(0, 10).split("-");
  return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString(undefined, { year: "numeric", month: "long" });
}

// Compact form for the sticky header's own filter button ("SEP 2026")
// instead of the full "September 2026" -- formatMonthLabel above is still
// used everywhere the month needs to read out in full (sheets, history).
function formatMonthLabelShort(monthStr) {
  const [y, m] = String(monthStr).slice(0, 10).split("-");
  return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString(undefined, { month: "short", year: "numeric" }).toUpperCase();
}

function shiftMonth(monthStr, delta) {
  const [y, m] = monthStr.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

// The sticky header shared by both views: back button, page title, and
// (when showMonthFilter) a compact "SEP 2026" button. Tapping it opens the
// device's own native month/year picker (via a same-size, invisible
// <input type="month"> laid directly on top of the button -- see
// wireMonthPicker below) instead of a prev/next arrow popover, so jumping
// several months no longer takes that many taps.
function pageHeaderHtml(titleKey, month, showMonthFilter) {
  return `
    <div class="detail-header perf-sticky-header">
      <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
      </button>
      <div class="detail-header-title"><h1>${t(titleKey)}</h1></div>
      ${
        showMonthFilter
          ? `<div class="perf-month-filter-wrap" id="perf-month-filter-wrap">
               <button type="button" class="perf-month-filter-btn" id="perf-month-filter-btn" tabindex="-1" aria-hidden="true">
                 <span>${escapeHtml(formatMonthLabelShort(month))}</span>
               </button>
               <input type="month" class="perf-month-picker-input" id="perf-month-picker-input" value="${escapeHtml(month.slice(0, 7))}" aria-label="${escapeHtml(formatMonthLabel(month))}" />
             </div>`
          : ""
      }
    </div>
  `;
}

function wireMonthPicker(container, month, onChange) {
  const wrap = container.querySelector("#perf-month-filter-wrap");
  if (!wrap) return;
  const input = wrap.querySelector("#perf-month-picker-input");
  input.addEventListener("change", () => {
    if (!input.value) return;
    onChange(`${input.value}-01`);
  });
}

function statusBadgeHtml(status) {
  if (!status) return "";
  const color = PACE_COLOR[status] || "accent";
  return `<span class="perf-status-badge perf-status-${color}">${t(`perf_pace_${status}`)}</span>`;
}

// The one bar this whole page is built around: Sales' own target/actual as
// the fill, with Collections plotted as a "|" tick at its own actual on
// that same 0-to-sales-target scale (Collections has no target of its own
// -- see buildChannelDashboardRow on the server). Shared by every channel
// card, the management aggregate bar, and My Performance alike.
function mergedBarHtml(row) {
  const { sales, collections } = row;
  const salesPct = sales.target ? Math.min(100, Math.max(0, (sales.actual / sales.target) * 100)) : 0;
  const collectionsPct = sales.target ? Math.min(100, Math.max(0, (collections.actual / sales.target) * 100)) : null;
  const achievementPct = sales.achievement_pct != null ? Math.round(sales.achievement_pct * 100) : null;
  return `
    <div class="perf-bar-main">
      <span class="perf-bar-actual">${formatAmd(Math.round(sales.actual))}</span>
      <span class="perf-bar-target muted">/ ${formatAmd(Math.round(sales.target))}${achievementPct != null ? ` (${achievementPct}%)` : ""}</span>
    </div>
    <div class="progress-bar perf-merged-bar">
      <div class="progress-bar-fill" style="width:${salesPct}%"></div>
      ${collectionsPct != null ? `<div class="perf-collections-tick" style="left:${collectionsPct}%" title="${escapeHtml(t("perf_collections"))}: ${formatAmd(Math.round(collections.actual))}"></div>` : ""}
    </div>
    <div class="perf-bar-foot muted">
      <span>${t("perf_collections")}${labelColon()}<strong>${formatAmd(Math.round(collections.actual))}</strong></span>
      ${sales.forecast != null ? ` · ${t("perf_forecast")}${labelColon()}${formatAmd(Math.round(sales.forecast))}` : ""}
      ${sales.required_daily_rate != null && sales.required_daily_rate > 0 ? ` · ${t("perf_required_daily_rate")}${labelColon()}${formatAmd(Math.round(sales.required_daily_rate))}` : ""}
    </div>
    ${sales.pending_amd ? pendingHintHtml(row, "sales_pending", sales.pending_amd, t("perf_pending_sales")) : ""}
    ${collections.pending_amd ? pendingHintHtml(row, "collections_pending", collections.pending_amd, t(row.basis ? "perf_pending_approval" : "perf_pending_not_recorded")) : ""}
  `;
}

// "+amount what" under the bar; a button that opens the list behind it when the row is one channel's (plan X5a: also the delivered orders
// not recorded yet), plain text on the total
function pendingHintHtml(row, kpi, amount, what) {
  // the orders not recorded yet are inside the sales above (as pay counts them); the payments come on top of the collected
  const text = kpi === "sales_pending" ? escapeHtml(t("perf_of_which_unrecorded").replace("{amd}", formatAmd(Math.round(amount)))) : `+${formatAmd(Math.round(amount))} ${escapeHtml(what)}`;
  if (row.plan_id == null) return `<p class="perf-pending-hint muted">${text}</p>`;
  return `<button type="button" class="perf-pending-hint perf-drill-link muted" data-drill-plan="${row.plan_id}" data-drill-channel="${row.channel_id}" data-drill-kpi="${kpi}" data-drill-title="${escapeHtml(what)}">${text}</button>`;
}

const dm = (day) => (day ? `${day.slice(8, 10)}.${day.slice(5, 7)}` : "");
// The stop month mixes the Excel's lines and the app's delivered orders (plan X5a): one small line says where each part comes from.
function basisNoteHtml(basis) {
  if (!basis?.mixed) return "";
  return `<p class="muted perf-basis-note">${escapeHtml(t("perf_basis_mixed").replace("{last}", dm(basis.excel_last_order_day)).replace("{from}", dm(basis.app_from)))}</p>`;
}

const REC_ICON = { high: "⛔", medium: "⚠️", info: "ℹ️" };

const REC_KPI_LABEL_KEY = { sales: "perf_sales", collections: "perf_collections" };

// Renders a {severity, kpi, kind, value} recommendation (see
// perfRecommendations.js on the server) into display text through the same
// t()/formatAmd() layer every other number on this page already goes
// through -- the server intentionally sends a kind tag plus one raw number,
// never a formatted sentence, so this is the one place that decides how it
// reads in whichever language is active.
function recommendationText(rec) {
  const label = t(REC_KPI_LABEL_KEY[rec.kpi] ?? rec.kpi);
  switch (rec.kind) {
    case "pace_behind":
      return t(rec.severity === "high" ? "perf_rec_pace_at_risk" : "perf_rec_pace_slightly_behind")
        .replace("{label}", label)
        .replace("{rate}", formatAmd(Math.round(rec.value)));
    case "target_reached":
      return t("perf_rec_target_reached").replace("{label}", label);
    case "forecast_miss":
      return t("perf_rec_forecast_miss").replace("{label}", label).replace("{shortfall}", formatAmd(Math.round(rec.value)));
    case "collections_pending":
      return t("perf_rec_collections_pending").replace("{amount}", formatAmd(Math.round(rec.value)));
    case "payments_waiting":
      return t("perf_rec_payments_waiting").replace("{amount}", formatAmd(Math.round(rec.value)));
    default:
      return "";
  }
}

function recommendationsHtml(row) {
  if (!row.recommendations?.length) return "";
  return `
    <div class="perf-recommendations">
      ${row.recommendations
        .map((r) => `<p class="perf-recommendation perf-recommendation-${r.severity}">${REC_ICON[r.severity] ?? ""} ${escapeHtml(recommendationText(r))}</p>`)
        .join("")}
    </div>
  `;
}

// Tucked behind its own icon button (the red hexagon "!") instead of
// always sitting open on the page -- on a busy month this used to be the
// tallest card above the fold, pushing every channel card down, for
// something that's only actionable a few times a month.
function needsAttentionHtml(items) {
  if (!items?.length) return "";
  return `
    <div class="perf-attention-wrap" id="perf-attention-wrap">
      <button type="button" class="perf-attention-btn" id="perf-attention-btn" aria-haspopup="true" aria-expanded="false" aria-controls="perf-attention-menu" aria-label="${t("perf_needs_attention")}" title="${t("perf_needs_attention")}">
        ${HEXAGON_ALERT_ICON}
        <span class="perf-attention-count">${items.length}</span>
      </button>
      <div class="card perf-attention-menu" id="perf-attention-menu" hidden>
        <strong>${t("perf_needs_attention")}</strong>
        <div class="perf-recommendations">
          ${items
            .map(
              (i) =>
                `<p class="perf-recommendation perf-recommendation-${i.severity}">${REC_ICON[i.severity] ?? ""} <strong>${escapeHtml(i.channel_name)}</strong> — ${escapeHtml(recommendationText(i))}</p>`
            )
            .join("")}
        </div>
      </div>
    </div>
  `;
}

function wireNeedsAttention(container) {
  const wrap = container.querySelector("#perf-attention-wrap");
  if (!wrap) return;
  const btn = wrap.querySelector("#perf-attention-btn");
  const menu = wrap.querySelector("#perf-attention-menu");
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    btn.setAttribute("aria-expanded", String(!menu.hidden));
  });
  container.addEventListener("click", () => {
    if (!menu.hidden) {
      menu.hidden = true;
      btn.setAttribute("aria-expanded", "false");
    }
  });
}

function channelCardHtml(row) {
  return `
    <div class="card perf-channel-card">
      <div class="perf-channel-head">
        <strong>${escapeHtml(row.channel_name)}</strong>
        ${statusBadgeHtml(row.sales.status)}
      </div>
      ${mergedBarHtml(row)}
      ${recommendationsHtml(row)}
    </div>
  `;
}

// Management-only: one extra card at the top of Overview summing every
// channel's Sales/Collections into a single company-wide bar, reusing the
// exact same mergedBarHtml as each individual channel card below it.
// plan_id/channel_id are left null so mergedBarHtml doesn't try to wire a
// per-channel drilldown on the aggregate's own pending hint.
function aggregateBarHtml(channels, outsidePlan = [], basis = null) {
  const totals = channels.reduce(
    (acc, row) => {
      acc.salesActual += Number(row.sales.actual) || 0;
      acc.salesTarget += Number(row.sales.target) || 0;
      acc.collectionsActual += Number(row.collections.actual) || 0;
      acc.collectionsPending += Number(row.collections.pending_amd) || 0;
      acc.salesPending += Number(row.sales.pending_amd) || 0;
      return acc;
    },
    { salesActual: 0, salesTarget: 0, collectionsActual: 0, collectionsPending: 0, salesPending: 0 }
  );
  const aggRow = {
    plan_id: null,
    channel_id: null,
    sales: {
      actual: totals.salesActual,
      target: totals.salesTarget,
      achievement_pct: totals.salesTarget ? totals.salesActual / totals.salesTarget : null,
      status: null,
      forecast: null,
      required_daily_rate: null,
      pending_amd: totals.salesPending,
    },
    collections: { actual: totals.collectionsActual, pending_amd: totals.collectionsPending },
    basis: basis ?? channels[0]?.basis ?? null,
  };
  return `
    <div class="card perf-channel-card perf-aggregate-card">
      <div class="perf-channel-head"><strong>${t("perf_total_all_channels")}</strong></div>
      ${mergedBarHtml(aggRow)}
      ${outsidePlanHtml(outsidePlan, aggRow.basis)}
    </div>
  `;
}

// Directions Excel has numbers for that are not in this plan: in no card, so not in the total above (the server lists them).
function outsidePlanHtml(rows, basis = null) {
  if (!rows?.length) return "";
  return `
    <div class="perf-recommendations perf-outside-plan" id="perf-outside-plan">
      <p class="perf-recommendation perf-recommendation-medium">${REC_ICON.medium} ${escapeHtml(t(basis ? "perf_outside_plan_app" : "perf_outside_plan"))}</p>
      ${rows
        .map(
          (r) =>
            `<p class="perf-recommendation perf-outside-row">• <strong>${escapeHtml(r.rep_name)}</strong>${labelColon()}${[
              [t("perf_sales"), r.sales_amd],
              [t("perf_collections"), r.collected_amd],
              [t("perf_of_which").concat(" ", t("perf_pending_sales")), r.pending_sales_amd],
              [t("perf_pending_approval"), r.pending_collected_amd],
            ]
              .filter(([, v]) => Math.round(Number(v) || 0))
              .map(([k, v]) => `${escapeHtml(k)} ${formatAmd(Math.round(v))}`)
              .join(" · ")}</p>`
        )
        .join("")}
    </div>
  `;
}

function wireDrilldowns(container) {
  container.querySelectorAll("[data-drill-kpi]").forEach((el) => {
    el.addEventListener("click", () => {
      openDrilldownSheet(Number(el.dataset.drillPlan), Number(el.dataset.drillChannel), el.dataset.drillKpi, el.dataset.drillTitle);
    });
  });
}

// collections_pending (and, once the Excel stopped, sales_pending: the delivered orders not recorded yet) are the drill-downs (see the matching
// simplification server-side) -- Sales/Collections themselves come only
// from the Excel-authoritative aggregate, so there's no transaction list to
// show for those.
async function openDrilldownSheet(planId, channelId, kpi, title = "") {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${escapeHtml(title || t(kpi === "sales_pending" ? "perf_pending_sales" : "perf_pending_not_recorded"))}</h2>
      <div id="perf-drill-body"><p class="loading-state" role="status">${t("loading")}</p></div>
      <div class="sheet-actions"><button type="button" class="btn" id="close-perf-drill">${t("cancel")}</button></div>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.querySelector("#close-perf-drill").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

  const bodyEl = overlay.querySelector("#perf-drill-body");
  try {
    const rows = await api.getPerfDrilldown(planId, channelId, kpi);
    if (!rows.length) {
      bodyEl.innerHTML = `<p class="empty-state">${t("perf_drill_empty")}</p>`;
      return;
    }
    bodyEl.innerHTML = `<div class="card-list">${rows
      .map(
        (r) =>
          `<div class="card"><strong>${formatAmd(Number(r.amount_collected_amd))}</strong><div class="muted">${[r.order_code, r.customer_name, r.logged_by].filter(Boolean).map(escapeHtml).join(" · ")} · ${new Date(r.timestamp).toLocaleDateString()}</div></div>`
      )
      .join("")}</div>`;
  } catch (err) {
    bodyEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

export async function renderTeamPerformance(root, navigate, query) {
  // A landing link from the dashboard's "By manager" drill-down (see
  // dashboard.js's manager-drill-view-btn) carries ?manager=<user_id> so
  // the Overview tab below can pre-scope to that one manager's channel(s)
  // instead of the full cross-channel comparison.
  const managerId = query?.get("manager") ? Number(query.get("manager")) : null;
  if (seesAllPerformance()) {
    await renderManagementView(root, navigate, managerId, query?.get("tab"));
  } else {
    await renderMyPerformanceView(root, navigate);
  }
}

// --- Sales Manager: My Performance -----------------------------------

async function renderMyPerformanceView(root, navigate) {
  let month = currentMonthStart();

  function paintShell() {
    root.innerHTML = `
      <div class="detail-view">
        ${pageHeaderHtml("my_performance", month, true)}
        <div id="perf-body" style="margin-top:12px;"><p class="loading-state" role="status">${t("loading")}</p></div>
      </div>
    `;
    const container = root.querySelector(".detail-view");
    container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));
    wireMonthPicker(container, month, (newMonth) => {
      month = newMonth;
      paintShell();
    });
    refreshOnPull(container, load);
    load();
  }

  async function load() {
    const bodyEl = root.querySelector("#perf-body");
    try {
      // A manager can own more than one channel (see channelCodesForUser
      // server-side, e.g. Artak owns both SM Davtashen and SM B2B) -- one
      // card per channel that has an approved plan for the month, not just
      // the first/only one.
      const rows = await api.getMyPerformance(month);
      bodyEl.innerHTML = rows.length
        ? `<p class="muted" style="margin:0 4px 10px;">${t("perf_working_day_progress").replace("{elapsed}", rows[0].working_days.elapsed).replace("{total}", rows[0].working_days.total)}</p>${basisNoteHtml(rows.find((r) => r.basis)?.basis)}${rows.map(channelCardHtml).join("")}`
        : `<p class="empty-state">${t("perf_no_plan_yet")}</p>`;
      wireDrilldowns(bodyEl);
    } catch (err) {
      bodyEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }

  paintShell();
}

// --- Management: Overview / Planning / Approvals -----------------------

async function renderManagementView(root, navigate, managerId, initialTab = null) {
  let month = currentMonthStart();
  // ?tab=approvals / planning / history comes from a notification's link.
  let tab = ["overview", "planning", "approvals", "history"].includes(initialTab) ? initialTab : "overview";

  const TABS = [
    { key: "overview", label: t("perf_overview") },
    { key: "planning", label: t("perf_planning") },
    { key: "approvals", label: t("perf_approvals") },
    { key: "history", label: t("perf_history") },
    ...(isPerfCeo() ? [{ key: "data_quality", label: t("perf_data_quality") }] : []),
  ];

  function paintShell() {
    const showMonthFilter = tab === "overview" || tab === "planning";
    const activeLabel = TABS.find((x) => x.key === tab)?.label ?? "";
    root.innerHTML = `
      <div class="detail-view">
        ${pageHeaderHtml("team_performance", month, showMonthFilter)}
        <div class="filter-dropdown-wrap perf-tab-filter-wrap" id="perf-tab-filter-wrap">
          <button type="button" class="filter-dropdown-btn perf-tab-filter-btn" id="perf-tab-filter-btn" aria-haspopup="true" aria-expanded="false" aria-controls="perf-tab-filter-menu">
            ${icons.menu}
            <span>${escapeHtml(activeLabel)}</span>
          </button>
          <div class="filter-dropdown-menu perf-tab-filter-menu" id="perf-tab-filter-menu" role="menu" hidden>
            ${TABS.map(
              (x) =>
                `<button type="button" role="menuitemradio" aria-checked="${x.key === tab}" class="${x.key === tab ? "perf-tab-menu-selected" : ""}" data-tab="${x.key}">${escapeHtml(x.label)}</button>`
            ).join("")}
          </div>
        </div>
        <div id="perf-body" style="margin-top:12px;"><p class="loading-state" role="status">${t("loading")}</p></div>
      </div>
    `;
    const container = root.querySelector(".detail-view");
    container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));

    refreshOnPull(container, loadTab);
    const tabWrap = container.querySelector("#perf-tab-filter-wrap");
    const tabBtn = tabWrap.querySelector("#perf-tab-filter-btn");
    const tabMenu = tabWrap.querySelector("#perf-tab-filter-menu");
    tabBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      tabMenu.hidden = !tabMenu.hidden;
      tabBtn.setAttribute("aria-expanded", String(!tabMenu.hidden));
    });
    tabMenu.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        tab = btn.dataset.tab;
        paintShell();
      });
    });
    container.addEventListener("click", () => {
      if (!tabMenu.hidden) {
        tabMenu.hidden = true;
        tabBtn.setAttribute("aria-expanded", "false");
      }
    });

    if (showMonthFilter) {
      wireMonthPicker(container, month, (newMonth) => {
        month = newMonth;
        paintShell();
      });
    }
    loadTab();
  }

  async function loadTab() {
    const bodyEl = root.querySelector("#perf-body");
    try {
      if (tab === "overview") await loadOverview(bodyEl);
      else if (tab === "planning") await loadPlanning(bodyEl);
      else if (tab === "approvals") await loadApprovals(bodyEl);
      else if (tab === "history") await loadHistory(bodyEl);
      else await loadDataQuality(bodyEl);
    } catch (err) {
      bodyEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }

  async function loadOverview(bodyEl) {
    const plan = await api.getPerfPlanForMonth(month);
    if (!plan) {
      bodyEl.innerHTML = `<p class="empty-state">${t("perf_no_plan_yet")}</p>`;
      return;
    }
    if (plan.status !== "approved") {
      bodyEl.innerHTML = `<p class="empty-state">${statusBadgeHtml(plan.status === "pending_approval" ? "on_track" : "at_risk")} ${t(`perf_status_${plan.status}`)}</p>`;
      return;
    }
    const dashboard = await api.getPerfDashboard(plan.id);
    let channels = dashboard.channels;
    let scopedNote = "";
    if (managerId != null) {
      // Channels don't carry manager_user_id on the dashboard row itself
      // (see channelCardHtml -- it's built from perf_plan_targets joined
      // to sales_channels), so resolve it separately via the channels
      // list this same screen already fetches for Planning.
      const allChannels = await api.getPerfChannels();
      const ownedChannelIds = new Set(allChannels.filter((c) => c.manager_user_id === managerId).map((c) => c.id));
      const filtered = channels.filter((row) => ownedChannelIds.has(row.channel_id));
      if (filtered.length) {
        channels = filtered;
        scopedNote = `<p class="muted" style="margin:0 4px 10px;">${t("perf_scoped_to_manager")}</p>`;
      }
    }
    bodyEl.innerHTML = `
      <div class="perf-overview-toolbar">
        <p class="muted" style="margin:0;">${t("perf_working_day_progress").replace("{elapsed}", dashboard.working_days.elapsed).replace("{total}", dashboard.working_days.total)}</p>
        ${managerId == null ? needsAttentionHtml(dashboard.needs_attention) : ""}
      </div>
      ${scopedNote}
      ${basisNoteHtml(dashboard.basis)}
      ${dashboard.closed_on_excel ? `<p class="muted perf-basis-note">${escapeHtml(t("perf_closed_on_excel"))}</p>` : ""}
      ${managerId == null && channels.length ? aggregateBarHtml(channels, dashboard.outside_plan, dashboard.basis) : ""}
      <div class="perf-channel-grid">${channels.map(channelCardHtml).join("")}</div>
    `;
    wireDrilldowns(bodyEl);
    wireNeedsAttention(bodyEl);
  }

  async function loadPlanning(bodyEl) {
    const plan = await api.getPerfPlanForMonth(month);
    if (!plan) {
      bodyEl.innerHTML = `<button type="button" class="btn btn-primary btn-block" id="perf-new-plan-btn">+ ${t("perf_new_plan")}</button>`;
      bodyEl.querySelector("#perf-new-plan-btn").addEventListener("click", async () => {
        await api.createPerfPlan(month, shiftMonth(month, -1));
        loadTab();
      });
      return;
    }
    renderPlanningGrid(bodyEl, plan);
  }

  function renderPlanningGrid(bodyEl, plan) {
    const targetsByChannel = new Map(plan.targets.map((t) => [t.channel_id, t]));

    api.getPerfChannels().then((channels) => {
      // A rejected plan is editable/resubmittable exactly like a draft --
      // being sent back for revision is the whole point of "rejected"; see
      // the matching comments on PUT /targets/:channelId and POST /submit
      // in server/src/reports/routes/teamPerformance.js for why (it used to be a
      // dead end with no way back to draft).
      const isEditableStatus = plan.status === "draft" || plan.status === "rejected";
      const canSubmit = isEditableStatus && plan.targets.length > 0;
      const isRevise = plan.status === "approved" && isPerfCeo();
      const canClose = plan.status === "approved" && canCloseMonth();
      // Manual unblock: pull a pending_approval/approved plan straight back
      // to draft instead of waiting on a reviewer or being limited to the
      // CEO-only Revise flow -- see canReopenPerfPlanAsDraft in state.js and
      // POST /plans/:id/reopen-as-draft in teamPerformance.js.
      const canReopen = (plan.status === "pending_approval" || plan.status === "approved") && canReopenPerfPlanAsDraft();
      bodyEl.innerHTML = `
        <div class="card" style="margin-bottom:10px;">
          <strong>${t(`perf_status_${plan.status}`)}</strong>
          <span class="muted"> · v${plan.version}</span>
          ${plan.status === "rejected" && plan.rejected_reason ? `<p class="muted" style="margin:6px 0 0;">${t("perf_rejected_reason_label")}${labelColon()}${escapeHtml(plan.rejected_reason)}</p>` : ""}
        </div>
        <div class="card-list" id="perf-channel-list"></div>
        ${isEditableStatus ? `<button type="button" class="btn btn-primary btn-block" id="perf-submit-btn" ${canSubmit ? "" : "disabled"} style="margin-top:12px;">${canReviewPerfPlan(state.user?.role) ? t("perf_approve") : plan.status === "rejected" ? t("perf_resubmit_for_approval") : t("perf_submit_for_approval")}</button>` : ""}
        ${canReopen ? `<button type="button" class="btn btn-block" id="perf-reopen-btn" style="margin-top:12px;">${t("perf_reopen_as_draft")}</button>` : ""}
        ${canClose ? `<button type="button" class="btn btn-block" id="perf-close-btn" style="margin-top:12px;">${t("perf_close_month")}</button>` : ""}
      `;
      const listEl = bodyEl.querySelector("#perf-channel-list");
      listEl.innerHTML = channels
        .map((c) => {
          const target = targetsByChannel.get(c.id);
          const editable = (isEditableStatus && canEditChannelPlan(c.owner_role)) || isRevise;
          return `
        <button type="button" class="card settings-list-row" data-channel-id="${c.id}" ${editable ? "" : "disabled"}>
          <span class="settings-row-label">${escapeHtml(c.name)}</span>
          <span class="settings-row-value muted">${target ? formatAmd(Number(target.sales_target_amd)) : "—"}</span>
          ${editable ? `<span class="settings-row-chevron">›</span>` : ""}
        </button>`;
        })
        .join("");

      listEl.querySelectorAll("[data-channel-id]:not([disabled])").forEach((btn) => {
        btn.addEventListener("click", () => {
          const channelId = Number(btn.dataset.channelId);
          const channel = channels.find((c) => c.id === channelId);
          openTargetSheet({
            channel,
            planId: plan.id,
            target: targetsByChannel.get(channelId),
            mode: isRevise ? "revise" : "edit",
            onSaved: () => loadTab(),
          });
        });
      });

      bodyEl.querySelector("#perf-submit-btn")?.addEventListener("click", async (e) => {
        e.currentTarget.disabled = true;
        try {
          await api.submitPerfPlan(plan.id);
          loadTab();
        } catch (err) {
          alert(err.message);
          e.currentTarget.disabled = false;
        }
      });

      bodyEl.querySelector("#perf-reopen-btn")?.addEventListener("click", async (e) => {
        if (!confirm(t("perf_reopen_as_draft_confirm"))) return;
        e.currentTarget.disabled = true;
        try {
          await api.reopenPerfPlanAsDraft(plan.id);
          loadTab();
        } catch (err) {
          alert(err.message);
          e.currentTarget.disabled = false;
        }
      });

      bodyEl.querySelector("#perf-close-btn")?.addEventListener("click", async (e) => {
        if (!confirm(t("perf_close_month_confirm"))) return;
        e.currentTarget.disabled = true;
        try {
          await api.closePerfMonth(plan.id);
          loadTab();
        } catch (err) {
          alert(err.message);
          e.currentTarget.disabled = false;
        }
      });
    });
  }

  async function loadApprovals(bodyEl) {
    const approvals = await api.getPerfApprovals();
    if (!approvals.length) {
      bodyEl.innerHTML = `<p class="empty-state">${t("perf_no_approvals")}</p>`;
      return;
    }
    bodyEl.innerHTML = approvals
      .map(
        (a) => `
      <button type="button" class="card settings-list-row" data-plan-id="${a.id}">
        <span class="settings-row-label">${escapeHtml(formatMonthLabel(a.month))}<br/><span class="muted">${t("perf_submitted_by")}${labelColon()}${escapeHtml(a.submitted_by_name)} · ${a.channel_count} ${t("perf_channel_count")}</span></span>
        <span class="settings-row-chevron">›</span>
      </button>`
      )
      .join("");
    bodyEl.querySelectorAll("[data-plan-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const planId = Number(btn.dataset.planId);
        const approval = approvals.find((a) => a.id === planId);
        await openReviewSheet(planId, approval.submitted_by_role, () => loadTab());
      });
    });
  }

  async function loadHistory(bodyEl) {
    const months = await api.getPerfHistoryList();
    if (!months.length) {
      bodyEl.innerHTML = `<p class="empty-state">${t("perf_no_plan_yet")}</p>`;
      return;
    }
    bodyEl.innerHTML = months
      .map(
        (m) => `
      <button type="button" class="card settings-list-row" data-history-plan-id="${m.id}">
        <span class="settings-row-label">${escapeHtml(formatMonthLabel(m.month))}<br/><span class="muted">${t(`perf_status_${m.status}`)} · v${m.version} · ${m.channel_count} ${t("perf_channel_count")}</span></span>
        <span class="settings-row-chevron">›</span>
      </button>`
      )
      .join("");
    bodyEl.querySelectorAll("[data-history-plan-id]").forEach((btn) => {
      btn.addEventListener("click", () => openHistorySheet(Number(btn.dataset.historyPlanId)));
    });
  }

  // Configuration gaps that make a channel's numbers wrong or invisible on
  // this module's own dashboards -- Excel sync reaching a rep_name with no
  // matching channel, a channel that's gone quiet, an owner with nobody
  // assigned. Not a general app health check, just what breaks Team
  // Performance specifically (see the /data-quality route's own comment).
  async function loadDataQuality(bodyEl) {
    const dq = await api.getPerfDataQuality();
    const sections = [
      {
        key: "unmappedSalesReps",
        rows: dq.unmappedSalesReps,
        title: t("perf_dq_unmapped_sales"),
        render: (r) => `${escapeHtml(r.rep_name)} <span class="muted">· ${t("perf_dq_latest")}${labelColon()}${new Date(r.latest_sync).toLocaleDateString()}</span>`,
      },
      {
        key: "unmappedErpReps",
        rows: dq.unmappedErpReps,
        title: t("perf_dq_unmapped_customers"),
        render: (r) => `${escapeHtml(r.assigned_sales_rep)} <span class="muted">· ${r.customer_count} ${t("perf_dq_customers_unit")}</span>`,
      },
      {
        key: "staleChannels",
        rows: dq.staleChannels,
        title: t("perf_dq_stale"),
        render: (r) => `${escapeHtml(r.name)} <span class="muted">· ${t("perf_dq_latest")}${labelColon()}${r.latest_sync ? new Date(r.latest_sync).toLocaleDateString() : t("perf_dq_never")}</span>`,
      },
      {
        key: "unassignedChannels",
        rows: dq.unassignedChannels,
        title: t("perf_dq_unassigned"),
        render: (r) => escapeHtml(r.name),
      },
    ];
    const totalIssues = sections.reduce((sum, s) => sum + s.rows.length, 0);
    if (!totalIssues) {
      bodyEl.innerHTML = `<p class="empty-state">${t("perf_dq_clean")}</p>`;
      return;
    }
    bodyEl.innerHTML = sections
      .filter((s) => s.rows.length)
      .map(
        (s) => `
      <div class="card" style="margin-bottom:10px;">
        <strong>${s.title}</strong> <span class="muted">(${s.rows.length})</span>
        <div class="card-list" style="margin-top:8px;">
          ${s.rows.map((r) => `<div class="perf-dq-row">${s.render(r)}</div>`).join("")}
        </div>
      </div>`
      )
      .join("");
  }

  paintShell();
}

// Read-only: version chain + audit trail for one month, plus its final
// numbers if the plan reached 'closed' -- the record of what actually
// happened, not an editing surface (edits only ever happen through
// Planning/Approvals on the current live plan for a month).
async function openHistorySheet(planId) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${t("perf_history")}</h2>
      <div id="perf-history-body"><p class="loading-state" role="status">${t("loading")}</p></div>
      <div class="sheet-actions"><button type="button" class="btn" id="close-perf-history">${t("cancel")}</button></div>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.querySelector("#close-perf-history").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

  const bodyEl = overlay.querySelector("#perf-history-body");
  try {
    const [plan, versions, audit] = await Promise.all([
      api.getPerfPlan(planId),
      api.getPerfPlanHistory(planId),
      api.getPerfPlanAudit(planId),
    ]);

    let dashboardHtml = "";
    if (plan.status === "closed") {
      const dashboard = await api.getPerfDashboard(planId);
      dashboardHtml = dashboard.channels.map(channelCardHtml).join("");
    }

    bodyEl.innerHTML = `
      <h3>${escapeHtml(formatMonthLabel(plan.month))}</h3>
      <div class="card-list" style="margin-bottom:14px;">
        ${versions
          .map(
            (v) => `
          <div class="card"><strong>v${v.version}</strong> <span class="muted">${t(`perf_status_${v.status}`)}${v.revision_reason ? ` — ${escapeHtml(v.revision_reason)}` : ""}</span></div>`
          )
          .join("")}
      </div>
      ${dashboardHtml}
      <h3 style="margin-top:14px;">${t("perf_audit_trail")}</h3>
      <div class="card-list">
        ${audit
          .map(
            (a) => `
          <div class="card"><span class="muted">${new Date(a.created_at).toLocaleString()} · ${escapeHtml(a.actor_name)}</span><div>${escapeHtml(a.action)}${a.reason ? ` — ${escapeHtml(a.reason)}` : ""}</div></div>`
          )
          .join("")}
      </div>
    `;
    wireDrilldowns(bodyEl);
  } catch (err) {
    bodyEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

// A single channel's Sales target -- the only thing Team Performance plans
// now (Collections/new-customers/brand-liter targets were dropped; see the
// matching server-side simplification). Still worth its own small sheet
// rather than an inline input on the planning grid row, since Revise needs
// the same form with a reason prompt on submit.
function openTargetSheet({ channel, planId, target, mode = "edit", onSaved }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${escapeHtml(channel.name)}</h2>
      <form id="perf-target-form">
        <label>${t("perf_sales")}<input type="number" name="sales_target_amd" min="0" value="${target ? Number(target.sales_target_amd) : ""}" /></label>
        <p class="form-error" id="perf-target-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="cancel-perf-target">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary">${mode === "revise" ? t("perf_revise") : t("save")}</button>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);

  function close() {
    overlay.remove();
  }
  overlay.querySelector("#cancel-perf-target").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());

  const form = overlay.querySelector("#perf-target-form");
  const errorEl = overlay.querySelector("#perf-target-error");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const submitBtn = form.querySelector('button[type="submit"]');

    if (mode === "revise") {
      const reason = prompt(t("perf_revise_reason_prompt"));
      if (!reason) return;
      submitBtn.disabled = true;
      try {
        await api.revisePerfPlan(planId, reason, [
          {
            channel_id: channel.id,
            sales_target_amd: Number(data.get("sales_target_amd")) || 0,
          },
        ]);
        close();
        onSaved();
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        submitBtn.disabled = false;
      }
      return;
    }

    submitBtn.disabled = true;
    try {
      await api.savePerfTargets(planId, channel.id, {
        sales_target_amd: Number(data.get("sales_target_amd")) || 0,
      });
      close();
      onSaved();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      submitBtn.disabled = false;
    }
  });
}

async function openReviewSheet(planId, submittedByRole, onDone) {
  const plan = await api.getPerfPlan(planId);
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  const canReview = canReviewPerfPlan(submittedByRole);
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${escapeHtml(formatMonthLabel(plan.month))} · v${plan.version}</h2>
      <div class="card-list">
        ${plan.targets
          .map(
            (t) => `
          <div class="card">
            <strong>${escapeHtml(t.channel_name)}</strong>
            <div class="muted">${formatAmd(Number(t.sales_target_amd))}</div>
          </div>`
          )
          .join("")}
      </div>
      <div class="perf-comments">
        <strong>${t("perf_comments") ?? "Comments"}</strong>
        <div class="card-list" id="perf-comment-list">
          ${plan.comments
            .map(
              (c) =>
                `<div class="card"><span class="muted">${escapeHtml(c.author_name)} · ${new Date(c.created_at).toLocaleDateString()}</span><p style="margin:4px 0 0;">${escapeHtml(c.body)}</p></div>`
            )
            .join("") || `<p class="muted" id="perf-no-comments">${t("perf_no_comments") ?? ""}</p>`}
        </div>
        <form id="perf-comment-form" style="display:flex;gap:8px;margin-top:8px;">
          <input type="text" name="body" placeholder="${t("perf_comment_placeholder")}" style="flex:1;" />
          <button type="submit" class="btn">${t("perf_add_comment")}</button>
        </form>
      </div>
      <p class="form-error" id="perf-review-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="cancel-perf-review">${t("cancel")}</button>
        ${canReview ? `<button type="button" class="btn btn-danger" id="perf-review-reject">${t("perf_reject")}</button><button type="button" class="btn btn-primary" id="perf-review-approve">${t("perf_approve")}</button>` : ""}
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);

  function close() {
    overlay.remove();
  }
  overlay.querySelector("#cancel-perf-review").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());

  overlay.querySelector("#perf-comment-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const input = form.querySelector('input[name="body"]');
    if (!input.value.trim()) return;
    const submitBtn = form.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    try {
      const comment = await api.addPerfComment(planId, input.value.trim());
      const listEl = overlay.querySelector("#perf-comment-list");
      listEl.querySelector("#perf-no-comments")?.remove();
      listEl.insertAdjacentHTML(
        "beforeend",
        `<div class="card"><span class="muted">${escapeHtml(comment.author_name ?? state.user.name)} · ${new Date(comment.created_at).toLocaleDateString()}</span><p style="margin:4px 0 0;">${escapeHtml(comment.body)}</p></div>`
      );
      input.value = "";
    } catch (err) {
      alert(err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });

  const errorEl = overlay.querySelector("#perf-review-error");
  overlay.querySelector("#perf-review-approve")?.addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    try {
      await api.approvePerfPlan(planId);
      close();
      onDone();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      e.currentTarget.disabled = false;
    }
  });
  overlay.querySelector("#perf-review-reject")?.addEventListener("click", async (e) => {
    const reason = prompt(t("perf_reject_reason_prompt"));
    if (!reason) return;
    e.currentTarget.disabled = true;
    try {
      await api.rejectPerfPlan(planId, reason);
      close();
      onDone();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      e.currentTarget.disabled = false;
    }
  });
}
