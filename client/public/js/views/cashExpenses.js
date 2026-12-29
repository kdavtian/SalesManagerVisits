import { moneyTabsHtml, wireMoneyTabs } from "../moneyPages.js";
import { api } from "../api.js";
import { escapeHtml, formatAmd, activateDialog, parseDateOnly, monthShort, formatDateTime } from "../util.js";
import { t } from "../i18n.js";
import { icons } from "../icons.js";
import { state, seesFinancialExports } from "../state.js";
import { canRecordPayments } from "../shared/roles.js";
import { recordBadgeHtml } from "../paymentRecordSheet.js";
import { openExpense } from "../expenseRecordSheet.js";
import { installInlineClearButton } from "../searchBar.js";
import { textMatches } from "../shared/searchKey.js";
import { paintCached } from "../firstPaint.js";
import { refreshCache } from "../listCache.js";

// "15 Sep 2026" style, same short-date convention as sales.js's own
// formatSalesDateCaption -- parseDateOnly rather than `new Date(value)`
// since this is a date-only string.
function formatFilterDateCaption(dateOnly) {
  const d = parseDateOnly(dateOnly);
  if (!d) return String(dateOnly ?? "");
  const month = monthShort(d);
  return `${d.getDate()} ${month} ${d.getFullYear()}`;
}

export async function renderCashExpenses(root, navigate) {
  root.innerHTML = `
    <div class="detail-view">
      <div class="detail-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <div class="detail-header-title">
          <h1>${t("payments_title")}</h1>
        </div>
      </div>
      ${moneyTabsHtml("payments", "expenses")}
      <button type="button" class="btn btn-primary btn-block desk-inline" id="add-expense-btn">+ ${t("add_expense")}</button>
      <div class="expenses-filters">
        <input type="search" id="expenses-search" placeholder="${t("search_expenses")}" />
        <div class="pill-date-filter-wrap">
          <button type="button" class="pill-date-filter-btn" tabindex="-1" aria-hidden="true">
            <span class="pill-date-filter-caption">${t("date_filter_label")}</span>
            <span class="pill-date-filter-value" id="expenses-date-value">${t("date_filter_all")}</span>
          </button>
          <input type="date" class="pill-date-picker-input" id="expenses-date" aria-label="${t("date_filter_label")}" />
        </div>
        ${canRecordPayments(state.user.role) ? `<button type="button" class="map-filter-chip" id="expenses-unrecorded" aria-pressed="false">${t("rec_no")}</button>` : ""}
        <button type="button" class="chip" id="expenses-date-clear" hidden>${t("date_filter_clear")}</button>
      </div>
      <p class="form-error" id="expenses-error" hidden></p>
      <div id="expenses-list" class="card-list" style="margin-top:12px;"></div>
    </div>
  `;
  const container = root.querySelector(".detail-view");
  container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));
  wireMoneyTabs(root, navigate);

  const listEl = container.querySelector("#expenses-list");
  const errorEl = container.querySelector("#expenses-error");
  const searchInput = container.querySelector("#expenses-search");
  installInlineClearButton(searchInput);
  const dateInput = container.querySelector("#expenses-date");
  const dateValueEl = container.querySelector("#expenses-date-value");
  const dateClearBtn = container.querySelector("#expenses-date-clear");

  dateInput.addEventListener("change", () => {
    dateValueEl.textContent = dateInput.value ? formatFilterDateCaption(dateInput.value) : t("date_filter_all");
    dateClearBtn.hidden = !dateInput.value;
  });
  dateClearBtn.addEventListener("click", () => {
    dateInput.value = "";
    dateValueEl.textContent = t("date_filter_all");
    dateClearBtn.hidden = true;
    paintFiltered();
  });

  let allExpenses = [];
  let hasMore = false;
  let onlyOpen = false; // "Not recorded": asked from the server, the list is paged
  const listParams = () => (onlyOpen ? { recorded: "no" } : {});
  container.querySelector("#expenses-unrecorded")?.addEventListener("click", (e) => {
    onlyOpen = !onlyOpen;
    e.currentTarget.classList.toggle("chip-active", onlyOpen);
    e.currentTarget.setAttribute("aria-pressed", String(onlyOpen));
    load();
  });

  // Server-paginated (see cashExpenses.js's GET / -- unbounded org-wide
  // history for director/accountant/admin/ceo otherwise) -- "Load more"
  // fetches the next page and appends, same as views/orders.js. Once a
  // local search/date filter is active there's no meaningful "next page"
  // of that filtered view to fetch, only of the whole list, so the button
  // hides (same reasoning as orders.js).
  let asked = 0;
  // changed: something was saved just now -- never the copy from before it
  async function load({ changed = false } = {}) {
    const mine = ++asked;
    // the rows on screen stay, dimmed, until the new ones are here; the first time the saved copy shows at once
    if (listEl.querySelector(".expense-card")) listEl.classList.add("is-refreshing");
    else listEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    const params = listParams();
    const key = `expenses:${JSON.stringify(params)}`;
    const draw = ({ rows, has_more }) => {
      if (mine !== asked) return; // the filter was changed meanwhile: this answer is to the old question
      allExpenses = rows;
      hasMore = has_more;
      paintFiltered();
    };
    errorEl.hidden = true;
    try {
      if (changed) draw(await refreshCache(key, () => api.listCashExpenses(params), { force: true }));
      else await paintCached(key, () => api.listCashExpenses(params), draw);
    } catch (err) {
      if (mine !== asked) return;
      listEl.classList.remove("is-refreshing");
      if (!listEl.querySelector(".expense-card")) listEl.innerHTML = "";
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }

  const reload = () => load({ changed: true });

  async function loadMore() {
    const mine = asked;
    try {
      const { rows, has_more } = await api.listCashExpenses({ ...listParams(), offset: allExpenses.length });
      if (mine !== asked) return;
      allExpenses = allExpenses.concat(rows);
      hasMore = has_more;
      paintFiltered();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }

  function paintFiltered() {
    const query = searchInput.value.trim().toLowerCase();
    const date = dateInput.value;
    const filtered = allExpenses.filter((e) => {
      if (query && !textMatches(e.purpose, query)) return false;
      if (date && e.created_at.slice(0, 10) !== date) return false;
      return true;
    });
    paint(filtered, !query && !date);
  }

  searchInput.addEventListener("input", paintFiltered);
  dateInput.addEventListener("change", paintFiltered);

  const mayRecord = canRecordPayments(state.user.role);
  const mayModify = (e) => e.user_id === state.user.id || state.user.role === "admin";
  const opens = (e) => mayRecord || mayModify(e);

  function paint(expenses, canLoadMore) {
    listEl.classList.remove("is-refreshing");
    if (!expenses.length) {
      listEl.innerHTML = `<p class="empty-state">${t("no_expenses_yet")}</p>`;
      return;
    }
    const showOwner = seesFinancialExports();
    listEl.innerHTML = expenses
      .map((e) => {
        return `
      <button type="button" class="card expense-card${opens(e) ? "" : " expense-card-readonly"}" data-id="${e.id}">
        <div class="expense-card-main">
          <strong>${escapeHtml(e.purpose)}</strong>
          <span class="muted">${formatDateTime(e.created_at)}${showOwner ? ` &middot; ${escapeHtml(e.user_name)}` : ""}</span>
          ${recordBadgeHtml(e).trim()}
        </div>
        <span class="expense-card-amount">${formatAmd(Number(e.amount_amd))}</span>
      </button>`;
      })
      .join("");

    if (hasMore && canLoadMore) {
      listEl.insertAdjacentHTML("beforeend", `<button type="button" class="btn btn-block" id="expenses-load-more">${t("load_more")}</button>`);
      listEl.querySelector("#expenses-load-more").addEventListener("click", loadMore);
    }

    listEl.querySelectorAll(".expense-card").forEach((el) => {
      const expense = expenses.find((e) => e.id === Number(el.dataset.id));
      el.addEventListener("click", () => {
        if (!opens(expense)) return;
        const can = { record: mayRecord, modify: mayModify(expense) };
        // his own, not in Cashflow yet: straight to the form, as always
        if (!can.record && !expense.cash_entry_id) return openExpenseSheet(expense, reload);
        openExpense(expense, { can, onEdit: () => openExpenseSheet(expense, reload), onChange: reload });
      });
    });
  }

  container.querySelector("#add-expense-btn").addEventListener("click", () => openExpenseSheet(null, reload));

  await load();
}

function openExpenseSheet(expense, onDone) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${expense ? t("edit_expense") : t("add_expense")}</h2>
      <form id="expense-form">
        <label>${t("amount_amd")}<input name="amount_amd" type="number" min="1" step="any" inputmode="numeric" value="${expense ? Number(expense.amount_amd) : ""}" required /></label>
        <label>${t("purpose")}<input name="purpose" type="text" value="${expense ? escapeHtml(expense.purpose) : ""}" required /></label>
        <p class="form-error" id="expense-form-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="cancel-expense">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary">${t("save")}</button>
        </div>
      </form>
      ${expense ? `<button type="button" class="btn-link btn-link-danger btn-has-icon" id="delete-expense-btn" style="margin-top:14px;">${icons.trash}${t("delete_expense")}</button>` : ""}
    </div>
  `;
  document.body.appendChild(overlay);
  activateDialog(overlay);

  function close() {
    overlay.remove();
  }
  overlay.querySelector("#cancel-expense").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());

  const form = overlay.querySelector("#expense-form");
  const errorEl = overlay.querySelector("#expense-form-error");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const submitBtn = form.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = t("saving");
    // Rounded here, not just step="1" on the input -- a decimal amount
    // (unlikely but possible via paste/desktop) used to silently block the
    // browser's own native form submission with no visible error at all.
    const payload = { amount_amd: Math.round(Number(data.get("amount_amd"))), purpose: data.get("purpose") };
    try {
      if (expense) await api.updateCashExpense(expense.id, payload);
      else await api.createCashExpense(payload);
      close();
      onDone();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      submitBtn.disabled = false;
      submitBtn.textContent = t("save");
    }
  });

  overlay.querySelector("#delete-expense-btn")?.addEventListener("click", async () => {
    if (!confirm(t("confirm_delete_expense"))) return;
    try {
      await api.deleteCashExpense(expense.id);
      close();
      onDone();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });
}
