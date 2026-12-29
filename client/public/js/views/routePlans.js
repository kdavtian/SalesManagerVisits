import { api } from "../api.js";
import { escapeHtml, activateDialog, planTitle, neverVisitedMarkHtml, overdueMarkHtml } from "../util.js";
import { t } from "../i18n.js";
import { state, canPlanForOthers, canViewAllRoutePlans } from "../state.js";
import { canReviewRoutePlanSuggestions } from "../shared/roles.js";
import { buildCustomerTree, renderTriStateTree } from "../regionTree.js";
import { icons } from "../icons.js";
import { personName } from "../peopleNames.js";

// The Route Plans screen kept in the back stack is a DOM snapshot; the plan editor (routePlanSets.js) calls this after it
// changed something so that going back shows the new state instead of the old one.
export const routePlansPage = { refresh: null };

const WEEKDAY_KEYS = ["weekday_sun", "weekday_mon", "weekday_tue", "weekday_wed", "weekday_thu", "weekday_fri", "weekday_sat"];
// Display order only -- day_of_week values stay 0=Sun..6=Sat (JS Date#getDay()),
// but the week is shown Monday-first everywhere in the UI.
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
// A region/subregion group header shows at most this many real day badges
// before collapsing the rest into a "+N" overflow badge -- past 3, a
// region covered every day of the week would otherwise print 6-7 pills
// across the header and defeat the point of a quick glance.
const MAX_GROUP_DAY_BADGES = 3;

// Route Plans is the recurring weekday cycle -- "every Monday, Rita visits
// these 6 customers". It's the same visit_plan_rules data the Map page's
// quick planner writes, just with its own dedicated overview (all reps x
// all weekdays at a glance) and a guided create flow (rep -> day(s) ->
// pick straight from that rep's assigned customers) for a
// director/ceo/admin planning on someone else's behalf.
// Red badge on "View customers": how many of the person's customers are on no weekday of the plan (owner, 2026-10-24).
const unplannedBadgeHtml = (n) => (n > 0 ? ` <span class="count-badge route-plan-unplanned-badge" aria-label="${escapeHtml(t("route_plan_unplanned_count").replace("{n}", n))}">${n}</span>` : "");

export async function renderRoutePlans(root, navigate) {
  const canManage = canPlanForOthers();
  // The accountant sees every rep's plan but cannot change it.
  const canViewAll = canViewAllRoutePlans();

  root.innerHTML = `
    <div class="detail-view">
      <div class="detail-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <div class="detail-header-title"><h1>${t("route_plans")}</h1></div>
      </div>
      ${canManage ? `<div class="rps-top-row"><button type="button" class="btn btn-primary" id="new-route-plan-btn">+ ${t("new_route_plan")}</button><button type="button" class="btn rps-auto-btn" id="auto-route-plan-btn">${t("auto_route_plan")}</button></div>` : ""}
      ${canManage ? `<button type="button" class="btn btn-block desk-inline" id="route-distribution-btn" style="margin-top:8px;">${t("route_distribution_title")}</button>` : ""}
      ${canReviewRoutePlanSuggestions(state.user?.role) ? `<button type="button" class="btn btn-block" id="route-plan-suggestions-btn" style="margin-top:8px;">${t("rps_open")}<span class="badge rps-count" id="rps-count" hidden></span></button>` : ""}
      ${canViewAll ? `<div id="route-plan-sets-card" style="margin-top:12px;"></div>` : ""}
      <p class="form-error" id="route-plans-error" hidden></p>
      <div id="route-plans-body" style="margin-top:12px;"><p class="loading-state" role="status">${t("loading")}</p></div>
    </div>
  `;
  const container = root.querySelector(".detail-view");
  container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));
  const suggestionsBtn = container.querySelector("#route-plan-suggestions-btn");
  if (suggestionsBtn) {
    suggestionsBtn.addEventListener("click", () => navigate("#/route-plan-suggestions"));
    // the waiting number on the button (never blocks the screen)
    api
      .listRoutePlanSuggestions()
      .then((r) => {
        const badge = container.querySelector("#rps-count");
        if (badge && r.pending.length) {
          badge.textContent = String(r.pending.length);
          badge.hidden = false;
        }
      })
      .catch(() => {});
  }
  const bodyEl = container.querySelector("#route-plans-body");
  const errorEl = container.querySelector("#route-plans-error");

  async function load() {
    bodyEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    try {
      if (canViewAll) {
        const overview = await api.getRoutePlansOverview();
        paintOverview(overview);
      } else {
        await paintOwnWeek();
      }
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }

  function paintOverview(overview) {
    if (!overview.length) {
      bodyEl.innerHTML = `<p class="empty-state">${t("no_sales_reps_yet")}</p>`;
      return;
    }
    // One card per PLAN: a person who also owns a separately planned channel (SM B2B) has a second card for it.
    bodyEl.innerHTML = overview
      .flatMap((rep) => (rep.plans?.length ? rep.plans : [{ scope: "", days: rep.days }]).map((plan) => ({ rep, plan })))
      .map(({ rep, plan }) => {
        const byDay = new Map(plan.days.map((d) => [d.day_of_week, d]));
        const planName = planTitle(rep.user_name, plan.scope);
        const attrs = `data-user-id="${rep.user_id}" data-user-name="${escapeHtml(planName)}" data-scope="${escapeHtml(plan.scope)}"`;
        return `
      <div class="card route-plan-rep-card">
        <div class="route-plan-rep-header">
          <strong>${escapeHtml(planName)}</strong>
          ${plan.scope ? "" : rep.position ? `<span class="muted">${escapeHtml(rep.position)}</span>` : ""}
        </div>
        <div class="route-plan-week-row">
          ${WEEKDAY_ORDER.map((i) => {
            const day = byDay.get(i);
            const count = day?.customer_count ?? 0;
            return `<button type="button" class="route-plan-day-chip ${count ? "route-plan-day-chip-active" : ""}" ${attrs} data-day="${i}">
              <span class="route-plan-day-label">${t(WEEKDAY_KEYS[i])}</span>
              <span class="route-plan-day-count">${count || "–"}</span>
            </button>`;
          }).join("")}
        </div>
        <button type="button" class="btn route-plan-view-customers-btn" ${attrs}>${t("view_customers")}${unplannedBadgeHtml(plan.unplanned_count)}</button>
      </div>`;
      })
      .join("");

    bodyEl.querySelectorAll(".route-plan-day-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!canManage) {
          openCustomersByDaySheet(Number(btn.dataset.userId), btn.dataset.userName, btn.dataset.scope);
          return;
        }
        openEditSheet(Number(btn.dataset.userId), btn.dataset.userName, Number(btn.dataset.day), load, btn.dataset.scope);
      });
    });
    // Tapping the red number inside the button opens the list of only the customers that are on no plan day.
    bodyEl.querySelectorAll(".route-plan-view-customers-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        openCustomersByDaySheet(Number(btn.dataset.userId), btn.dataset.userName, btn.dataset.scope, { unplannedOnly: Boolean(e.target.closest(".route-plan-unplanned-badge")) });
      });
    });
  }

  async function paintOwnWeek() {
    const { plans } = await api.getMyRoutePlans();
    bodyEl.innerHTML = `
      <p class="muted" style="margin: 0 4px 10px;">${t("route_plan_own_hint")}</p>
      ${plans
        .map((plan) => {
          const byDay = new Map(plan.days.map((d) => [d.day_of_week, d]));
          return `
      ${plan.scope ? `<h2 class="route-plan-scope-title">${escapeHtml(planTitle(personName(state.user.name), plan.scope))}</h2>` : ""}
      <div class="route-plan-week-row route-plan-week-row-standalone">
        ${WEEKDAY_ORDER.map((i) => {
          const count = byDay.get(i)?.customer_count ?? 0;
          return `<button type="button" class="route-plan-day-chip ${count ? "route-plan-day-chip-active" : ""}" data-scope="${escapeHtml(plan.scope)}" data-day="${i}">
            <span class="route-plan-day-label">${t(WEEKDAY_KEYS[i])}</span>
            <span class="route-plan-day-count">${count || "–"}</span>
          </button>`;
        }).join("")}
      </div>
      <button type="button" class="btn route-plan-view-customers-btn" data-scope="${escapeHtml(plan.scope)}">${t("view_customers")}${unplannedBadgeHtml(plan.unplanned_count)}</button>`;
        })
        .join("")}
    `;
    bodyEl.querySelectorAll(".route-plan-day-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        openEditSheet(state.user.id, planTitle(personName(state.user.name), btn.dataset.scope), Number(btn.dataset.day), load, btn.dataset.scope);
      });
    });
    bodyEl.querySelectorAll(".route-plan-view-customers-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        openCustomersByDaySheet(state.user.id, planTitle(personName(state.user.name), btn.dataset.scope), btn.dataset.scope, { unplannedOnly: Boolean(e.target.closest(".route-plan-unplanned-badge")) });
      });
    });
  }

  container.querySelector("#route-distribution-btn")?.addEventListener("click", () => navigate("#/route-distribution"));
  container.querySelector("#new-route-plan-btn")?.addEventListener("click", () => {
    openNewRoutePlanFlow(load);
  });
  container.querySelector("#auto-route-plan-btn")?.addEventListener("click", async () => {
    (await import("./routePlanSets.js")).openAutoPlanSheet(navigate);
  });
  const setsCard = container.querySelector("#route-plan-sets-card");
  const paintSets = async () => {
    if (setsCard) (await import("./routePlanSets.js")).renderPlanSetsCard(setsCard, navigate);
  };
  routePlansPage.refresh = () => {
    paintSets();
    load();
  };
  paintSets();

  await load();
}

// Step 3 of the flow, also reused as the direct edit sheet when tapping an
// existing day chip: a plain multi-day-aware customer picker for one rep,
// scoped to that rep's assigned customers (assigned_manager_id) -- not the
// whole customer book, since a route plan is about who this rep already
// owns, not a general-purpose customer browser.
async function openCustomerPickSheet({ userId, userName, days, existingCustomerIds = [], existingIdsPromise = null, onSaved, scope = "" }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay sheet-overlay-light";
  overlay.innerHTML = `
    <div class="sheet route-plan-sheet">
      <h2>${escapeHtml(userName)}</h2>
      <p class="muted">${[...days].sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b)).map((d) => t(WEEKDAY_KEYS[d])).join(", ")}</p>
      <div id="route-plan-customer-list" class="plan-day-list"><p class="loading-state" role="status">${t("loading")}</p></div>
      <p class="form-error" id="route-plan-picker-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="cancel-route-plan-picker">${t("cancel")}</button>
        <button type="button" class="btn btn-primary" id="save-route-plan-picker">${t("save_plan")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);

  function close() {
    overlay.remove();
  }
  overlay.querySelector("#cancel-route-plan-picker").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());

  const listEl = overlay.querySelector("#route-plan-customer-list");
  const errorEl = overlay.querySelector("#route-plan-picker-error");
  const saveBtn = overlay.querySelector("#save-route-plan-picker");

  let selectedIds = new Set(existingCustomerIds);

  try {
    // The sheet is already on screen; its two reads run in parallel. The
    // light route-plan customer list (id, name, region, subregion) replaces
    // the full customer list, which carried ~700 bytes and several computed
    // visit-status columns per customer that this picker never shows.
    const [existing, { customers: all }] = await Promise.all([existingIdsPromise ?? existingCustomerIds, api.getRoutePlanCustomers(userId, scope)]);
    // competitors are not visited: they never appear in the picker (owner, 2026-11-03), and saving drops one that was in the plan
    const customers = all.filter((c) => c.customer_tier !== "competitor");
    // only this plan's customers can be ticked (the person's other plan keeps its own)
    const listed = new Set(customers.map((c) => c.id));
    selectedIds = new Set(existing.filter((id) => listed.has(Number(id))));
    if (!customers.length) {
      listEl.innerHTML = `<p class="empty-state">${t("no_assigned_customers")}</p>`;
      saveBtn.disabled = true;
    } else {
      selectedIds = renderTriStateTree(listEl, {
        tree: buildCustomerTree(customers),
        initialSelectedIds: selectedIds,
        countUnitLabel: t("perf_dq_customers_unit"),
        totalLabel: (n) => t("customers_selected_count").replace("{n}", n),
      });
    }
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  }

  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    // renderTriStateTree's selectedIds Set is normalized to strings
    // (see regionTree.js) -- back to numbers for the customer-id API.
    const ids = [...selectedIds].map(Number);
    try {
      // Each day is its own row (UNIQUE on user_id + day_of_week, see the
      // ON CONFLICT upsert in visitPlans.js), so there's no shared state
      // for concurrent writes to race on -- safe to fire all of them at
      // once instead of waiting on each day's round trip before starting
      // the next, which serialized up to 7 sequential requests on what's
      // often a slow field connection.
      await Promise.all(days.map((day) => api.saveVisitPlanRule(day, [], userId, ids, scope)));
      close();
      onSaved();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      saveBtn.disabled = false;
    }
  });
}


async function openEditSheet(userId, userName, dayOfWeek, onSaved, scope = "") {
  // Open the sheet at once (with its loading state) and fetch inside it, so a
  // tap always gives immediate feedback instead of waiting on a request first.
  const existingIdsPromise = api
    .getVisitPlanRules(userId)
    .then((rules) => rules.find((r) => r.day_of_week === dayOfWeek)?.customer_ids ?? [])
    .catch(() => []);
  await openCustomerPickSheet({ userId, userName, days: [dayOfWeek], existingIdsPromise, onSaved, scope });
}

// Read-only Region -> Subregion -> Customer accordion for the "View
// customers" sheet -- same shape as regionTree.js's tri-state tree, but
// each leaf row shows day badges instead of a checkbox, so it can't just
// reuse renderTriStateTree. Kept local to this file rather than added to
// the shared component, since nothing else needs a read-only badge variant.
function sortLeavesUnplannedFirst(nodes, daysById) {
  for (const node of nodes) {
    if (node.leaves) {
      node.leaves.sort((a, b) => {
        const aPlanned = (daysById.get(a.id) || []).length > 0;
        const bPlanned = (daysById.get(b.id) || []).length > 0;
        if (aPlanned !== bPlanned) return aPlanned ? 1 : -1;
        return a.name.localeCompare(b.name);
      });
    }
    if (node.children) sortLeavesUnplannedFirst(node.children, daysById);
  }
}

function customerRowHtml(leaf, daysById) {
  const days = daysById.get(leaf.id) || [];
  const badges = days.length
    ? [...days]
        .sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b))
        .map((d) => `<span class="route-plan-day-badge">${t(WEEKDAY_KEYS[d])}</span>`)
        .join("")
    : `<span class="route-plan-day-badge route-plan-day-badge-unplanned">${t("route_plan_unplanned")}</span>`;
  return `
    <div class="route-plan-customer-row">
      <span class="route-plan-customer-name">${escapeHtml(leaf.name)}</span>${leaf.never ? neverVisitedMarkHtml() : leaf.overdue ? overdueMarkHtml() : ""}
      <span class="route-plan-customer-badges">${badges}</span>
    </div>`;
}

// Union of every day covered by any customer under this group (region-level
// node.allIds spans all its subregions, subregion-level is just its own --
// see regionTree.js), capped at MAX_GROUP_DAY_BADGES real badges plus a
// "+N" overflow badge (its title lists the rest) so a region covering every
// day of the week doesn't print 6-7 pills across the header.
function groupDayBadgesHtml(node, daysById) {
  const daySet = new Set();
  for (const id of node.allIds) {
    for (const d of daysById.get(id) || []) daySet.add(d);
  }
  if (!daySet.size) return "";
  const sortedDays = [...daySet].sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b));
  const shown = sortedDays.slice(0, MAX_GROUP_DAY_BADGES);
  const overflowDays = sortedDays.slice(MAX_GROUP_DAY_BADGES);
  const badges = shown.map((d) => `<span class="route-plan-day-badge route-plan-day-badge-sm">${t(WEEKDAY_KEYS[d])}</span>`).join("");
  const overflowBadge = overflowDays.length
    ? `<span class="route-plan-day-badge route-plan-day-badge-sm route-plan-day-badge-overflow" title="${escapeHtml(overflowDays.map((d) => t(WEEKDAY_KEYS[d])).join(", "))}">+${overflowDays.length}</span>`
    : "";
  return badges + overflowBadge;
}

function customerGroupNodeHtml(node, daysById, nested) {
  const childrenHtml = node.children
    ? node.children.map((c) => customerGroupNodeHtml(c, daysById, true)).join("")
    : node.leaves.map((leaf) => customerRowHtml(leaf, daysById)).join("");
  const groupBadges = groupDayBadgesHtml(node, daysById);
  return `
    <div class="route-plan-tree-node ${nested ? "route-plan-tree-node-nested" : ""}">
      <div class="route-plan-tree-row" data-toggle="${escapeHtml(node.key)}" role="button" tabindex="0" aria-expanded="false">
        <span class="route-plan-tree-name">${escapeHtml(node.name)}</span>
        <span class="route-plan-tree-count">${node.customerCount} ${t("perf_dq_customers_unit")}</span>
        <span class="route-plan-tree-chevron" aria-hidden="true">${icons.chevronDown}</span>
      </div>
      ${groupBadges ? `<div class="route-plan-tree-group-badges">${groupBadges}</div>` : ""}
      <div class="route-plan-tree-children" data-children-for="${escapeHtml(node.key)}">
        <div class="route-plan-tree-children-inner">${childrenHtml}</div>
      </div>
    </div>`;
}

function renderCustomersByDayTree(listEl, tree, daysById, { expandAll = false } = {}) {
  listEl.innerHTML = `<div class="route-plan-tree">${tree.map((n) => customerGroupNodeHtml(n, daysById, false)).join("")}</div>`;
  if (expandAll) {
    listEl.querySelectorAll(".route-plan-tree-row[data-toggle]").forEach((row) => row.setAttribute("aria-expanded", "true"));
    listEl.querySelectorAll(".route-plan-tree-children").forEach((el) => el.classList.add("expanded"));
  }
  function toggleExpand(row) {
    const key = row.dataset.toggle;
    const childrenEl = listEl.querySelector(`.route-plan-tree-children[data-children-for="${key}"]`);
    const expanded = row.getAttribute("aria-expanded") === "true";
    row.setAttribute("aria-expanded", String(!expanded));
    childrenEl?.classList.toggle("expanded", !expanded);
  }
  listEl.querySelectorAll(".route-plan-tree-row[data-toggle]").forEach((row) => {
    row.addEventListener("click", () => toggleExpand(row));
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleExpand(row);
      }
    });
  });
}

// One rep's full assigned-customer list, grouped by region/subregion, each
// row tagged with the weekday(s) an active rule covers it on -- or a red
// "Unplanned" badge if it's on none, sorted first within its group so the
// gaps in the week are the first thing a manager sees, not something they
// have to hunt for by checking each day's chip one at a time.
// `unplannedOnly` (a tap on the red number of the button) starts with just the customers that are on no day, all groups open;
// the button under the heading switches between that and the full list.
async function openCustomersByDaySheet(userId, userName, scope = "", { unplannedOnly = false } = {}) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay sheet-overlay-light";
  overlay.innerHTML = `
    <div class="sheet route-plan-sheet">
      <h2>${escapeHtml(userName)}</h2>
      <p class="route-plan-tree-total" id="route-plan-customers-summary"></p>
      <button type="button" class="btn" id="route-plan-customers-toggle" hidden></button>
      <div id="route-plan-customers-tree"><p class="loading-state" role="status">${t("loading")}</p></div>
      <p class="form-error" id="route-plan-customers-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-primary" id="close-route-plan-customers">${t("done")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);

  function close() {
    overlay.remove();
  }
  overlay.querySelector("#close-route-plan-customers").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());

  const treeEl = overlay.querySelector("#route-plan-customers-tree");
  const summaryEl = overlay.querySelector("#route-plan-customers-summary");
  const toggleEl = overlay.querySelector("#route-plan-customers-toggle");
  const errorEl = overlay.querySelector("#route-plan-customers-error");

  try {
    const { customers } = await api.getRoutePlanCustomers(userId, scope);
    if (!customers.length) {
      treeEl.innerHTML = `<p class="empty-state">${t("no_assigned_customers")}</p>`;
      return;
    }
    const daysById = new Map(customers.map((c) => [c.id, c.days]));
    // same rule as the badge: never-visited channels and competitors do not need a place in the plan
    const isUnplanned = (c) => !c.days.length && c.requires_visit !== false && c.customer_tier !== "competitor";
    const unplanned = customers.filter(isUnplanned);
    summaryEl.textContent = unplanned.length ? t("route_plan_unplanned_count").replace("{n}", unplanned.length) : "";

    function paint() {
      const shown = unplannedOnly ? unplanned : customers;
      toggleEl.hidden = !unplanned.length;
      toggleEl.textContent = t(unplannedOnly ? "route_plan_show_all" : "route_plan_show_unplanned");
      if (!shown.length) {
        treeEl.innerHTML = `<p class="empty-state">${t("route_plan_all_planned")}</p>`;
        return;
      }
      const tree = buildCustomerTree(shown);
      sortLeavesUnplannedFirst(tree, daysById);
      renderCustomersByDayTree(treeEl, tree, daysById, { expandAll: unplannedOnly });
    }
    toggleEl.addEventListener("click", () => {
      unplannedOnly = !unplannedOnly;
      paint();
    });
    paint();
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  }
}

// The guided "New route plan" creation flow: pick the sales rep, then pick
// one or more weekdays to apply the same customer set to, then pick the
// customers. Each step replaces the sheet body so it reads as a wizard
// rather than one long form.
async function openNewRoutePlanFlow(onSaved) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay sheet-overlay-light";
  overlay.innerHTML = `
    <div class="sheet route-plan-sheet">
      <h2>${t("new_route_plan")}</h2>
      <div id="new-plan-step-body"><p class="loading-state" role="status">${t("loading")}</p></div>
      <p class="form-error" id="new-plan-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="cancel-new-plan">${t("cancel")}</button>
        <button type="button" class="btn btn-primary" id="next-new-plan">${t("next")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);

  function close() {
    overlay.remove();
  }
  overlay.querySelector("#cancel-new-plan").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());

  const stepBody = overlay.querySelector("#new-plan-step-body");
  const errorEl = overlay.querySelector("#new-plan-error");
  const nextBtn = overlay.querySelector("#next-new-plan");

  let step = 1;
  let selectedUserId = null;
  let selectedUserName = "";
  let selectedScope = "";
  let selectedDays = [];

  async function renderStep1() {
    nextBtn.textContent = t("next");
    errorEl.hidden = true;
    stepBody.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    // One row per PLAN: a person with a separately planned channel (SM B2B) is listed twice.
    let reps = [];
    try {
      const overview = await api.getRoutePlansOverview();
      reps = overview.flatMap((rep) =>
        (rep.plans?.length ? rep.plans : [{ scope: "" }]).map((plan) => ({ id: rep.user_id, name: planTitle(rep.user_name, plan.scope), scope: plan.scope, position: plan.scope ? "" : rep.position }))
      );
    } catch {
      try {
        reps = (await api.listPlannableUsers()).map((u) => ({ id: u.id, name: u.name, scope: "", position: u.position }));
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
      }
    }
    stepBody.innerHTML = `
      <p class="muted">${t("choose_sales_rep_hint")}</p>
      <div class="plan-day-list" id="rep-pick-list">
        ${
          reps.length
            ? reps
                .map(
                  (u) => `
          <label class="plan-day-row plan-day-row-radio">
            <input type="radio" name="rep-pick" value="${u.id}" data-name="${escapeHtml(u.name)}" data-scope="${escapeHtml(u.scope)}" />
            <span>${escapeHtml(u.name)}${u.position ? ` <span class="muted">(${escapeHtml(u.position)})</span>` : ""}</span>
          </label>`
                )
                .join("")
            : `<p class="empty-state">${t("no_sales_reps_yet")}</p>`
        }
      </div>
    `;
  }

  function renderStep2() {
    nextBtn.textContent = t("next");
    errorEl.hidden = true;
    stepBody.innerHTML = `
      <p class="muted">${t("choose_days_hint").replace("[name]", escapeHtml(selectedUserName))}</p>
      <div class="weekday-picker" id="new-plan-weekday-picker">
        ${WEEKDAY_ORDER.map(
          (i) => `<button type="button" class="weekday-btn ${selectedDays.includes(i) ? "weekday-btn-active" : ""}" data-day="${i}">${t(WEEKDAY_KEYS[i])}</button>`
        ).join("")}
      </div>
    `;
    stepBody.querySelectorAll(".weekday-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const day = Number(btn.dataset.day);
        if (selectedDays.includes(day)) {
          selectedDays = selectedDays.filter((d) => d !== day);
        } else {
          selectedDays.push(day);
        }
        btn.classList.toggle("weekday-btn-active");
      });
    });
  }

  // openCustomerPickSheet is event-driven (it returns once its own UI is
  // painted, not once the user finishes with it) -- so the wizard overlay
  // must close *before* handing off, not after awaiting this call.
  function renderStep3() {
    close();
    openCustomerPickSheet({
      userId: selectedUserId,
      userName: selectedUserName,
      days: selectedDays,
      existingCustomerIds: [],
      onSaved,
      scope: selectedScope,
    });
  }

  nextBtn.addEventListener("click", async () => {
    errorEl.hidden = true;
    if (step === 1) {
      const picked = stepBody.querySelector('input[name="rep-pick"]:checked');
      if (!picked) {
        errorEl.textContent = t("select_sales_rep_required");
        errorEl.hidden = false;
        return;
      }
      selectedUserId = Number(picked.value);
      selectedUserName = picked.dataset.name;
      selectedScope = picked.dataset.scope || "";
      step = 2;
      renderStep2();
    } else if (step === 2) {
      if (!selectedDays.length) {
        errorEl.textContent = t("select_day_required");
        errorEl.hidden = false;
        return;
      }
      step = 3;
      renderStep3();
    }
  });

  await renderStep1();
}
