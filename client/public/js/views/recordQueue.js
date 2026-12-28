// Recording > Payments and > Expenses (docs/money-plan.md M5): what is not in Cashflow yet, one tap each (accountant, CEO, admin). The orders tab
// is views/recorded.js. A recorded line leaves the list at once; taking something out again is on its own card, in Payments.
import { api } from "../api.js";
import { t } from "../i18n.js";
import { escapeHtml, formatAmd, showToast } from "../util.js";
import { groupByDay, sumAmd } from "../handoverSheet.js";
import { refreshOnPull } from "../pullRefresh.js";
import { cashPlaceChipHtml } from "../cashPlaceChip.js";
import { RECORD_MAX, openRecordMany, recordErrorText, recordOne } from "../paymentRecordSheet.js";
import { openExpense } from "../expenseRecordSheet.js";
import { moneyTabsHtml, setMoneyCount, wireMoneyTabs } from "../moneyPages.js";

export async function paintRecordCounts(root) {
  try {
    const c = await api.getUnrecordedCounts();
    for (const [key, n] of [["orders", c.orders], ["rec_payments", c.payments], ["rec_expenses", c.expenses]]) setMoneyCount(root, key, n);
    return c;
  } catch {
    return null; // the lists work without the numbers
  }
}

export function renderRecordQueue(root, navigate, tab) {
  const expenses = tab === "expenses";
  let rows = [];
  let more = false;
  let asked = 0;
  let recording = 0; // payments being recorded now
  let recorded = 0; // recorded since the screen opened
  let waiting = null; // the numbers of the tabs
  root.innerHTML = `
    <div class="detail-view rq-view">
      <div class="detail-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg></button>
        <div class="detail-header-title"><h1>${t("qa_recorded")}</h1></div>
      </div>
      ${moneyTabsHtml("recording", expenses ? "rec_expenses" : "rec_payments")}
      <p class="form-error" id="rq-error" hidden></p>
      <div id="rq-list"><p class="loading-state" role="status">${t("loading")}</p></div>
    </div>`;
  root.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));
  wireMoneyTabs(root, navigate);
  const view = root.firstElementChild;
  const list = root.querySelector("#rq-list");
  const errorEl = root.querySelector("#rq-error");
  const amountOf = (r) => Number(r.amount_amd);

  function rowHtml(r) {
    const main = expenses ? r.purpose : r.customer_name_snapshot;
    const sub = expenses ? r.user_name : [r.erp_customer_id_snapshot, r.sales_manager_name_snapshot].filter(Boolean).join(" · ");
    return `<div class="rq-row">
        <button type="button" class="rq-main" data-open="${r.id}"><strong>${escapeHtml(main)}</strong><span class="muted">${escapeHtml(sub ?? "")}</span>${!expenses && r.cash_place ? cashPlaceChipHtml(r.cash_place) : ""}</button>
        <span class="rq-side"><strong class="text-amount">${formatAmd(amountOf(r))}</strong><button type="button" class="btn btn-primary btn-sm" data-record="${r.id}">${t("rec_do")}</button></span>
      </div>`;
  }
  function paint() {
    if (!rows.length) {
      list.innerHTML = `<p class="empty-state">✓ ${t("rq_empty")}</p>`;
      return;
    }
    const batch = rows.slice(0, RECORD_MAX);
    const allText = t(more || rows.length > batch.length ? "rq_these" : "rq_all"); // "all" only when these are all
    const days = groupByDay(rows, (r) => (expenses ? r.created_at : r.payment_date));
    list.innerHTML = `${!expenses && rows.length > 1 ? `<button type="button" class="btn btn-block desk-inline" id="rq-all">${allText.replace("{n}", batch.length).replace("{amount}", () => formatAmd(sumAmd(batch)))}</button>` : ""}${days
      .map((d) => `<h2 class="rq-day"><span>${escapeHtml(d.label)}</span><span class="muted">${formatAmd(d.rows.reduce((s, r) => s + amountOf(r), 0))}</span></h2><div class="card rq-card">${d.rows.map(rowHtml).join("")}</div>`)
      .join("")}${more ? `<button type="button" class="btn btn-block" id="rq-more">${t("load_more")}</button>` : ""}`;
  }
  const fetchPage = (offset) => (expenses ? api.listCashExpenses({ recorded: "no", offset }) : api.listPayments({ recorded: "no", sort: "date", order: "desc", offset }));
  async function load({ append = false } = {}) {
    const mine = ++asked;
    const before = recorded;
    try {
      const page = await fetchPage(append ? rows.length : 0);
      if (mine !== asked || !list.isConnected) return;
      // a payment recorded meanwhile moved the pages by one: from the start again, nothing is skipped
      if (append && (recording || recorded !== before)) return load();
      errorEl.hidden = true;
      rows = append ? [...rows, ...page.rows] : page.rows;
      more = page.has_more;
      paint();
    } catch (err) {
      if (mine !== asked) return;
      if (rows.length) {
        paint(); // the button of the next page works again
        return showToast(err.message, { ms: 6000 });
      }
      list.innerHTML = `<button type="button" class="btn btn-block" id="rq-retry">${t("retry")}</button>`;
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }
  // recorded: the line goes, the rest stays where it is
  const gone = async (id) => {
    rows = rows.filter((r) => r.id !== id);
    paint();
    if (waiting) setMoneyCount(root, "rec_payments", (waiting.payments = Math.max(0, waiting.payments - 1))); // counted again only when the list is
    window.dispatchEvent(new Event("payments-changed"));
    if (!rows.length && more) await load();
  };
  const refresh = () => {
    load();
    paintRecordCounts(root).then((c) => (waiting = c));
  };
  list.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.id === "rq-more") {
      b.disabled = true;
      return load({ append: true });
    }
    if (b.id === "rq-retry") {
      list.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
      return refresh();
    }
    if (b.id === "rq-all") return openRecordMany(rows, refresh);
    const r = rows.find((x) => x.id === Number(b.dataset.record ?? b.dataset.open));
    if (!r) return;
    if (expenses) return openExpense(r, { can: { record: true, modify: false }, onEdit: () => {}, onChange: refresh });
    if (b.dataset.open) return navigate(`#/payments/${r.id}`);
    b.disabled = true;
    recording++;
    try {
      await recordOne(r, () => {
        recorded++;
        return gone(r.id);
      });
    } catch (err) {
      showToast(recordErrorText(err), { ms: 6000 });
    }
    recording--;
    b.disabled = false;
  });
  refreshOnPull(view, refresh);
  refresh();
  const cleanup = () => {};
  cleanup.onRestore = refresh;
  return cleanup;
}
