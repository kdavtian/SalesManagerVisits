// The three money pages (owner, 2026-12-28, answer 6a; docs/money-plan.md M5) and the tabs inside each one:
//   Payments    the payments | cash hand-overs | cash expenses
//   Recording   what is not in the books yet: orders | payments | expenses (accountant, CEO, admin)
//   Cashflow    the movements | bank lines to check | bank payments | cash desks (who records bank payments)
// Every tab is its own address (links, notifications and pins keep working); going between tabs is no step in the history, so Back leaves
// the page. A person who may open one tab only sees no tabs at all
// (a driver on his hand-overs: opsShell.js allows him no other money page).
import { t } from "./i18n.js";
import { state } from "./state.js";
import { canRecordBankPayments, canRecordPayments, canSeeCashflow, seesPaymentsOnMoney } from "./shared/roles.js";

const PAGES = {
  payments: [
    { key: "list", hash: "#/payments", allowed: seesPaymentsOnMoney },
    { key: "handovers", hash: "#/cash-handoffs", allowed: seesPaymentsOnMoney },
    { key: "expenses", hash: "#/expenses", allowed: () => true },
  ],
  recording: [
    { key: "orders", hash: "#/recorded", allowed: () => true },
    { key: "rec_payments", hash: "#/recorded?tab=payments", allowed: canRecordPayments },
    { key: "rec_expenses", hash: "#/recorded?tab=expenses", allowed: canRecordPayments },
  ],
  cashflow: [
    { key: "moves", hash: "#/cashflow", allowed: canSeeCashflow },
    { key: "todo", hash: "#/bank-desk", allowed: canRecordBankPayments },
    { key: "bank", hash: "#/bank-desk?tab=bank", allowed: canRecordBankPayments },
    { key: "desks", hash: "#/bank-desk?tab=desks", allowed: canRecordBankPayments },
  ],
};

export function moneyTabsHtml(page, active) {
  const tabs = PAGES[page].filter((x) => x.allowed(state.user.role));
  if (tabs.length < 2) return "";
  return `<nav class="money-tabs" aria-label="${t(`mt_page_${page}`)}">${tabs
    .map((x) => `<button type="button" class="money-tab${x.key === active ? " is-active" : ""}" data-money-tab="${x.hash}" ${x.key === active ? 'aria-current="page"' : ""}><span>${t(`mt_${x.key}`)}</span><span class="count-badge" data-money-count="${x.key}" hidden></span></button>`)
    .join("")}</nav>`;
}

/** After the screen is drawn. */
export function wireMoneyTabs(root, navigate) {
  const active = root.querySelector(".money-tab.is-active");
  const row = active?.parentElement;
  if (row && row.scrollWidth > row.clientWidth) row.scrollLeft = active.offsetLeft - 16; // the chosen tab in view on a narrow phone
  root.querySelectorAll("[data-money-tab]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!b.classList.contains("is-active")) navigate.sideways(b.dataset.moneyTab);
    })
  );
}

/** What waits behind a tab; 0 hides it. */
export function setMoneyCount(root, key, n) {
  const el = root.querySelector(`[data-money-count="${key}"]`);
  if (!el) return;
  el.textContent = n > 99 ? "99+" : String(n);
  el.hidden = !(n > 0);
}
