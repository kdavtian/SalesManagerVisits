import { getLang } from "./i18n.js";
import { openOnComputer } from "./nativeDate.js";

const CALENDAR_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M7.5 3v4M16.5 3v4M3.5 9h17"/></svg>`;

function isArmenian() {
  return getLang() === "hy";
}

function text() {
  return isArmenian()
    ? { start: "Սկիզբ", end: "Ավարտ", select: "Ընտրել" }
    : { start: "Start date", end: "End date", select: "Select" };
}

function localDateFromIso(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Structural "from"/"to" check (DOM order within the shared range
// container) instead of hardcoded ids -- this module enhances any
// .activity-custom-range date pair, not just Activity's own "custom-from"/
// "custom-to" (e.g. Sales' from/to reuses it too), and a fixed id pair
// would only ever match one of them.
function isFromInput(input) {
  const counterpart = [...(input.closest(".activity-custom-range")?.querySelectorAll('input[type="date"]') ?? [])].find(
    (el) => el !== input
  );
  return Boolean(counterpart && input.compareDocumentPosition(counterpart) & Node.DOCUMENT_POSITION_FOLLOWING);
}

function formatFieldDate(value) {
  const date = localDateFromIso(value);
  if (!date) return "";
  return new Intl.DateTimeFormat(isArmenian() ? "hy-AM" : "en-US", { day: "numeric", month: "short", year: "numeric" }).format(date);
}

function updateFieldButton(input) {
  const button = input.parentElement?.querySelector(`.activity-date-field[data-for="${input.id}"]`);
  if (!button) return;
  const label = button.querySelector(".activity-date-field-label");
  const value = button.querySelector(".activity-date-field-value");
  if (value) {
    value.textContent = formatFieldDate(input.value) || text().select;
    value.classList.toggle("activity-date-field-placeholder", !input.value);
  }
  if (label) label.textContent = isFromInput(input) ? text().start : text().end;
  button.classList.toggle("activity-date-field-filled", Boolean(input.value));
}

// The "From"/"To" caption now lives INSIDE the button itself (stacked above
// the date value), not as separate label text floating above/outside it --
// the <label> wrapper stays only for click-target/accessibility association.
function enhanceInput(input) {
  if (!(input instanceof HTMLInputElement) || input.dataset.customDateEnhanced === "1") return;
  if (!input.closest(".activity-custom-range")) return;

  input.dataset.customDateEnhanced = "1";
  input.classList.add("activity-native-date-input");
  const label = input.closest("label");
  if (!label) return;
  label.classList.add("activity-date-label");
  // The label's own text node ("From"/"To" from the view's markup) is
  // redundant now that the button shows its own caption -- clear it rather
  // than leaving it to show twice.
  for (const node of [...label.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) node.remove();
  }

  const button = document.createElement("button");
  button.type = "button";
  button.className = "activity-date-field";
  button.dataset.for = input.id;
  button.tabIndex = -1; // the real date field lies over it and takes the tap (the device's own selector) and the focus
  button.setAttribute("aria-hidden", "true");
  button.innerHTML = `
    <span class="activity-date-field-text">
      <span class="activity-date-field-label">${isFromInput(input) ? text().start : text().end}</span>
      <span class="activity-date-field-value ${input.value ? "" : "activity-date-field-placeholder"}">${formatFieldDate(input.value) || text().select}</span>
    </span>
    <span class="activity-date-field-icon">${CALENDAR_ICON}</span>
  `;
  label.insertBefore(button, input);
  button.classList.toggle("activity-date-field-filled", Boolean(input.value));
  input.setAttribute("aria-label", isFromInput(input) ? text().start : text().end);
  // before the screen reads the two dates: one moved past the other takes it along, never a range that holds nothing
  input.addEventListener(
    "change",
    () => {
      const other = [...input.closest(".activity-custom-range").querySelectorAll('input[type="date"]')].find((el) => el !== input);
      if (input.value && other?.value && (isFromInput(input) ? input.value > other.value : input.value < other.value)) {
        other.value = input.value;
        updateFieldButton(other);
      }
      updateFieldButton(input);
    },
    true
  );
  input.addEventListener("click", () => openOnComputer(input));
}

// Activity's custom date range: each date box becomes a field that opens the device's own date selector. views/activity.js calls this right after
// it renders the range (docs/architecture-roadmap.md step 7b; a page-wide observer used to look for it).
export function enhanceDateRange(root) {
  root.querySelectorAll('.activity-custom-range input[type="date"]').forEach(enhanceInput);
}
