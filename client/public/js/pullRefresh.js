// Pull down at the top of a page to refresh it, like a native iPhone screen (owner, 2026-12-27: "Swipe down on pages, update page and values.
// Exact same feature as on ios native one"). The page follows the finger with the same resistance, the grey spokes fill in as it goes, past the
// limit they spin until the new values are here, then the page slides back.
//
// What a refresh does, first that applies: the screen's own refreshOnPull(view, fn); its onRestore (the silent refresh Back uses); otherwise the
// screen is drawn again at the same address. A screen in the middle of something is left alone: the ones in NOT_PULLED, and any screen where the
// person has typed or ticked something that is not a search.
import { getCache, inflightGets } from "./api/core.js";
import { refreshAllBadgesFromServer } from "./badges.js";

const LIMIT = 64; // px the page must move down before it refreshes when let go
const HOLD = 52; // px it stays down while refreshing
const MIN_MS = 600; // the spinner is seen even when the answer is instant
const MAX_MS = 10000;
const NOT_PULLED = /^#\/(?:map|login|settings|pricelist|ask-kad|stock-count|sign-documents|route-|purchases\/suggestions|cash-handoffs|customers\/\d+\/special-prices|checkin\/|orders\/new\/|payments\/new)/;

const own = new WeakMap(); // the screen's top element -> its refresh
const touched = new WeakSet(); // screens with something typed or ticked

/** A screen with tabs or filters says how it refreshes in place, so they stay as they are. */
export const refreshOnPull = (view, fn) => void (view && own.set(view, fn));

const spinnerHtml = `<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">${Array.from({ length: 8 }, (_, i) => `<line x1="12" y1="2.6" x2="12" y2="7.4" transform="rotate(${i * 45} 12 12)"/>`).join("")}</svg>`;
// the finger's way -> the page's way: slower the further it goes (the iPhone's own rubber band)
const rubber = (d, h) => (1 - 1 / ((d * 0.55) / h + 1)) * h;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function scrolledInside(target, app) {
  for (let n = target; n && n !== app; n = n.parentElement) {
    if (n.scrollTop > 0) return true;
    if (n.matches(".leaflet-container, canvas, input[type=range], .no-pull")) return true;
  }
  return false;
}

// Every GET the refresh started has answered (a screen loads its parts one after another, so quiet for a moment = done), or the person left.
async function settled(left) {
  const from = Date.now();
  let quiet = 0;
  while (Date.now() - from < MAX_MS && quiet < 3 && !left()) {
    await wait(70);
    quiet = inflightGets.size ? 0 : quiet + 1;
  }
}

const untilLeft = async (left) => {
  for (const from = Date.now(); Date.now() - from < MAX_MS && !left(); ) await wait(100);
};

export function installPullRefresh({ app, getHash, getCleanup, render }) {
  let y0 = 0;
  let x0 = 0;
  let pulled = 0;
  let state = "idle"; // idle | maybe | pull | busy
  let ready = false;
  const spinner = document.createElement("div");
  spinner.className = "pull-spinner";
  spinner.setAttribute("role", "status");
  spinner.hidden = true;
  spinner.innerHTML = spinnerHtml;
  app.before(spinner);

  app.addEventListener("input", (e) => {
    if (!e.target.matches("[type=search], [class*=search] input, [inputmode=search]")) touched.add(app.firstElementChild);
  });

  // `top`, not a transform: a transform would carry the page's fixed buttons along
  const move = (px, animate = false) => {
    app.style.transition = animate ? "top 0.28s cubic-bezier(0.2, 0.8, 0.2, 1)" : "";
    app.style.top = px ? `${px}px` : "";
    app.style.boxShadow = px ? "none" : ""; // the focused page's edge is under the top bar until it is pulled away
    spinner.style.opacity = String(Math.min(1, px / 24));
    if (!px && animate) setTimeout(() => state === "idle" && (spinner.hidden = true), 280);
  };
  const lines = [...spinner.querySelectorAll("line")];
  const fill = (part) => lines.forEach((l, i) => (l.style.opacity = i < Math.round(part * 8) ? "1" : "0"));

  async function refresh() {
    state = "busy";
    lines.forEach((l) => (l.style.opacity = ""));
    spinner.classList.add("is-spinning");
    move(HOLD, true);
    const from = Date.now();
    const view = app.firstElementChild;
    const hash = getHash();
    const left = () => getHash() !== hash;
    try {
      getCache.clear();
      window.dispatchEvent(new Event("fv:data-changed")); // screens drop answers asked for before the pull
      refreshAllBadgesFromServer({ force: true });
      const run = own.get(view) ?? getCleanup()?.onRestore ?? render;
      await Promise.race([Promise.resolve(run()).catch(() => {}), untilLeft(left)]);
      await settled(left);
    } finally {
      await wait(Math.max(0, MIN_MS - (Date.now() - from)));
      state = "idle";
      spinner.classList.remove("is-spinning");
      move(0, true);
    }
  }

  app.addEventListener(
    "touchstart",
    (e) => {
      if (state === "busy") return;
      if (state === "pull") {
        if (e.touches.length > 1) return; // a second finger joins the pull
        move(0); // a pull whose end never came
      }
      const view = app.firstElementChild;
      const can = e.touches.length === 1 && app.scrollTop <= 0 && view && !touched.has(view) && !NOT_PULLED.test(getHash()) && !scrolledInside(e.target, app);
      state = can ? "maybe" : "idle";
      y0 = e.touches[0].clientY;
      x0 = e.touches[0].clientX;
      // the finger's events go on to the element it first touched, also after a repaint took it off the page: heard there too
      if (can) follow(e.target);
    },
    { passive: true }
  );
  const onMove = (e) => {
    if (e === seen) return;
    seen = e;
    if (state !== "maybe" && state !== "pull") return;
    const dy = e.touches[0].clientY - y0;
    const dx = Math.abs(e.touches[0].clientX - x0);
    if (state === "maybe") {
      if (dy < 0 || dx * 1.5 > Math.abs(dy)) return void (state = "idle"); // up or sideways: the page's own gesture
      if (!dy) return;
      if (e.cancelable) e.preventDefault(); // from the first move, or Safari starts its own bounce
      if (dy < 6) return;
      state = "pull";
      ready = false;
      spinner.style.top = `${app.getBoundingClientRect().top + 14}px`;
      spinner.hidden = false;
    }
    if (e.cancelable) e.preventDefault();
    pulled = rubber(Math.max(0, dy), app.clientHeight || 700);
    move(pulled);
    fill(Math.min(1, pulled / LIMIT));
    if (pulled >= LIMIT && !ready) {
      ready = true;
      navigator.vibrate?.(10);
    } else if (pulled < LIMIT) ready = false;
  };
  const end = (e) => {
    if (e === seen) return;
    seen = e;
    unfollow();
    if (state !== "pull") return void (state === "maybe" && (state = "idle"));
    if (e.type === "touchend" && ready) return void (navigator.onLine === false ? letGo() : refresh()); // no internet: the page keeps what it shows
    letGo();
  };
  function letGo() {
    state = "idle";
    move(0, true);
  }
  let seen = null; // an event heard on the element and again on the page counts once
  let followed = null;
  const unfollow = () => {
    for (const [type, fn] of [["touchmove", onMove], ["touchend", end], ["touchcancel", end]]) followed?.removeEventListener(type, fn);
    followed = null;
  };
  const follow = (el) => {
    unfollow();
    followed = el;
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", end);
  };
  app.addEventListener("touchmove", onMove, { passive: false });
  app.addEventListener("touchend", end);
  app.addEventListener("touchcancel", end);
}
