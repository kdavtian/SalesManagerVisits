// The "from Excel" lock on edit forms (owner, 2026-12-17; docs/data-simplification-plan.md step A2). While an Excel sync switch is on
// (Settings > Excel sync), the fields the next sync would overwrite cannot be edited in the app. The SERVER decides which
// (server/src/erp/excelSwitches.js excelLockedFields) and sends the list with the record a form loads: `excel_locked: ["family", ...]`
// on a product (GET /products/:id, /products/all) and on a customer (GET /customers/:id). A form only shows it: the field is disabled,
// with a small lock and "from Excel" beside its label, and is left out of what the form saves. The server refuses a change of a locked
// field anyway (409, code excel_locked; said in the person's language by api/core.js).
import { t } from "./i18n.js";
import { icons } from "./icons.js";
import { state } from "./state.js";
import { canPauseErpSync } from "./shared/roles.js";
import { escapeHtml } from "./util.js";

/** Is this field of the record (a product or a customer as the server sent it) in the Excel sync's charge? */
export const isExcelLocked = (record, field) => Array.isArray(record?.excel_locked) && record.excel_locked.includes(field);

/** The small "from Excel" mark put beside a locked field's label. */
export const excelLockTagHtml = () => `<span class="excel-lock-tag">${icons.lock}<span>${escapeHtml(t("exl_from_excel"))}</span></span>`;

/** `changes` without the fields the Excel sync is in charge of (what a form sends: a locked field is never part of a save). */
export function withoutExcelLocked(record, changes) {
  return Object.fromEntries(Object.entries(changes).filter(([field]) => !isExcelLocked(record, field)));
}

/** What an approver reads when a request was applied without its locked fields (server: `excel_left_out` of the approve answer). */
export const excelLeftOutText = (fields) => t("exl_left_out").replace("{fields}", fields.map((f) => t(`exl_f_${f}`)).join(", "));

/**
 * Locks the controls of `root` whose field is in the record's `excel_locked`. `controls` = { "<css selector>": "field" | ["field", ...] }
 * (a control that edits several fields is locked when any of them is). The control (input, select, switch button, or a group of
 * buttons) is disabled and its label gets the mark. Returns the number of controls locked.
 */
export function applyExcelLock(root, record, controls) {
  let locked = 0;
  for (const [selector, fields] of Object.entries(controls)) {
    if (![].concat(fields).some((f) => isExcelLocked(record, f))) continue;
    for (const el of root.querySelectorAll(selector)) {
      if (el.dataset.excelLocked) continue;
      el.dataset.excelLocked = "1";
      const inputs = el.matches("input, select, textarea, button") ? [el] : [...el.querySelectorAll("input:not([type=hidden]), select, textarea, button")];
      for (const input of inputs) {
        input.disabled = true;
        input.setAttribute("aria-description", t("exl_from_excel"));
      }
      // beside the label's own text: right before the control inside its <label>, or before a group that has no label
      const label = el.closest("label");
      const anchor = label ? (label.contains(el) && el.parentElement === label ? el : label.querySelector("input, select, textarea, button")) : el;
      (label ?? el).classList.add("excel-locked");
      anchor.insertAdjacentHTML("beforebegin", excelLockTagHtml());
      locked += 1;
    }
  }
  return locked;
}

/**
 * The one line under a form that has locked fields: what the lock means, and for the people who may open Settings > Excel sync (admin,
 * CEO) the way there (wireExcelLockHint makes the link close the sheet). Returns "" when nothing is locked.
 */
export function excelLockHintHtml(record) {
  if (!record?.excel_locked?.length) return "";
  const link = canPauseErpSync(state.user?.role) ? ` <a href="#/settings?section=a-integrations" class="excel-lock-link">${escapeHtml(t("exl_settings_link"))}</a>` : "";
  return `<p class="muted excel-lock-hint">${icons.lock}<span>${escapeHtml(t(link ? "exl_hint_admin" : "exl_hint"))}${link}</span></p>`;
}

/** The hint's link leaves the form: Settings opens, then every open sheet is closed so the page is not hidden under one. The address
 * changes FIRST: a sheet closed while its own history step is on top takes that step back (kit/sheetBack.js), which would undo the link. */
export function wireExcelLockHint(root) {
  root.querySelector(".excel-lock-link")?.addEventListener("click", (e) => {
    e.preventDefault();
    location.hash = e.currentTarget.getAttribute("href");
    document.querySelectorAll(".sheet-overlay").forEach((o) => o.remove());
  });
}
