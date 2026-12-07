// The team timesheet grid (owner, 2026-12-02: "like the old Excel Tabel"): the whole team x the days of the month in the Payroll tab, with
// the person calendar's colours and signs, the totals per person and in all, and marking many days at once. One request loads it
// (GET /api/staff/timesheet); the numbers are the server's payroll (payroll.js), never computed here.
//   Phone: tap a day -> the day sheet (the same one as the person calendar); "Select" -> taps toggle days, a day number toggles its column, a
//          name its row; the bar at the bottom marks them all or confirms their not-checked days.
//   Desktop: drag across days (a row, a column, a rectangle), Shift-click extends from the first day, Ctrl / Cmd-click adds one day; a day
//          number selects its column; a plain click opens the day sheet.
// What a user may mark is the server's answer per row (can_mark / mark_block, shared/roles.js canMarkStaffDays); the server checks every
// mark again (POST /api/staff/days/bulk) and says which it skipped.
import { api } from "../api.js";
import { t, getLang } from "../i18n.js";
import { escapeHtml, showToast, downloadFromUrl } from "../util.js";
import { isDesktop } from "../deskTable.js";
import { MARKS_ON_NON_WORKING_DAYS, MARKS_ON_WORKING_DAYS } from "../shared/staffDays.js";
import { nf, fill, HY_WEEKDAYS_NARROW, monthTitle, signed, openSheet, STATE_CLASS, LEGEND, markSign, dayClass, stateLabel, DAY_KIND_TEXT, openDaySheet } from "./staffShared.js";

const weekday = (wd) => (getLang() === "hy" ? HY_WEEKDAYS_NARROW[wd] : ["M", "T", "W", "T", "F", "S", "S"][wd]);
const days1 = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));
const key = (r, c) => `${r}:${c}`;

// The cell's colour class and sign, as in the person calendar (a Sunday / holiday shaded, outside the start / end dates blank).
function cellHtml(row, d, r, c, off, sel) {
  const cls = d.state === "outside" ? "ts-out" : d.state === "off" ? "ts-off" : `st-day-${dayClass(d)}`;
  const sign = d.mark && d.state !== "off" && d.state !== "outside" ? markSign(d.mark) : "";
  return `<td class="ts-c ${cls}${off ? " ts-col-off" : ""}${sel ? " ts-sel" : ""}" data-r="${r}" data-c="${c}">${escapeHtml(sign)}</td>`;
}

function rowHtml(row, r, g, sel) {
  const canConfirm = row.can_mark && row.unchecked_days > 0;
  return `<tr data-id="${row.id}" class="${row.can_mark ? "" : "ts-ro"}">
    <th scope="row" class="ts-name" data-name="${r}"><span class="ts-name-text">${escapeHtml(row.name)}</span><small class="muted">${escapeHtml(row.position)}${row.active === false ? ` · ${escapeHtml(t("st_inactive"))}` : ""}</small></th>
    ${row.days.map((d, c) => cellHtml(row, d, r, c, g.days[c].off, sel.has(key(r, c)))).join("")}
    <td class="ts-t">${days1(row.paid_days)}${row.extra_days ? `<small>+${row.extra_days}</small>` : ""}</td>
    <td class="ts-t">${row.unpaid_days ? days1(row.unpaid_days) : ""}</td>
    <td class="ts-t">${canConfirm ? `<button type="button" class="ts-unchk" data-confirm-row="${r}" aria-label="${escapeHtml(fill("ts_confirm_row", { name: row.name, n: row.unchecked_days }))}">${row.unchecked_days}</button>` : row.unchecked_days || ""}</td>
    <td class="ts-t ts-money">${nf(row.total)}</td>
    <td class="ts-t ts-money ${row.balance > 0 ? "cf-out" : "cf-in"}">${signed(row.balance)}</td>
  </tr>`;
}

function footHtml(g) {
  const s = g.totals;
  return `<tr><th scope="row" class="ts-name">${escapeHtml(t("st_total"))}</th><td colspan="${g.days.length}"></td>
    <td class="ts-t">${days1(s.paid_days)}${s.extra_days ? `<small>+${s.extra_days}</small>` : ""}</td><td class="ts-t">${s.unpaid_days ? days1(s.unpaid_days) : ""}</td>
    <td class="ts-t">${s.unchecked_days || ""}</td><td class="ts-t ts-money">${nf(s.total)}</td><td class="ts-t ts-money">${signed(s.balance)}</td></tr>`;
}

// The table itself (the screen and the print view): sticky name column and header, the totals on the right, the footer.
export function gridTableHtml(g, sel = new Set(), { print = false } = {}) {
  return `<table class="ts-grid${print ? " ts-grid-print" : ""}">
    <thead><tr><th scope="col" class="ts-name ts-corner">${escapeHtml(t("ts_person"))}</th>
      ${g.days.map((d, c) => `<th scope="col" class="ts-dh${d.off ? " ts-col-off" : ""}" data-col="${c}"><b>${Number(d.date.slice(8))}</b><small>${escapeHtml(weekday(d.wd))}</small></th>`).join("")}
      <th scope="col" class="ts-t">${escapeHtml(t("ts_col_paid"))}</th><th scope="col" class="ts-t">${escapeHtml(t("ts_col_unpaid"))}</th><th scope="col" class="ts-t">${escapeHtml(t("ts_col_unchecked"))}</th>
      <th scope="col" class="ts-t ts-money">${escapeHtml(t("st_total"))}</th><th scope="col" class="ts-t ts-money">${escapeHtml(t("st_balance"))}</th></tr></thead>
    <tbody>${g.rows.map((row, r) => rowHtml(row, r, g, sel)).join("")}</tbody>
    <tfoot>${footHtml(g)}</tfoot>
  </table>`;
}

const legendHtml = () =>
  `<div class="st-legend ts-legend">${LEGEND.map((s) => `<span><i class="st-dot st-dot-${s === "unchecked" ? "unchecked" : STATE_CLASS[s]}"></i>${stateLabel(s)}</span>`).join("")}<span><i class="st-dot ts-dot-off"></i>${escapeHtml(t("ts_legend_off"))}</span></div>`;

// What a mark would do to one cell: "change" (send it), "same" (already so), or "skip" (not allowed: the row, the day, outside the dates).
function planCell(row, d, off, status) {
  if (!row.can_mark || d.state === "outside") return "skip";
  if (status === null) return d.mark ? "change" : "same";
  if (off ? !MARKS_ON_NON_WORKING_DAYS.includes(status) : !MARKS_ON_WORKING_DAYS.includes(status)) return "skip";
  return d.mark === status ? "same" : "change";
}

/** Draws the grid of `month` into `host`. Returns nothing; the Payroll tab calls it again when the month changes. */
export async function renderTimesheetGrid(host, { month, navigate }) {
  host.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
  let g;
  try {
    g = await api.getStaffTimesheet(month);
  } catch (err) {
    host.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }
  const sel = new Set();
  let selectMode = false;
  let anchor = null;
  const markable = () => g.rows.some((r) => r.can_mark);

  host.innerHTML = `
    <div class="ts-tools">
      ${markable() ? `<button type="button" class="btn btn-sm" id="ts-select" aria-pressed="false">${escapeHtml(t("ts_select"))}</button>` : ""}
      ${markable() ? `<button type="button" class="btn btn-sm" id="ts-confirm-all">${escapeHtml(t("ts_confirm_unchecked"))}</button>` : ""}
      <span class="ts-tools-gap"></span>
      ${g.can_export ? `<button type="button" class="btn btn-sm" id="ts-print-btn">${escapeHtml(t("ts_print"))}</button><button type="button" class="btn btn-sm" id="ts-xlsx">Excel</button>` : ""}
      <span role="button" tabindex="0" class="settings-inline-hint-icon" id="ts-hint" aria-expanded="false" aria-controls="ts-hint-text" aria-label="${escapeHtml(t("more_info"))}">!</span>
    </div>
    <p class="muted st-small" id="ts-hint-text" hidden>${escapeHtml(t(isDesktop() ? "ts_hint_desktop" : "ts_hint_phone"))}</p>
    <div class="ts-wrap" id="ts-wrap">${gridTableHtml(g, sel)}</div>
    ${legendHtml()}
    <div class="ts-bar" id="ts-bar" hidden></div>`;
  const wrap = host.querySelector("#ts-wrap");
  const bar = host.querySelector("#ts-bar");

  // ---- painting: only what changed (a row's markup, the selection classes), so the scroll position and focus stay
  const paintSelection = () => {
    wrap.querySelectorAll("td.ts-c").forEach((td) => {
      const on = sel.has(key(td.dataset.r, td.dataset.c));
      if (td.classList.contains("ts-sel") !== on) td.classList.toggle("ts-sel", on);
    });
    const show = selectMode || sel.size > 0;
    bar.hidden = !show;
    if (!show) return (bar.innerHTML = "");
    const n = sel.size;
    bar.innerHTML = `<span class="ts-bar-count">${escapeHtml(n ? fill("ts_selected", { n }) : t("ts_select_hint"))}</span>
      <button type="button" class="btn btn-sm btn-primary" data-bar="mark" ${n ? "" : "disabled"}>${escapeHtml(t("ts_mark"))}</button>
      <button type="button" class="btn btn-sm" data-bar="confirm" ${n ? "" : "disabled"}>${escapeHtml(t("ts_confirm_unchecked"))}</button>
      <button type="button" class="btn btn-sm" data-bar="clear">${escapeHtml(t(n ? "ts_clear" : "ts_done"))}</button>`;
  };
  const repaintRows = (next) => {
    const old = g;
    g = next;
    const tbody = wrap.querySelector("tbody");
    const sameShape = old.rows.length === next.rows.length && old.rows.every((r, i) => r.id === next.rows[i].id);
    if (!sameShape) {
      wrap.innerHTML = gridTableHtml(g, sel);
    } else {
      next.rows.forEach((row, r) => {
        if (JSON.stringify(row) === JSON.stringify(old.rows[r])) return;
        tbody.children[r].outerHTML = rowHtml(row, r, g, sel);
      });
      wrap.querySelector("tfoot").innerHTML = footHtml(g);
    }
  };
  const reload = async () => {
    try {
      repaintRows(await api.getStaffTimesheet(month));
    } catch (err) {
      showToast(err.message);
    }
  };

  // ---- one day: the day sheet the person calendar uses
  const openCell = (r, c) => {
    const row = g.rows[r];
    const d = row.days[c];
    if (d.state === "outside") return;
    if (d.state === "off" && !row.can_mark && !d.mark) return;
    openDaySheet({ personId: row.id, day: d, canMark: row.can_mark, markBlock: row.mark_block, title: row.name, onSaved: reload });
  };

  // ---- many days
  const rect = (a, b) => {
    const out = [];
    for (let r = Math.min(a.r, b.r); r <= Math.max(a.r, b.r); r++) for (let c = Math.min(a.c, b.c); c <= Math.max(a.c, b.c); c++) out.push(key(r, c));
    return out;
  };
  const toggleAll = (keys) => {
    const all = keys.every((k) => sel.has(k));
    keys.forEach((k) => (all ? sel.delete(k) : sel.add(k)));
  };
  const column = (c) => g.rows.map((_, r) => key(r, c));
  const rowKeys = (r) => g.days.map((_, c) => key(r, c));
  const selectedCells = () => [...sel].map((k) => k.split(":").map(Number)).map(([r, c]) => ({ r, c, row: g.rows[r], d: g.rows[r].days[c], off: g.days[c].off }));

  // A short confirmation with how many days change, then one request; the toast says how many were marked and skipped.
  // `body` (optional): the request without `marks`; `message`: the bold line (default "N days will change").
  function confirmAndSend({ title, marks, skipped, body = {}, message = null }) {
    if (!marks.length) {
      showToast(skipped ? fill("ts_done_msg", { a: 0, s: skipped }) : t("ts_nothing"));
      return;
    }
    const overlay = openSheet(`<h2>${escapeHtml(title)}</h2>
      <p class="ts-confirm-n"><strong>${escapeHtml(message ?? fill("ts_will_change", { n: marks.length }))}</strong></p>
      ${skipped ? `<p class="muted st-small">${escapeHtml(fill("ts_will_skip", { n: skipped }))}</p>` : ""}
      <p class="form-error" id="ts-send-error" hidden></p>
      <div class="sheet-actions"><button type="button" class="btn" id="ts-send-cancel">${t("cancel")}</button><button type="button" class="btn btn-primary" id="ts-send">${escapeHtml(t("ts_apply"))}</button></div>`);
    overlay.querySelector("#ts-send-cancel").addEventListener("click", () => overlay.remove());
    overlay.querySelector("#ts-send").addEventListener("click", async (e) => {
      e.target.disabled = true;
      try {
        const out = await api.markStaffDaysBulk({ month, marks, ...body });
        overlay.remove();
        sel.clear();
        showToast(fill("ts_done_msg", { a: out.applied, s: skipped + out.skipped.length }));
        await reload();
        paintSelection();
      } catch (err) {
        e.target.disabled = false;
        const el = overlay.querySelector("#ts-send-error");
        el.textContent = err.message;
        el.hidden = false;
      }
    });
  }

  // "Confirm the not-checked days": of the selection, or of every row this user marks when nothing is selected. Each such day is stored as
  // the automatic rule decided it (worked where it pays, absent where it does not), so pay does not change. The server decides the kind
  // again when it writes (payroll.js, never this grid); the counts here are only the preview.
  function confirmUnchecked(cells) {
    let skipped = 0;
    let worked = 0;
    const marks = [];
    for (const { row, d } of cells) {
      if (d.checked !== false) continue;
      // the visit rule without a login: a person marks those days (the server leaves them too)
      if (!row.can_mark || row.visits_unknown) skipped++;
      else {
        marks.push({ staff_id: row.id, day: d.date });
        if (d.state === "paid") worked++;
      }
    }
    const message = fill("ts_confirm_will", { n: marks.length, k: worked, u: marks.length - worked });
    confirmAndSend({ title: t("ts_confirm_unchecked"), marks, skipped, body: { confirm_unchecked: true }, message });
  }
  const allCells = () => g.rows.flatMap((row, r) => row.days.map((d, c) => ({ r, c, row, d, off: g.days[c].off })));

  // The kind picker for the selection: every kind, each saying what it does to pay; a kind is put only where it is allowed.
  function openBulkPicker() {
    const cells = selectedCells();
    const kinds = [...MARKS_ON_WORKING_DAYS, ...MARKS_ON_NON_WORKING_DAYS];
    const btn = (status) => {
      const [label, effect, look] = DAY_KIND_TEXT[status];
      return `<button type="button" class="btn btn-block st-kind st-kind-${status}" data-kind="${status}"><i class="st-dot st-dot-${STATE_CLASS[look]}"></i><span>${escapeHtml(t(label))}</span><small class="muted">${escapeHtml(t(effect))}</small></button>`;
    };
    const overlay = openSheet(`<h2>${escapeHtml(fill("ts_selected", { n: cells.length }))}</h2>
      <div class="st-day-actions ts-kinds">${kinds.map(btn).join("")}<button type="button" class="btn btn-block" data-kind="clear">${t("st_day_clear")}</button></div>
      <label class="st-field">${t("st_note")}<input id="ts-note" maxlength="300" /></label>
      <div class="sheet-actions"><button type="button" class="btn" id="ts-kind-close">${t("cancel")}</button></div>`);
    overlay.querySelector("#ts-kind-close").addEventListener("click", () => overlay.remove());
    overlay.querySelectorAll("[data-kind]").forEach((b) =>
      b.addEventListener("click", () => {
        const status = b.dataset.kind === "clear" ? null : b.dataset.kind;
        const note = overlay.querySelector("#ts-note").value.trim();
        overlay.remove();
        let skipped = 0;
        const marks = [];
        for (const { row, d, off } of cells) {
          const plan = planCell(row, d, off, status);
          if (plan === "skip") skipped++;
          else if (plan === "change" || (note && status !== null)) marks.push({ staff_id: row.id, day: d.date, status, ...(note && status !== null ? { note } : {}) });
        }
        confirmAndSend({ title: status ? t(DAY_KIND_TEXT[status][0]) : t("st_day_clear"), marks, skipped });
      })
    );
  }

  // ---- input
  let drag = null; // desktop mouse: { start, moved }
  let lastPointerMouse = false;
  const cellOf = (el) => {
    const td = el?.closest?.("td.ts-c");
    return td ? { r: Number(td.dataset.r), c: Number(td.dataset.c) } : null;
  };
  wrap.addEventListener("pointerdown", (e) => {
    lastPointerMouse = e.pointerType === "mouse";
    if (!lastPointerMouse || e.button !== 0) return;
    const at = cellOf(e.target);
    if (!at) return;
    e.preventDefault(); // no text selection while dragging
    if (e.shiftKey && anchor) {
      sel.clear();
      rect(anchor, at).forEach((k) => sel.add(k));
      paintSelection();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      toggleAll([key(at.r, at.c)]);
      anchor = at;
      paintSelection();
      return;
    }
    drag = { start: at, moved: false };
  });
  wrap.addEventListener("pointerover", (e) => {
    if (!drag) return;
    const at = cellOf(e.target);
    if (!at || (at.r === drag.start.r && at.c === drag.start.c && !drag.moved)) return;
    drag.moved = true;
    sel.clear();
    rect(drag.start, at).forEach((k) => sel.add(k));
    paintSelection();
  });
  const endDrag = (e) => {
    if (!wrap.isConnected) return document.removeEventListener("pointerup", endDrag); // the grid is gone (tab or month changed)
    if (!drag) return;
    const d = drag;
    drag = null;
    anchor = d.start;
    if (d.moved) return;
    // a plain click: in Select mode it toggles the day; otherwise it opens the day (and drops a selection made before)
    if (selectMode) {
      toggleAll([key(d.start.r, d.start.c)]);
      paintSelection();
    } else {
      if (sel.size) sel.clear(), paintSelection();
      if (cellOf(e.target)) openCell(d.start.r, d.start.c);
    }
  };
  document.addEventListener("pointerup", endDrag);
  wrap.addEventListener("click", (e) => {
    const confirmRow = e.target.closest("[data-confirm-row]");
    if (confirmRow) {
      const r = Number(confirmRow.dataset.confirmRow);
      return confirmUnchecked(g.rows[r].days.map((d, c) => ({ r, c, row: g.rows[r], d, off: g.days[c].off })));
    }
    const head = e.target.closest("th[data-col]");
    if (head) {
      // a day number: its column ("the same for everyone this day")
      const keys = column(Number(head.dataset.col));
      if (selectMode || lastPointerMouse) {
        if (!selectMode && !(e.ctrlKey || e.metaKey)) sel.clear();
        toggleAll(keys);
        paintSelection();
      }
      return;
    }
    const name = e.target.closest("th[data-name]");
    if (name) {
      const r = Number(name.dataset.name);
      if (selectMode) {
        toggleAll(rowKeys(r));
        paintSelection();
      } else navigate(`#/staff/${g.rows[r].id}?month=${month}`);
      return;
    }
    if (lastPointerMouse) return; // a mouse click was handled on pointerup
    const at = cellOf(e.target);
    if (!at) return;
    if (selectMode) {
      toggleAll([key(at.r, at.c)]);
      paintSelection();
    } else openCell(at.r, at.c);
  });
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-bar]");
    if (!b) return;
    if (b.dataset.bar === "mark") openBulkPicker();
    else if (b.dataset.bar === "confirm") confirmUnchecked(selectedCells());
    else {
      if (!sel.size) setSelectMode(false);
      sel.clear();
      paintSelection();
    }
  });
  const selectBtn = host.querySelector("#ts-select");
  function setSelectMode(on) {
    selectMode = on;
    selectBtn?.setAttribute("aria-pressed", String(on));
    selectBtn?.classList.toggle("btn-primary", on);
    wrap.classList.toggle("ts-selecting", on);
    if (!on) sel.clear();
    paintSelection();
  }
  selectBtn?.addEventListener("click", () => setSelectMode(!selectMode));
  host.querySelector("#ts-confirm-all")?.addEventListener("click", () => confirmUnchecked(allCells()));
  host.querySelector("#ts-print-btn")?.addEventListener("click", () => printGrid(g));
  host.querySelector("#ts-xlsx")?.addEventListener("click", async () => {
    try {
      await downloadFromUrl(api.staffTimesheetXlsxUrl(month), `timesheet-${month}.xlsx`);
    } catch (err) {
      showToast(err.message);
    }
  });
  const hint = host.querySelector("#ts-hint");
  const toggleHint = () => {
    const open = hint.getAttribute("aria-expanded") === "true";
    hint.setAttribute("aria-expanded", String(!open));
    host.querySelector("#ts-hint-text").hidden = open;
  };
  hint.addEventListener("click", toggleHint);
  hint.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggleHint()));
}

// Print: an A4-landscape page of the month (company, month, the table without buttons, the legend), shown only to the printer.
export function printGrid(g) {
  document.querySelector("#ts-print")?.remove();
  const box = document.createElement("div");
  box.id = "ts-print";
  box.innerHTML = `<h1>${escapeHtml(g.company_name || "KAD Motors")} · ${escapeHtml(t("ts_print_title"))} · ${escapeHtml(monthTitle(g.month))}</h1>${gridTableHtml(g, new Set(), { print: true })}${legendHtml()}`;
  box.querySelectorAll("button").forEach((b) => b.replaceWith(document.createTextNode(b.textContent)));
  document.body.appendChild(box);
  document.body.classList.add("ts-printing");
  const done = () => {
    box.remove();
    document.body.classList.remove("ts-printing");
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
}
