// A page made of several answers appears ONCE, whole (owner, 2026-12-30: Payments "opens awfully, as if it keeps getting data and fills it
// step by step"): until every part has its first answer (the saved copy counts) the parts stay out of sight and one quiet placeholder
// stands under the header and the tabs; then everything shows together. A part that never answers holds the page back for MAX_MS at most.
import { loadWithCache } from "./listCache.js";
import { t } from "./i18n.js";

const MAX_MS = 6000;

/** view: the screen's element; parts: promises, one per part (a failed one counts as answered). -> resolves when the page is shown. */
export async function showWhenReady(view, parts) {
  view.classList.add("first-paint-hold");
  view.setAttribute("aria-busy", "true");
  const wait = document.createElement("p");
  wait.className = "loading-state first-paint-wait";
  wait.setAttribute("role", "status");
  wait.textContent = t("loading");
  view.appendChild(wait);
  let timer;
  await Promise.race([Promise.allSettled(parts), new Promise((resolve) => (timer = setTimeout(resolve, MAX_MS)))]);
  clearTimeout(timer);
  wait.remove();
  view.classList.remove("first-paint-hold");
  view.removeAttribute("aria-busy");
}

/** The saved copy at once, then the live answer; the same answer twice draws nothing. -> resolves at the first paint, rejects if none came. */
export function paintCached(key, fetcher, paint) {
  let drawn;
  return new Promise((resolve, reject) => {
    loadWithCache(key, fetcher, (data) => {
      const sig = JSON.stringify(data);
      if (sig === drawn) return;
      drawn = sig;
      paint(data);
      resolve();
    }).then(resolve, reject);
  });
}
