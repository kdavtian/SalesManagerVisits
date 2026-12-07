// Customer card > the "Today" line under the heading (owner, 2026-12-07, plan G): the action from customerToday.js, its key facts as short
// bullets after it (they wrap as bullets on a narrow phone). A tap starts the action: the check-in (collect, visit), the phone call (a
// "call" direction's debt) or a new order.
import { escapeHtml, formatAmd } from "../../util.js";
import { t } from "../../i18n.js";
import { todayAction } from "../../customerToday.js";

const fill = (key, values) => Object.entries(values).reduce((text, [k, v]) => text.replace(`{${k}}`, v), t(key));

export function todayLineHtml(customer, visitSchedule) {
  const action = todayAction(customer, visitSchedule);
  if (!action) return "";
  let text = "";
  const facts = [];
  if (action.kind === "collect") {
    text = t(action.byCall ? "cd_today_collect_call" : "cd_today_collect");
  } else if (action.kind === "order") {
    text = t(action.late ? "cd_today_order_late" : "cd_today_order");
    if (action.daysSince > 0) facts.push(fill("cd_today_last_order", { n: action.daysSince }));
    if (action.gapDays > 0) facts.push(fill("cd_today_order_every", { n: action.gapDays }));
  } else {
    // how late the visit is: the status line, the chip and the Next visit card already say it
    text = t(action.planned ? "cd_today_visit_planned" : "cd_today_visit");
  }
  // the usual size of an order: the one fact the card says nowhere else
  if (action.usualAmd) facts.push(fill("cd_today_usual", { amount: formatAmd(action.usualAmd >= 10000 ? Math.round(action.usualAmd / 1000) * 1000 : action.usualAmd) }));
  const kind = action.kind === "collect" && action.byCall ? "call" : action.kind;
  return `<button type="button" class="cd-today cd-today-${action.kind}" data-today="${kind}">
      <span class="cd-today-label">${escapeHtml(t("cd_today"))}</span>
      <span class="cd-today-body"><strong class="cd-today-action">${escapeHtml(text)}</strong>${facts.map((f) => `<span class="cd-today-fact">${escapeHtml(f)}</span>`).join("")}</span>
    </button>`;
}

// handlers: { collect(), call(), order(), visit() }
export function bindTodayLine(container, handlers) {
  const btn = container.querySelector("[data-today]");
  btn?.addEventListener("click", () => handlers[btn.dataset.today]?.());
}
