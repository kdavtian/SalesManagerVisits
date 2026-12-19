// Settings > Excel sync > "N differ from Excel" (owner, 2026-12-17; docs/data-simplification-plan.md step A3): the differences sheet of
// one switch. One card per record: its name, then per field the app's value → Excel's value, and "Take Excel's value" for that record
// (the server applies Excel's stored value to it alone, by the rules of the switch: server/src/erp/excelDifferences.js). It works with
// the switch on or off and never changes the switch. The stock is shown only: it follows Excel as a whole (its switch), because stock,
// debt, sales and payments are calculated from each other. Admin and CEO (the server checks; this sheet is only reachable from their screen).
// The prices switch also lists, above its differences, the products whose prices are SET IN THE APP (an approved price proposal, plan
// step B6): Excel does not change them whatever the switch says, and "Hand back to Excel" makes one follow the switch again.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml, formatAmd, formatDateTime } from "../../util.js";

const PAGE = 100;
const VIEW_ONLY = new Set(["product_stock"]);

// How a value reads on the card: money as AMD, the status and the tier in words, nothing as a dash. `exact` = with up to two decimals.
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const decimals = (value) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
function show(field, value, exact = false) {
  if (value === null || value === undefined || value === "") return "—";
  if (field.endsWith("_price_amd")) return exact ? `${decimals(value)} ${t("amd")}` : formatAmd(Math.round(Number(value)));
  if (field === "active") return t(value ? "active" : "inactive");
  if (field === "customer_tier") return t(`tier_${value}`);
  if (field === "pack_netto_kg") return t("exd_kg").replace("{n}", Number(value));
  return String(value);
}
// The two values of a field as text. They differ, so they must not read the same: prices are whole AMD on screen, and a workbook price
// of 6363.6364 beside the app's 6364 would show "6,364 → 6,364"; then both are shown with their decimals.
function pair(f) {
  const app = show(f.field, f.app);
  const excel = show(f.field, f.excel);
  if (app !== excel || !isNumber(f.app) || !isNumber(f.excel)) return [app, excel];
  return [show(f.field, f.app, true), show(f.field, f.excel, true)];
}

// state: busy = the take of this record is on its way; error = why its last take was refused
function cardHtml(item, canTake, { busy = false, error = "" } = {}) {
  const lines = item.fields
    .map((f) => {
      const [app, excel] = pair(f);
      return `<li class="exd-field">
          <span class="exd-field-name muted">${escapeHtml(t(`exl_f_${f.field}`))}</span>
          <span class="exd-values"><span class="exd-app">${escapeHtml(app)}</span> <span class="exd-arrow" aria-hidden="true">→</span><span class="visually-hidden">${escapeHtml(t("exd_becomes"))}</span> <b class="exd-excel">${escapeHtml(excel)}</b></span>
        </li>`;
    })
    .join("");
  return `<li class="exd-card" data-id="${item.id}">
      <span class="exd-label">${escapeHtml(item.label)}</span>
      <ul class="exd-fields">${lines}</ul>
      ${canTake ? `<button type="button" class="btn exd-take" data-take="${item.id}"${busy ? " disabled" : ""}>${t(busy ? "exd_taking" : "exd_take")}</button><p class="form-error exd-error" role="alert"${error ? "" : " hidden"}>${escapeHtml(error)}</p>` : ""}
    </li>`;
}

// A product whose prices are set in the app: its prices (the app's → Excel's), who set them and when, and "Hand back to Excel".
function appSetCardHtml(item, { busy = false, error = "" } = {}) {
  const lines = item.fields
    .map((f) => {
      const [app, excel] = pair(f);
      return `<li class="exd-field">
          <span class="exd-field-name muted">${escapeHtml(t(`exl_f_${f.field}`))}</span>
          <span class="exd-values"><span class="exd-app">${escapeHtml(app)}</span> <span class="exd-arrow" aria-hidden="true">→</span><span class="visually-hidden">${escapeHtml(t("exd_becomes"))}</span> <b class="exd-excel">${escapeHtml(excel)}</b></span>
        </li>`;
    })
    .join("");
  const who = item.set_at ? `<span class="exd-set-by muted">${escapeHtml(t("exd_app_set_by").replace("{who}", item.set_by_name || "—").replace("{d}", formatDateTime(item.set_at)))}</span>` : "";
  return `<li class="exd-card exd-card-app" data-app-id="${item.id}">
      <span class="exd-label">${escapeHtml(item.label)}</span>${who}
      <ul class="exd-fields">${lines}</ul>
      <button type="button" class="btn exd-take" data-handback="${item.id}"${busy ? " disabled" : ""}>${t(busy ? "exd_taking" : "exd_hand_back")}</button><p class="form-error exd-error" role="alert"${error ? "" : " hidden"}>${escapeHtml(error)}</p>
    </li>`;
}

// `s` = the switch row ({ key, differences }); onClose runs after the sheet closed when a record was taken (the caller reloads its list).
export function openExcelDifferences(s, onClose) {
  const name = t(`exs_${s.key}`);
  const canTake = !VIEW_ONLY.has(s.key);
  let items = [];
  let appSet = []; // the prices switch only: products whose prices are set in the app
  let total = s.differences ?? 0;
  let taken = false;
  let closed = false;

  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet exd-sheet">
      <div class="exd-head">
        <h2 class="exd-title">${escapeHtml(name)}</h2>
        <p class="exd-count" id="exd-count" aria-live="polite"></p>
      </div>
      <p class="exd-note muted">${t(canTake ? "exd_note" : "exd_stock_note")}</p>
      <p class="exd-legend muted">${t("exd_legend")}</p>
      <div id="exd-body"><p class="muted">${t("loading")}</p></div>
    </div>`;
  document.body.appendChild(overlay);
  const body = overlay.querySelector("#exd-body");
  const countEl = overlay.querySelector("#exd-count");

  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    if (taken) onClose?.();
  };
  activateDialog(overlay, { onEscape: close });
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  // the X, a pull down and Back (sheetNav.js) close it the same way
  overlay.addEventListener("sheet-dismiss", (e) => {
    e.preventDefault();
    close();
  });

  const paintCount = () => {
    countEl.textContent = t("exs_differ").replace("{n}", total);
  };

  // The sheet is always painted from its state (items, total, busy, errors), never patched: an answer that arrives after the list was
  // read again or a page was added finds its record by id, not by a card that may no longer be on the page.
  const busy = new Set();
  const errors = new Map();
  let notice = "";
  let moreError = "";
  let loadingMore = false;
  const sheetEl = overlay.querySelector(".sheet");

  function paint() {
    const top = sheetEl.scrollTop;
    paintCount();
    const note = notice ? `<p class="exd-refreshed" role="status">${escapeHtml(notice)}</p>` : "";
    const app = appSet.length
      ? `<section class="exd-app-set"><h3 class="exd-sub">${escapeHtml(t("exd_app_set_title"))}</h3><p class="exd-note muted">${escapeHtml(t("exd_app_set_note"))}</p>
          <ul class="exd-list">${appSet.map((i) => appSetCardHtml(i, { busy: busy.has(`a${i.id}`), error: errors.get(`a${i.id}`) })).join("")}</ul></section>`
      : "";
    if (!items.length) {
      body.innerHTML = `${note}${app}${appSet.length && !total ? "" : `<p class="empty-state exd-empty">${t("exd_empty")}</p>`}`;
      if (!overlay.contains(document.activeElement)) sheetEl.focus({ preventScroll: true });
      return;
    }
    body.innerHTML = `${note}${app}<ul class="exd-list">${items.map((i) => cardHtml(i, canTake, { busy: busy.has(i.id), error: errors.get(i.id) })).join("")}</ul>
      ${total > items.length ? `<p class="exd-shown muted">${escapeHtml(t("exd_shown").replace("{a}", items.length).replace("{n}", total))}</p><button type="button" class="btn exd-more" id="exd-more"${loadingMore ? " disabled" : ""}>${t("load_more")}</button><p class="form-error exd-error" id="exd-more-error" role="alert"${moreError ? "" : " hidden"}>${escapeHtml(moreError)}</p>` : ""}`;
    body.querySelector("#exd-more")?.addEventListener("click", loadMore);
    sheetEl.scrollTop = top;
    // the button that had the focus was painted anew: the focus stays inside the sheet
    if (!overlay.contains(document.activeElement)) sheetEl.focus({ preventScroll: true });
  }

  // the whole list again from the top (the first time, and whenever what is on screen turned out to be old)
  let loads = 0;
  async function load(message = "") {
    const mine = (loads += 1);
    try {
      const data = await api.excelDifferences(s.key, { limit: PAGE, offset: 0 });
      if (closed || mine !== loads) return;
      items = data.items;
      appSet = Array.isArray(data.app_set) ? data.app_set : [];
      total = data.total;
      notice = message;
      moreError = "";
      for (const id of [...errors.keys()]) if (!items.some((i) => i.id === id)) errors.delete(id);
      paint();
    } catch (err) {
      if (closed || mine !== loads) return;
      body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p><button type="button" class="btn exd-more" id="exd-retry">${t("retry")}</button>`;
      body.querySelector("#exd-retry").addEventListener("click", () => {
        body.innerHTML = `<p class="muted">${t("loading")}</p>`;
        load();
      });
    }
  }

  // the records taken have left the server's list, so the next page starts after the ones still on screen
  async function loadMore() {
    if (loadingMore) return;
    loadingMore = true;
    moreError = "";
    paint();
    const asked = loads;
    try {
      const data = await api.excelDifferences(s.key, { limit: PAGE, offset: items.length });
      if (closed || asked !== loads) return; // the list was read again meanwhile
      const have = new Set(items.map((i) => i.id));
      const fresh = data.items.filter((i) => !have.has(i.id));
      total = data.total;
      // nothing new although more are promised (the page held only records already on screen, or none): the list changed meanwhile
      // (a sync, another person, a take that was on its way), so it is read again from the top instead of offering "Load more" for ever
      if (!fresh.length && total > items.length) {
        loadingMore = false;
        return load(t("exd_refreshed"));
      }
      items = items.concat(fresh);
      notice = "";
    } catch (err) {
      if (closed || asked !== loads) return;
      moreError = err.message;
    } finally {
      loadingMore = false;
    }
    paint();
    if (moreError) body.querySelector("#exd-more")?.focus();
  }

  // "Hand back to Excel": the product follows the prices switch again (where the switch is on, Excel's prices are taken now)
  body.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-handback]");
    if (!btn || btn.disabled) return;
    const id = Number(btn.dataset.handback);
    const k = `a${id}`;
    if (busy.has(k)) return;
    busy.add(k);
    errors.delete(k);
    paint();
    try {
      await api.handBackPricesToExcel([id]);
    } catch (err) {
      busy.delete(k);
      if (closed) return;
      errors.set(k, err.message);
      paint();
      body.querySelector(`[data-handback="${id}"]`)?.focus();
      return;
    }
    busy.delete(k);
    taken = true;
    window.dispatchEvent(new Event("app-preferences-changed"));
    if (closed) return onClose?.();
    // both lists may change (a product handed back with the switch off now differs from Excel): read them again
    load();
  });

  body.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-take]");
    if (!btn || btn.disabled) return;
    const id = Number(btn.dataset.take);
    if (busy.has(id)) return;
    busy.add(id);
    errors.delete(id);
    paint();
    let res;
    try {
      res = await api.takeExcelValues(s.key, [id]);
    } catch (err) {
      busy.delete(id);
      if (closed) return;
      if (items.some((i) => i.id === id)) errors.set(id, err.message);
      paint();
      body.querySelector(`[data-take="${id}"]`)?.focus();
      return;
    }
    busy.delete(id);
    taken = true;
    // prices, names and tiers feed Home, the catalogue and the order screens: drop their kept copies
    window.dispatchEvent(new Event("app-preferences-changed"));
    // the sheet was closed while the take was on its way: the switches' list behind it is read again all the same
    if (closed) return onClose?.();
    // it no longer differed (a sync or another person was first): the list on screen is old, read it again
    if (!res.changed) return load(t("exd_refreshed"));
    // the record leaves the list wherever it is now (the list may have been read again or grown while the answer was on its way)
    const at = items.findIndex((i) => i.id === id);
    const nextId = at === -1 ? null : (items[at + 1] ?? items[at - 1])?.id ?? null;
    if (at !== -1) {
      items.splice(at, 1);
      total = Math.max(0, total - 1);
    }
    notice = "";
    if (!items.length && total > 0) {
      body.innerHTML = `<p class="muted">${t("loading")}</p>`;
      return load();
    }
    paint();
    // the focus goes to the next record's button (or the sheet), so the keyboard and a screen reader stay in the list
    (body.querySelector(`[data-take="${nextId}"]`) || sheetEl).focus({ preventScroll: true });
  });

  paintCount();
  load();
}
