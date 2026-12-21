// The bottom sheet the product's Cost card opens (history, edit, "How this cost was built"): one shell, so every one of them has the same
// close X, tap-outside, Escape and focus handling (util.js activateDialog; sheetNav.js adds Back and the scroll lock to every .sheet).
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml } from "../../util.js";
import { icons } from "../../icons.js";

/** title: plain text; body: HTML. extraClass: a class for the .sheet. -> { overlay, close } */
export function sheetShell(title, body, { extraClass = "" } = {}) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet pcost-sheet${extraClass ? ` ${extraClass}` : ""}">
      <button type="button" class="icon-btn sheet-close-x" data-close aria-label="${escapeHtml(t("close"))}">${icons.close}</button>
      <h2>${escapeHtml(title)}</h2>
      ${body}
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
  return { overlay, close };
}
