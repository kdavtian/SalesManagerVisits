// The one-off review after the Excel stopped (plan step X1, owner 2026-12-24), shown as a card at the top of the Recorded screen: the app
// deliveries of the Excel's last two weeks that the Excel never matched. Once the Excel is stopped each stays subtracted from the stock and
// added to the debt for good, so a person who knows says per order "Already in Excel" (pieces back to the stock, total off the debt) or
// "Not in Excel" (kept). Accountant, CEO, admin (roles.js canRecordOrders; the server checks the same rule). Nothing to review (Excel
// live, or no such delivery): no card. Rules: server/src/orders/excelStopReview.js.
import { api } from "../api.js";
import { t } from "../i18n.js";
import { escapeHtml, formatAmd, formatDateDMY, formatDateTime } from "../util.js";
import { canRecordOrders } from "../shared/roles.js";
import { state } from "../state.js";

export async function renderExcelStopReview(slot) {
  if (!slot || !canRecordOrders(state.user?.role)) return;
  let data;
  try {
    data = await api.excelStopReview();
  } catch {
    return; // the Recorded list itself still works
  }
  data.returns = data.returns ?? [];
  if (!slot.isConnected || !data.excel_stopped || (!data.rows.length && !data.returns.length)) {
    slot.innerHTML = "";
    return;
  }
  const busy = new Set();

  // kind "order" (a delivery) or "return" (a return decided before the stop on an order the Excel held, never booked)
  function rowHtml(r, kind = "order") {
    const decided = r.decision
      ? `<span class="muted xsr-who">${escapeHtml(t("xsr_decided_by").replace("{who}", r.decided_by_name || "—").replace("{d}", formatDateTime(r.decided_at)))}</span>`
      : "";
    const btn = (decision) => {
      const on = r.decision === decision;
      return `<button type="button" class="btn xsr-btn${on ? " xsr-btn-on" : ""}" data-decide="${decision}" data-kind="${kind}" data-id="${r.id}" aria-pressed="${on}"${busy.has(`${kind}-${r.id}`) ? " disabled" : ""}>${on ? "✓ " : ""}${escapeHtml(t(decision === "in_excel" ? "xsr_in_excel" : "xsr_not_in_excel"))}</button>`;
    };
    return `<li class="xsr-row" data-row="${r.id}">
        <div class="xsr-main">
          <strong class="xsr-name">${escapeHtml(r.customer_name ?? "—")}</strong>
          <span class="muted xsr-facts">${
            kind === "return"
              ? `${escapeHtml(t("xsr_return_of").replace("{code}", r.order_code ?? `#${r.order_id}`))} · ${escapeHtml(formatDateDMY(r.decided_day))} · ${escapeHtml(t("xsr_credit").replace("{amd}", formatAmd(r.credit_amd)))}`
              : `${escapeHtml(r.order_code ?? `#${r.id}`)} · ${escapeHtml(formatDateDMY(r.delivered_day))} · ${escapeHtml(t("xsr_pieces").replace("{n}", r.pieces))} · ${escapeHtml(formatAmd(r.total_amd))}`
          }</span>
          ${decided}
        </div>
        <div class="xsr-actions">${btn("in_excel")}${btn("not_in_excel")}</div>
      </li>`;
  }

  function paint() {
    const open = data.rows.filter((r) => !r.decision).length + data.returns.filter((r) => !r.decision).length;
    slot.innerHTML = `<section class="card xsr-card" aria-labelledby="xsr-title">
        <div class="xsr-head"><h2 id="xsr-title">${escapeHtml(t("xsr_title"))}</h2>
          <span class="badge ${open ? "badge-warning" : "badge-success"}">${escapeHtml(open ? t("xsr_open").replace("{n}", open) : t("xsr_done"))}</span></div>
        <p class="muted xsr-intro">${escapeHtml(t("xsr_intro").replace("{from}", formatDateDMY(data.from)).replace("{to}", formatDateDMY(data.to)))}</p>
        <ul class="xsr-help"><li>${escapeHtml(t("xsr_in_excel_help"))}</li><li>${escapeHtml(t("xsr_not_in_excel_help"))}</li></ul>
        <p class="form-error" id="xsr-error" role="alert" hidden></p>
        ${data.rows.length ? `<ul class="xsr-list">${data.rows.map((r) => rowHtml(r, "order")).join("")}</ul>` : ""}
        ${
          data.returns.length
            ? `<h3 class="xsr-sub">${escapeHtml(t("xsr_returns_title"))}</h3>
               <ul class="xsr-help"><li>${escapeHtml(t("xsr_ret_in_excel_help"))}</li><li>${escapeHtml(t("xsr_ret_not_in_excel_help"))}</li></ul>
               <ul class="xsr-list">${data.returns.map((r) => rowHtml(r, "return")).join("")}</ul>`
            : ""
        }
      </section>`;
    slot.querySelectorAll("[data-decide]").forEach((b) =>
      b.addEventListener("click", async () => {
        const id = Number(b.dataset.id);
        const kind = b.dataset.kind;
        const key = `${kind}-${id}`;
        if (busy.has(key)) return;
        busy.add(key);
        paint();
        // after every answer the lists are read again (third review L3): a return whose order just left the live list appears, one that is
        // no longer on the list goes; a row someone else changed meanwhile (404) is said in plain words, not as an error
        let note = "";
        let stale = false;
        try {
          if (kind === "return") await api.decideExcelStopReturn(id, b.dataset.decide);
          else await api.decideExcelStopReview(id, b.dataset.decide);
        } catch (err) {
          stale = err.status === 404;
          note = stale ? t("xsr_stale") : err.message;
        }
        busy.delete(key);
        try {
          const fresh = await api.excelStopReview();
          data = { ...fresh, returns: fresh.returns ?? [] };
        } catch (err) {
          note = note || err.message;
        }
        if (!data.excel_stopped || (!data.rows.length && !data.returns.length)) {
          slot.innerHTML = "";
          return;
        }
        paint();
        if (note) {
          const el = slot.querySelector("#xsr-error");
          el.textContent = note;
          // a row someone else already changed is information, not a failure: plain muted text (a real error stays red)
          el.className = stale ? "muted" : "form-error";
          el.setAttribute("role", stale ? "status" : "alert");
          el.hidden = false;
        }
      })
    );
  }
  paint();
}
