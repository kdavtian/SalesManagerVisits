// What the Staff screens share (moved out of staff.js with the refactor tool when the team grid came, owner 2026-12-02): number and month
// formats, the sheet, the day states and their colours / signs, and the day sheet a person's calendar and the team grid both open.
import { api } from "../api.js";
import { getLang, t } from "../i18n.js";
import { activateDialog, escapeHtml, formatDayMonth, formatDateTime } from "../util.js";
import { MARKS_ON_NON_WORKING_DAYS, MARKS_ON_WORKING_DAYS } from "../shared/staffDays.js";

export const nf = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");

// every {name} of the text replaced in one pass, so a value that itself holds "{x}" (a person's name) is never replaced again
export const fill = (key, vars) => t(key).replace(/\{(\w+)\}/g, (all, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : all));

// Armenian names written out: many phones (and headless Chrome) have no hy-AM in Intl and showed "October 2026" on the Armenian screen
export const HY_MONTHS = ["Հունվար", "Փետրվար", "Մարտ", "Ապրիլ", "Մայիս", "Հունիս", "Հուլիս", "Օգոստոս", "Սեպտեմբեր", "Հոկտեմբեր", "Նոյեմբեր", "Դեկտեմբեր"];

export const HY_WEEKDAYS_NARROW = ["Եր", "Եք", "Չո", "Հի", "Ու", "Շա", "Կի"]; // Monday first

export const monthTitle = (m) => {
  const [y, mo] = m.split("-").map(Number);
  if (getLang() === "hy") return `${HY_MONTHS[mo - 1]} ${y}`;
  return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, mo - 1, 1)));
};

export const signed = (n) => `${n < 0 ? "−" : ""}${nf(Math.abs(n))}`;

export const ymdDate = (ymd) => new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));

export function openSheet(html) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet">${html}</div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  return overlay;
}

// ---- the days: states, colours, signs ------------------------------------------------------------------------------------------------
export const STATE_CLASS = {
  paid: "ok", unpaid: "bad", dayoff_paid: "off-paid", dayoff_unpaid: "off-unpaid", sick: "sick", vacation: "vacation", half: "half", extra: "extra",
  future: "future", off: "none", outside: "none",
};

// The legend: every kind the calendar can show, then "not checked" (a past working day nobody marked: paid by the automatic rule).
export const LEGEND = ["paid", "half", "vacation", "dayoff_paid", "dayoff_unpaid", "sick", "unpaid", "extra", "unchecked"];

// The short sign inside a marked day (owner, 2026-12-02: a ✓ on an unpaid day read as "paid").
export const MARK_SIGN = { completed: "✓", extra: "+1", half_day: "½", vacation: "V", dayoff: "Off", birthday_off: "B", sick: "✚", unpaid: "✕" };

export const MARK_SIGN_HY = { vacation: "Ար", dayoff: "Հն", birthday_off: "Ծն" };

export const markSign = (mark) => (getLang() === "hy" && MARK_SIGN_HY[mark]) || MARK_SIGN[mark] || "";

// The colour class of a day: an unmarked day the automatic rule paid is "not checked" (grey, dashed); one it did not pay stays red, dashed.
export const dayClass = (day) => (day.checked === false ? (day.state === "paid" ? "unchecked" : `${STATE_CLASS[day.state]} st-day-auto`) : STATE_CLASS[day.state]);

export const stateLabel = (s) => t(`st_state_${s}`);

// The day sheet's buttons: kind -> [label, what it does to pay, the colour it gets]
export const DAY_KIND_TEXT = {
  completed: ["st_day_completed", "st_state_paid", "paid"],
  extra: ["st_day_worked_off", "st_pay_extra", "extra"], // worked on a Sunday / holiday
  half_day: ["st_day_half", "st_pay_half", "half"],
  vacation: ["st_day_vacation", "st_state_paid", "vacation"],
  dayoff: ["st_day_dayoff", "st_pay_allowance", "dayoff_paid"],
  birthday_off: ["st_day_birthday", "st_state_paid", "dayoff_paid"],
  sick: ["st_day_sick", "st_state_unpaid", "sick"],
  unpaid: ["st_day_unpaid", "st_state_unpaid", "unpaid"],
};

// The day sheet: the kinds allowed that day, each with what it does to pay (so the accountant does not have to remember it), the note and
// who marked. `day` is a day of the pay (date, state, mark, checked, planned, done, pct, note, marked_by_name, marked_at). A Sunday / holiday
// offers only "worked on a day off". Who may not mark gets one line saying who does (markBlock "own" | "not_boss").
export function openDaySheet({ personId, day, canMark, markBlock, title = "", onSaved }) {
  const nonWorking = day.state === "off" || day.state === "extra";
  const info = nonWorking ? "" : day.planned ? fill("st_day_visits", { d: day.done, p: day.planned, pct: day.pct }) : t("st_day_noplan");
  const shown = day.checked === false && day.state === "paid" ? "unchecked" : day.state;
  const kinds = nonWorking ? MARKS_ON_NON_WORKING_DAYS : MARKS_ON_WORKING_DAYS;
  const btn = (status) => {
    const [label, effect, look] = DAY_KIND_TEXT[status];
    return `<button type="button" class="btn btn-block st-kind st-kind-${status}${day.mark === status ? " st-kind-on" : ""}" data-status="${status}" aria-pressed="${day.mark === status}">
      <i class="st-dot st-dot-${STATE_CLASS[look]}"></i><span>${escapeHtml(t(label))}</span><small class="muted">${escapeHtml(t(effect))}</small></button>`;
  };
  const who = day.mark && day.marked_by_name ? fill("st_day_marked_by", { name: day.marked_by_name, when: day.marked_at ? formatDateTime(day.marked_at) : "" }) : "";
  const overlay = openSheet(`
    <h2>${escapeHtml(formatDayMonth(ymdDate(day.date), { weekday: true, year: true }))}</h2>
    ${title ? `<p class="st-small st-day-person"><strong>${escapeHtml(title)}</strong></p>` : ""}
    <p class="muted st-small"><i class="st-dot st-dot-${shown === "unchecked" ? "unchecked" : STATE_CLASS[shown]}"></i>${escapeHtml(stateLabel(shown))}${info ? ` · ${escapeHtml(info)}` : ""}</p>
    ${who ? `<p class="muted st-small st-day-who">${escapeHtml(who)}</p>` : ""}
    ${canMark
      ? `<div class="st-day-actions">
          ${kinds.map(btn).join("")}
          ${day.mark ? `<button type="button" class="btn btn-block" data-status="clear">${t("st_day_clear")}</button>` : ""}
        </div>
        <label class="st-field">${t("st_note")}<input id="st-day-note" maxlength="300" value="${escapeHtml(day.note ?? "")}" /></label>`
      : `<p class="st-small st-mark-block">${escapeHtml(t(`st_mark_block_${markBlock || "not_boss"}`))}</p>`}
    <p class="form-error" id="st-day-error" hidden></p>
    <div class="sheet-actions"><button type="button" class="btn" id="st-day-close">${t("cancel")}</button></div>`);
  overlay.querySelector("#st-day-close").addEventListener("click", () => overlay.remove());
  overlay.querySelectorAll("[data-status]").forEach((b) =>
    b.addEventListener("click", async () => {
      const status = b.dataset.status === "clear" ? null : b.dataset.status;
      overlay.querySelectorAll("[data-status]").forEach((x) => (x.disabled = true));
      try {
        // a typed note sets it; an emptied field clears it explicitly (a missing or empty note keeps the one there: older phones send "")
        const typed = (overlay.querySelector("#st-day-note")?.value ?? "").trim();
        await api.markStaffDay(personId, day.date, typed ? { status, note: typed } : day.note ? { status, clear_note: true } : { status });
        overlay.remove();
        onSaved?.();
      } catch (err) {
        overlay.querySelectorAll("[data-status]").forEach((x) => (x.disabled = false));
        const e = overlay.querySelector("#st-day-error");
        e.textContent = err.message;
        e.hidden = false;
      }
    })
  );
  return overlay;
}
