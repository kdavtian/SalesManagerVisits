// "Channels & reps" (plan D1b, docs/data-simplification-plan.md Phase D; owner decisions 2026-12-23): every sales channel as a card --
// who has it now and since when, its customers, the next / previous rep -- and what can be done to it from one sheet: give it to a rep
// from a day, move some of its customers, rename it (the code changes everywhere the app keeps it; Excel is renamed by hand), merge it
// into another channel, close / reopen it, remove it when nothing ever used it. On top: "+ New channel", the "Excel still uses OLD"
// warnings and the "To sort out" list of plan D1a. Admin, CEO, sales director, accountant (canArrangeChannels); the server checks the same.
// Admin and CEO also get "Owner by channel" (plan D1c, owner 2026-12-24): the preview of whose customers change rep, then Switch on / off.
import { api } from "../api.js";
import { t } from "../i18n.js";
import { state } from "../state.js";
import { escapeHtml, formatDayMonth, loadSalesChannels, showToast, yerevanToday } from "../util.js";
import { canArrangeChannels, canBackdateChannelMove, canSortOutChannels, canReassignCustomers, canSwitchChannelOwner } from "../shared/roles.js";
import { fill, ymdDate, openSheet } from "./staffShared.js";
import { blockersHtml, wireBlockers } from "./channelBlockers.js";

const ROW_LIMIT = 50; // rows shown per "To sort out" group before "+N more"
const dayText = (d) => (d ? formatDayMonth(ymdDate(d), { year: true }) : "");
const dayBefore = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const dayAfter = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
// a refusal in the person's language when we have the words for it, else the server's own text
const errText = (err) => {
  const key = `chr_err_${err?.body?.code}`;
  const said = t(key);
  return said && said !== key ? said : err?.message || String(err);
};
const nameOf = (c) => (c.name && c.name !== c.code ? c.name : c.code);

export async function renderChannels(root, navigate) {
  const role = state.user?.role;
  if (!canArrangeChannels(role)) {
    root.innerHTML = `<div class="st-view"><p class="muted">${escapeHtml(t("not_available_for_role"))}</p></div>`;
    return;
  }
  const backdates = canBackdateChannelMove(role);
  root.innerHTML = `
    <div class="st-view chr-view">
      <div class="st-head"><button type="button" class="btn st-back" id="chr-back" aria-label="${escapeHtml(t("back"))}">‹</button><h1>${escapeHtml(t("chr_title"))}</h1></div>
      <p class="muted st-small">${escapeHtml(t("chr_hint"))}</p>
      <button type="button" class="btn btn-primary chr-new" id="chr-new">${escapeHtml(t("chr_new"))}</button>
      ${canSwitchChannelOwner(role) ? `<div id="chr-owner"></div>` : ""}
      <div id="chr-moves" class="chr-stack"></div>
      <div id="chr-warn" class="chr-stack"></div>
      ${canSortOutChannels(role) ? `<div id="chr-sort"></div>` : ""}
      <div id="chr-list" class="st-list"><p class="muted">${escapeHtml(t("loading"))}</p></div>
      <p class="form-error" id="chr-page-error" hidden></p>
    </div>`;
  root.querySelector("#chr-back").addEventListener("click", () => navigate.goBack("#/dashboard"));
  const listEl = root.querySelector("#chr-list");
  const pageErr = root.querySelector("#chr-page-error");
  let data = { channels: [], excel_old: [], moves: [], people: [], today: yerevanToday() };

  // after a change here (create, rename, merge, close, reopen, remove) every channel dropdown and rule of the app follows at once, as
  // the Sales directions screen does (Codex review of #822); the first load needs no refresh (app start already loaded the list)
  let changed = false;
  async function load() {
    try {
      data = await api.getChannelCards();
      pageErr.hidden = true;
      paint();
      if (changed) loadSalesChannels(api.listSalesChannels);
      changed = true;
    } catch (err) {
      pageErr.textContent = errText(err);
      pageErr.hidden = false;
    }
  }

  function card(c) {
    const rep = c.rep_now
      ? `<span class="chr-rep">${escapeHtml(fill("chr_rep_now", { name: c.rep_now.name, a: dayText(c.rep_now.from_date) }))}</span>`
      : `<span class="chr-norep">${escapeHtml(t("chr_no_rep"))}</span>`;
    const more = [
      c.next ? fill("chr_next", { name: c.next.name, a: dayText(c.next.from_date) }) : "",
      !c.rep_now && c.previous ? fill("chr_previous", { name: c.previous.name, a: dayText(c.previous.to_date) }) : "",
    ].filter(Boolean);
    return `<button type="button" class="chr-card${c.active ? "" : " chr-card-off"}" data-id="${c.id}">
      <span class="chr-card-top"><strong>${escapeHtml(nameOf(c))}</strong>${c.name !== c.code ? `<small class="muted chr-code">${escapeHtml(c.code)}</small>` : ""}${c.active ? "" : `<small class="chr-off-tag">${escapeHtml(t("chr_closed"))}</small>`}</span>
      ${rep}
      <span class="muted chr-meta">${escapeHtml(fill("chr_customers", { n: c.customer_count }))}${more.length ? ` · ${escapeHtml(more.join(" · "))}` : ""}</span>
    </button>`;
  }

  function paint() {
    const active = data.channels.filter((c) => c.active);
    const closed = data.channels.filter((c) => !c.active);
    listEl.innerHTML = active.length || closed.length
      ? `${active.map(card).join("")}
        ${closed.length ? `<details class="chr-closed"><summary>${escapeHtml(fill("chr_closed_list", { n: closed.length }))}</summary><div class="st-list">${closed.map(card).join("")}</div></details>` : ""}`
      : `<p class="muted">${escapeHtml(t("chr_empty"))}</p>`;
    paintMoves();
    root.querySelector("#chr-warn").innerHTML = data.excel_old
      .map((w) => `<div class="chr-warn" role="status"><strong>${escapeHtml(fill("chr_excel_warn", { old: w.old_code, n: w.lines.toLocaleString("en-US") }))}</strong>
        <span class="st-small">${escapeHtml(fill("chr_excel_warn_hint", { new: w.new_code ?? "" }))}</span></div>`)
      .join("");
  }

  // the moves and merges that wait for tomorrow, each with Cancel; one that could not be applied says why (kept for a week)
  function paintMoves() {
    const what = (m) =>
      m.kind === "merge" ? fill("chr_plan_merge", { from: m.from_name ?? "—", to: m.to_name ?? "—" })
        : fill("chr_plan_move", { who: m.customers === 1 ? m.customer_name : fill("chr_customers", { n: m.customers }), from: m.from_name ?? "—", to: m.to_name ?? t("chr_problem_none") });
    root.querySelector("#chr-moves").innerHTML = (data.moves ?? [])
      .map((m) => m.state === "failed"
        ? `<div class="chr-warn" role="status"><strong>${escapeHtml(what(m))}</strong><span class="st-small">${escapeHtml(fill("chr_plan_failed", { a: dayText(m.from_date) }))}</span></div>`
        : `<div class="chr-plan" data-plan="${m.id}"><strong>${escapeHtml(what(m))}</strong>
            <span class="muted st-small">${escapeHtml([fill("chr_plan_from", { a: dayText(m.from_date) }), m.by_name].filter(Boolean).join(" · "))}</span>
            <button type="button" class="btn" data-cancel-plan>${escapeHtml(t("chr_plan_cancel"))}</button><p class="form-error" hidden></p></div>`)
      .join("");
  }
  root.querySelector("#chr-moves").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-cancel-plan]");
    if (!btn || btn.disabled) return;
    if (!btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = t("chr_plan_cancel_confirm");
      return;
    }
    btn.disabled = true;
    try {
      await api.cancelChannelMove(btn.closest("[data-plan]").dataset.plan);
      showToast(t("chr_plan_cancelled"));
      await load();
    } catch (err) {
      const errEl = btn.nextElementSibling;
      errEl.textContent = errText(err);
      errEl.hidden = false;
      btn.disabled = false;
      delete btn.dataset.armed;
      btn.textContent = t("chr_plan_cancel");
    }
  });

  listEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".chr-card");
    if (!btn) return;
    const c = data.channels.find((x) => x.id === Number(btn.dataset.id));
    if (c) openActions(c);
  });
  root.querySelector("#chr-new").addEventListener("click", openNew);

  // ---- the sheet of one channel: its actions, each opens its form in the same sheet ------------------------------------------------
  function openActions(c) {
    const overlay = openSheet("");
    const sheet = overlay.querySelector(".sheet");
    sheet.classList.add("chr-sheet");
    const close = () => overlay.remove();
    const done = (msg) => {
      close();
      if (msg) showToast(msg);
      load();
    };
    const head = (sub) => `<div class="chr-sheet-head">${sub ? `<button type="button" class="btn st-back" data-back aria-label="${escapeHtml(t("back"))}">‹</button>` : ""}
      <div><h2>${escapeHtml(nameOf(c))}</h2>${c.name !== c.code ? `<p class="muted st-small">${escapeHtml(c.code)}</p>` : ""}</div></div>`;
    const show = (html, sub = true) => {
      sheet.innerHTML = `${head(sub)}${html}`;
      sheet.querySelector("[data-back]")?.addEventListener("click", menu);
    };
    // a button that asks once ("… Tap again.") before it acts; every refusal is written under it
    const armed = (btn, confirmText, run, onReset) => {
      const errEl = btn.parentElement.querySelector(".form-error") ?? btn.nextElementSibling;
      let label = btn.textContent;
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        if (errEl) errEl.hidden = true;
        const ask = typeof confirmText === "function" ? confirmText() : confirmText;
        if (ask && !btn.dataset.armed) {
          label = btn.textContent;
          btn.dataset.armed = "1";
          btn.textContent = ask;
          return;
        }
        btn.disabled = true;
        try {
          await run();
        } catch (err) {
          if (errEl) {
            errEl.textContent = errText(err);
            errEl.hidden = false;
          }
          if (err?.body?.code === "one_rep_per_channel" && Array.isArray(err.body.taken)) {
            const box = sheet.querySelector(".chr-blockers");
            if (box) {
              box.innerHTML = blockersHtml(err.body.taken, sheet.querySelector("[name=from]")?.value || data.today);
              box.hidden = false;
            }
          }
        } finally {
          btn.disabled = false;
          delete btn.dataset.armed;
          btn.textContent = label;
          onReset?.();
        }
      });
    };
    // a move or a merge: tomorrow while somebody has the channel (he keeps today), else today; tomorrow is the latest day
    const fromField = (allowPast) => `<label class="st-field">${escapeHtml(t("chr_from"))}
        <input type="date" name="from" value="${c.rep_now ? dayAfter(data.today) : data.today}" ${allowPast ? "" : `min="${data.today}"`} max="${dayAfter(data.today)}" /></label>
      ${c.rep_now ? `<p class="muted st-small chr-give-tomorrow">${escapeHtml(t("chr_give_tomorrow"))}</p>` : ""}
      ${allowPast ? "" : `<p class="muted st-small">${escapeHtml(t("chr_today_only"))}</p>`}`;
    // what the server did: planned for tomorrow, or done now
    const saidOf = (out, now) => (out?.planned ? fill("chr_planned", { a: dayText(out.planned.from_date) }) : now);
    const reasonField = () => `<label class="st-field chr-reason" hidden>${escapeHtml(t("chr_reason"))}<input name="reason" maxlength="300" />
      <small class="muted">${escapeHtml(t("chr_reason_hint"))}</small></label>`;
    const wireReason = () => {
      const from = sheet.querySelector("[name=from]");
      const box = sheet.querySelector(".chr-reason");
      const sync = () => (box.hidden = !(from.value && from.value < data.today));
      from.addEventListener("change", sync);
      sync();
    };
    const otherActive = () => data.channels.filter((x) => x.active && x.id !== c.id);
    const channelOptions = () => `<option value="">${escapeHtml(t("chr_pick_channel"))}</option>${otherActive().map((x) => `<option value="${x.id}">${escapeHtml(nameOf(x))}${x.name !== x.code ? ` (${escapeHtml(x.code)})` : ""}</option>`).join("")}`;

    function menu() {
      const items = c.active
        ? [["give", "chr_act_give"], ["move", "chr_act_move"], ["rename", "chr_act_rename"], ["merge", "chr_act_merge"], ["close", "chr_act_close"]]
        : [["reopen", "chr_act_reopen"], ["move", "chr_act_move"], ["rename", "chr_act_rename"], ["merge", "chr_act_merge"]];
      if (c.deletable) items.push(["remove", "chr_act_remove"]);
      const periods = (c.periods ?? []).slice().reverse();
      show(`
        <p class="st-small">${c.rep_now ? escapeHtml(fill("chr_rep_now", { name: c.rep_now.name, a: dayText(c.rep_now.from_date) })) : `<span class="chr-norep">${escapeHtml(t("chr_no_rep"))}</span>`}
          · ${escapeHtml(fill("chr_customers", { n: c.customer_count }))}</p>
        ${periods.length ? `<ul class="chr-periods">${periods.map((p) => `<li class="st-small">${escapeHtml(p.name)}${p.left ? ` <small class="muted">${escapeHtml(t("st_inactive"))}</small>` : ""} <span class="muted">${escapeHtml(p.to_date ? fill("st_channel_dates", { a: dayText(p.from_date), b: dayText(p.to_date) }) : fill("st_channel_since", { a: dayText(p.from_date) }))}</span></li>`).join("")}</ul>` : ""}
        <div class="chr-actions">${items.map(([k, label]) => `<button type="button" class="btn btn-block${k === "remove" ? " chr-danger" : ""}" data-act="${k}">${escapeHtml(t(label))}</button>`).join("")}
          ${role === "admin" ? `<button type="button" class="btn btn-block btn-link" data-act="rules">${escapeHtml(t("chr_act_rules"))}</button>` : ""}</div>
        <div class="sheet-actions"><button type="button" class="btn" data-close>${escapeHtml(t("cancel"))}</button></div>`, false);
      sheet.querySelector("[data-close]").addEventListener("click", close);
      sheet.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => ACTIONS[b.dataset.act]()));
    }

    const ACTIONS = {
      rules: () => {
        close();
        navigate("#/settings?section=a-sales");
      },
      give() {
        show(`<form class="st-form" novalidate>
          <h3>${escapeHtml(t("chr_act_give"))}</h3>
          <label class="st-field">${escapeHtml(t("chr_person"))}<select name="staff"><option value="">${escapeHtml(t("chr_pick_person"))}</option>
            ${data.people.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}${p.position ? ` · ${escapeHtml(p.position)}` : ""}</option>`).join("")}</select></label>
          <label class="st-field">${escapeHtml(t("chr_from"))}<input type="date" name="from" value="${c.rep_now ? dayAfter(data.today) : data.today}" /></label>
          ${c.rep_now ? `<p class="muted st-small chr-give-tomorrow">${escapeHtml(t("chr_give_tomorrow"))}</p>` : ""}
          ${reasonField()}
          <p class="st-small chr-preview" aria-live="polite"></p>
          <button type="button" class="btn btn-primary btn-block" data-go>${escapeHtml(t("chr_give_btn"))}</button>
          <p class="form-error" hidden></p>
          <div class="chr-blockers" hidden></div>
        </form>`);
        const staffEl = sheet.querySelector("[name=staff]");
        const fromEl = sheet.querySelector("[name=from]");
        const preview = () => {
          const p = data.people.find((x) => x.id === Number(staffEl.value));
          const from = fromEl.value;
          const holder = (c.periods ?? []).filter((r) => from && r.from_date <= from && (!r.to_date || r.to_date >= from)).at(-1);
          sheet.querySelector(".chr-preview").textContent = p && from
            ? [fill("chr_give_preview", { a: dayText(from), name: p.name }), holder && holder.staff_id !== p.id ? fill("chr_give_ends", { name: holder.name, a: dayText(dayBefore(from)) }) : ""].filter(Boolean).join(" ")
            : "";
        };
        staffEl.addEventListener("change", preview);
        fromEl.addEventListener("change", preview);
        wireBlockers(sheet.querySelector(".chr-blockers"));
        wireReason();
        armed(sheet.querySelector("[data-go]"), null, async () => {
          sheet.querySelector(".chr-blockers").hidden = true;
          await api.giveChannel(c.id, { staff_id: Number(staffEl.value) || null, from: fromEl.value, reason: sheet.querySelector("[name=reason]").value });
          done(t("chr_given"));
        });
      },
      async move() {
        show(`<p class="muted">${escapeHtml(t("loading"))}</p>`);
        let rows = [];
        let total = 0;
        try {
          ({ customers: rows, total } = await api.getChannelCustomers(c.id));
        } catch (err) {
          show(`<p class="form-error">${escapeHtml(errText(err))}</p>`);
          return;
        }
        if (!rows.length) {
          show(`<p class="muted">${escapeHtml(t("chr_no_customers"))}</p>`);
          return;
        }
        const picked = new Set();
        // "Select all" with no search = every customer of the channel, done by the server ({ all: true }), even past the list's first rows
        let allMode = false;
        show(`<form class="st-form" novalidate>
          <h3>${escapeHtml(t("chr_act_move"))}</h3>
          ${total > rows.length ? `<p class="chr-warn st-small">${escapeHtml(fill("chr_list_capped", { n: rows.length, total }))}</p>` : ""}
          <input type="search" class="chr-search" placeholder="${escapeHtml(t("chr_search"))}" aria-label="${escapeHtml(t("chr_search"))}" />
          <label class="checkbox-row chr-all"><input type="checkbox" data-all /> <span></span></label>
          <div class="chr-cust-list" role="group"></div>
          <label class="st-field">${escapeHtml(t("chr_to_channel"))}<select name="to">${channelOptions()}</select></label>
          ${fromField(backdates)}
          ${reasonField()}
          <p class="chr-warn st-small chr-since-note" hidden>${escapeHtml(t("chr_since_note"))}</p>
          <button type="button" class="btn btn-primary btn-block" data-go></button>
          <p class="form-error" hidden></p>
        </form>`);
        const listBox = sheet.querySelector(".chr-cust-list");
        const searchEl = sheet.querySelector(".chr-search");
        const allEl = sheet.querySelector("[data-all]");
        const go = sheet.querySelector("[data-go]");
        const shown = () => {
          const q = searchEl.value.trim().toLowerCase();
          return q ? rows.filter((r) => `${r.name} ${r.erp_customer_id ?? ""}`.toLowerCase().includes(q)) : rows;
        };
        const count = () => (allMode ? total : picked.size);
        const sync = () => {
          const list = shown();
          allMode = allMode && !searchEl.value.trim() && rows.every((r) => picked.has(r.id));
          allEl.checked = list.length > 0 && list.every((r) => picked.has(r.id));
          sheet.querySelector(".chr-all span").textContent = fill("chr_select_all", { n: searchEl.value.trim() ? list.length : total });
          if (!go.dataset.armed) go.textContent = fill("chr_move_btn", { n: count() });
          go.disabled = count() === 0;
          // a ticked customer that came into this channel after the chosen day moves from the day it came
          const from = sheet.querySelector("[name=from]")?.value;
          sheet.querySelector(".chr-since-note").hidden = !(from && rows.some((r) => picked.has(r.id) && r.since && r.since > from));
        };
        const paintList = () => {
          listBox.innerHTML = shown()
            .map((r) => `<label class="checkbox-row chr-cust"><input type="checkbox" value="${r.id}" ${picked.has(r.id) ? "checked" : ""} />
              <span><span class="chr-cust-name">${escapeHtml(r.name)}</span><small class="muted">${escapeHtml([r.erp_customer_id, r.since && r.since !== "2000-01-01" ? fill("chr_since", { a: dayText(r.since) }) : "", r.moves_from ? fill("chr_moves_to", { to: r.moves_to ?? "—", a: dayText(r.moves_from) }) : ""].filter(Boolean).join(" · "))}</small></span></label>`)
            .join("");
          sync();
        };
        searchEl.addEventListener("input", paintList);
        listBox.addEventListener("change", (e) => {
          const id = Number(e.target.value);
          if (e.target.checked) picked.add(id);
          else picked.delete(id);
          sync();
        });
        allEl.addEventListener("change", () => {
          for (const r of shown()) allEl.checked ? picked.add(r.id) : picked.delete(r.id);
          allMode = allEl.checked && !searchEl.value.trim();
          paintList();
        });
        sheet.querySelector("[name=from]").addEventListener("change", sync);
        wireReason();
        paintList();
        const toEl = sheet.querySelector("[name=to]");
        const fromEl = sheet.querySelector("[name=from]");
        armed(go, () => {
          const to = data.channels.find((x) => x.id === Number(toEl.value));
          return fill("chr_move_confirm", { n: count(), to: to ? nameOf(to) : "?", a: dayText(fromEl.value) });
        }, async () => {
          const who = allMode ? { all: true } : { customer_ids: [...picked] };
          const out = await api.moveChannelCustomers(c.id, { ...who, to_id: Number(toEl.value) || null, from: fromEl.value, reason: sheet.querySelector("[name=reason]").value });
          done(saidOf(out, fill("chr_moved", { n: out.moved })));
        }, sync);
      },
      rename() {
        show(`<form class="st-form" novalidate>
          <h3>${escapeHtml(t("chr_act_rename"))}</h3>
          <label class="st-field">${escapeHtml(t("chr_code"))}<input name="code" maxlength="40" value="${escapeHtml(c.code)}" autocapitalize="off" autocomplete="off" /></label>
          <label class="st-field">${escapeHtml(t("chr_name"))}<input name="name" maxlength="60" value="${escapeHtml(c.name)}" /></label>
          <p class="chr-warn st-small">${escapeHtml(fill("chr_rename_warn", { old: c.code }))}</p>
          <button type="button" class="btn btn-primary btn-block" data-go>${escapeHtml(t("chr_rename_btn"))}</button>
          <p class="form-error" hidden></p>
        </form>`);
        const codeEl = sheet.querySelector("[name=code]");
        const nameEl = sheet.querySelector("[name=name]");
        // a name that was the code follows the code while typing
        let follows = c.name === c.code;
        nameEl.addEventListener("input", () => (follows = false));
        codeEl.addEventListener("input", () => follows && (nameEl.value = codeEl.value));
        armed(sheet.querySelector("[data-go]"), () => fill("chr_rename_confirm", { old: c.code, new: codeEl.value.trim().replace(/\s+/g, " ") }), async () => {
          await api.renameChannel(c.id, { code: codeEl.value, name: nameEl.value });
          done(t("chr_renamed"));
        });
      },
      merge() {
        show(`<form class="st-form" novalidate>
          <h3>${escapeHtml(t("chr_act_merge"))}</h3>
          <label class="st-field">${escapeHtml(t("chr_to_channel"))}<select name="into">${channelOptions()}</select></label>
          ${fromField(backdates)}
          ${reasonField()}
          <p class="st-small chr-preview" aria-live="polite"></p>
          <p class="chr-warn st-small chr-merge-excel" hidden></p>
          <button type="button" class="btn btn-primary btn-block" data-go>${escapeHtml(t("chr_merge_btn"))}</button>
          <p class="form-error" hidden></p>
        </form>`);
        const intoEl = sheet.querySelector("[name=into]");
        const fromEl = sheet.querySelector("[name=from]");
        const preview = () => {
          const b = data.channels.find((x) => x.id === Number(intoEl.value));
          const from = fromEl.value;
          sheet.querySelector(".chr-preview").textContent = b && from
            ? fill("chr_merge_info", { a: dayText(from), n: c.customer_count, old: nameOf(c), new: nameOf(b), b: dayText(dayBefore(from)) })
            : "";
          const ex = sheet.querySelector(".chr-merge-excel");
          ex.hidden = !b;
          ex.textContent = b ? fill("chr_merge_excel", { old: c.code, new: b.code }) : "";
        };
        intoEl.addEventListener("change", preview);
        fromEl.addEventListener("change", preview);
        wireReason();
        armed(sheet.querySelector("[data-go]"), () => {
          const b = data.channels.find((x) => x.id === Number(intoEl.value));
          return fill("chr_merge_confirm", { old: nameOf(c), new: b ? nameOf(b) : "?" });
        }, async () => {
          const out = await api.mergeChannel(c.id, { into_id: Number(intoEl.value) || null, from: fromEl.value, reason: sheet.querySelector("[name=reason]").value });
          done(saidOf(out, t("chr_merged")));
        });
      },
      close() {
        show(`<div class="st-form">
          <h3>${escapeHtml(t("chr_act_close"))}</h3>
          ${c.customer_count ? `<p class="chr-warn st-small">${escapeHtml(fill("chr_close_info", { n: c.customer_count }))}</p>` : ""}
          ${(data.moves ?? []).some((m) => m.state === "pending" && m.to_channel_id === c.id) ? `<p class="chr-warn st-small">${escapeHtml(t("chr_close_planned"))}</p>` : ""}
          <button type="button" class="btn btn-primary btn-block" data-go>${escapeHtml(t("chr_close_btn"))}</button>
          <p class="form-error" hidden></p>
        </div>`);
        armed(sheet.querySelector("[data-go]"), t("chr_close_confirm"), async () => {
          await api.setChannelActive(c.id, false, true);
          done(t("saved"));
        });
      },
      reopen() {
        show(`<div class="st-form">
          <h3>${escapeHtml(t("chr_act_reopen"))}</h3>
          <button type="button" class="btn btn-primary btn-block" data-go>${escapeHtml(t("chr_act_reopen"))}</button>
          <p class="form-error" hidden></p>
        </div>`);
        armed(sheet.querySelector("[data-go]"), null, async () => {
          await api.setChannelActive(c.id, true);
          done(t("saved"));
        });
      },
      remove() {
        show(`<div class="st-form">
          <h3>${escapeHtml(t("chr_act_remove"))}</h3>
          <p class="st-small">${escapeHtml(t("chr_remove_info"))}</p>
          <button type="button" class="btn btn-danger btn-block" data-go>${escapeHtml(t("chr_act_remove"))}</button>
          <p class="form-error" hidden></p>
        </div>`);
        armed(sheet.querySelector("[data-go]"), t("chr_remove_confirm"), async () => {
          await api.removeChannel(c.id);
          done(t("chr_removed"));
        });
      },
    };
    menu();
  }

  // ---- a new channel: code, name (the same route and checks as Settings > Admin > Sales directions) --------------------------------
  function openNew() {
    const overlay = openSheet(`<form class="st-form" novalidate>
      <h2>${escapeHtml(t("chr_new_title"))}</h2>
      <label class="st-field">${escapeHtml(t("chr_code"))}<input name="code" maxlength="40" autocapitalize="off" autocomplete="off" required /></label>
      <label class="st-field">${escapeHtml(t("chr_name"))}<input name="name" maxlength="60" /></label>
      <p class="form-error" hidden></p>
      <div class="sheet-actions"><button type="button" class="btn" data-close>${escapeHtml(t("cancel"))}</button><button type="submit" class="btn btn-primary">${escapeHtml(t("chr_create_btn"))}</button></div>
    </form>`);
    overlay.querySelector(".sheet").classList.add("chr-sheet");
    const form = overlay.querySelector("form");
    const errEl = form.querySelector(".form-error");
    overlay.querySelector("[data-close]").addEventListener("click", () => overlay.remove());
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = form.querySelector("[type=submit]");
      if (btn.disabled) return;
      errEl.hidden = true;
      btn.disabled = true;
      try {
        const name = form.name.value.trim();
        await api.createSalesChannel({ code: form.code.value, ...(name ? { name } : {}) });
        overlay.remove();
        showToast(t("saved"));
        load();
      } catch (err) {
        errEl.textContent = errText(err);
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });
    form.code.focus();
  }

  // ---- "To sort out" (plan D1a): the counts, each group opens its list ---------------------------------------------------------------
  async function loadSortOut() {
    const box = root.querySelector("#chr-sort");
    if (!box) return;
    let s;
    try {
      s = await api.getChannelSortOut();
    } catch {
      box.innerHTML = "";
      return;
    }
    const groups = [["overlaps", "chr_sort_overlaps"], ["clients", "chr_sort_clients"], ["no_channel", "chr_sort_no_channel"], ["excel", "chr_sort_excel"]];
    const total = groups.reduce((n, [k]) => n + (s[k]?.count ?? 0), 0);
    const takes = canReassignCustomers(role);
    const rowHtml = {
      overlaps: (r) => `<li><strong>${escapeHtml(r.channel_name || r.channel)}</strong> <span class="muted">${escapeHtml((r.reps ?? []).map((p) => p.name).join(" + "))} · ${escapeHtml(r.to_date ? fill("st_channel_dates", { a: dayText(r.from_date), b: dayText(r.to_date) }) : fill("st_channel_since", { a: dayText(r.from_date) }))}</span></li>`,
      clients: (r) => `<li><strong>${escapeHtml(r.customer_name || r.erp_customer_id)}</strong> <span class="muted">${escapeHtml(r.rep_name)} · ${escapeHtml(r.to_date ? fill("st_channel_dates", { a: dayText(r.from_date), b: dayText(r.to_date) }) : fill("st_channel_since", { a: dayText(r.from_date) }))}</span></li>`,
      no_channel: (r) => `<li><strong>${escapeHtml(r.name)}</strong> <span class="muted">${escapeHtml(r.sales_channel ? `${r.sales_channel} · ` : "")}${escapeHtml(t(`chr_problem_${r.problem}`))}</span></li>`,
      excel: (r) => `<li><span><strong>${escapeHtml(r.name)}</strong> <span class="muted">${escapeHtml(fill("chr_app_excel", { a: r.app_channel || "—", b: r.excel_channel }))}</span></span>
        ${takes && r.excel_code ? `<button type="button" class="btn btn-sm" data-take="${r.id}">${escapeHtml(fill("chr_take_excel", { code: r.excel_code }))}</button><p class="form-error st-small" hidden></p>` : ""}</li>`,
    };
    box.innerHTML = `<details class="chr-sort"><summary><strong>${escapeHtml(t("chr_sort_title"))}</strong>
        <span class="chr-sort-counts">${total ? groups.filter(([k]) => s[k]?.count).map(([k, label]) => `<span class="chr-pill">${escapeHtml(t(label))}: ${s[k].count}</span>`).join("") : `<span class="muted st-small">${escapeHtml(t("chr_sort_none"))}</span>`}</span></summary>
      ${groups.filter(([k]) => s[k]?.count).map(([k, label]) => `<details class="chr-sort-group"><summary>${escapeHtml(t(label))} (${s[k].count})</summary>
        <ul class="chr-sort-list">${s[k].rows.slice(0, ROW_LIMIT).map(rowHtml[k]).join("")}</ul>
        ${s[k].count > ROW_LIMIT ? `<p class="muted st-small">${escapeHtml(fill("chr_more_rows", { n: s[k].count - ROW_LIMIT }))}</p>` : ""}</details>`).join("")}
    </details>`;
    box.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-take]");
      if (!btn || btn.disabled) return;
      const errEl = btn.nextElementSibling;
      errEl.hidden = true;
      btn.disabled = true;
      try {
        await api.takeExcelChannel(Number(btn.dataset.take));
        btn.outerHTML = `<span class="st-small">✓ ${escapeHtml(t("chr_taken"))}</span>`;
        load();
      } catch (err) {
        btn.disabled = false;
        errEl.textContent = errText(err);
        errEl.hidden = false;
      }
    });
  }

  // ---- "Owner by channel" (plan D1c): how many customers change rep, grouped by rep, and the switch ---------------------------------
  const OWNER_ROWS = 50; // customers listed per rep before "+N more"
  async function loadOwner() {
    const box = root.querySelector("#chr-owner");
    if (!box) return;
    let p;
    try {
      p = await api.getOwnerPreview();
    } catch (err) {
      box.innerHTML = `<p class="form-error">${escapeHtml(errText(err))}</p>`;
      return;
    }
    const who = (id, name) => (id == null ? t("chr_owner_nobody") : name || "?");
    const row = (c) => `<li><strong>${escapeHtml(c.name)}</strong>
      <span class="muted">${escapeHtml(fill("chr_owner_move", { from: who(c.now_id, c.now_name), to: who(c.channel_rep_id, c.channel_rep_name) }))} · ${escapeHtml(c.sales_channel || "—")} · ${escapeHtml(t(`chr_owner_reason_${c.reason}`))}</span></li>`;
    const group = (r) => {
      // grouped as the server counts loses / gains (a director or a paused login counts as "nobody"); older servers: the plain ids
      const from = (c) => ("now_limited_id" in c ? c.now_limited_id : c.now_id) ?? null;
      const to = (c) => ("next_limited_id" in c ? c.next_limited_id : c.channel_rep_id) ?? null;
      const mine = p.customers.filter((c) => from(c) === r.id || to(c) === r.id);
      return `<details class="chr-sort-group"><summary>${escapeHtml(fill("chr_owner_rep", { name: who(r.id, r.name), lose: r.loses, gain: r.gains }))}</summary>
        <ul class="chr-sort-list">${mine.slice(0, OWNER_ROWS).map(row).join("")}</ul>
        ${mine.length > OWNER_ROWS ? `<p class="muted st-small">${escapeHtml(fill("chr_more_rows", { n: mine.length - OWNER_ROWS }))}</p>` : ""}</details>`;
    };
    // switching ON waits for D1c2-D1c4 (the server answers 409 owner_live_not_ready until then); OFF always works
    const blocked = !p.live && p.ready === false;
    const count = p.total ? fill(p.live ? "chr_owner_count_on" : "chr_owner_count", { n: p.total.toLocaleString("en-US") }) : t("chr_owner_none");
    box.innerHTML = `<details class="chr-sort chr-owner"><summary><strong>${escapeHtml(t("chr_owner_title"))}</strong>
        <span class="chr-pill${p.live ? " chr-pill-on" : ""}">${escapeHtml(t(p.live ? "chr_owner_on" : "chr_owner_off"))}</span>
        <span class="st-small">${escapeHtml(count)}</span></summary>
      <p class="st-small chr-owner-hint">${escapeHtml(t(p.live ? "chr_owner_hint_on" : "chr_owner_hint"))}</p>
      ${p.reps.map(group).join("")}
      <div class="chr-actions"><button type="button" class="btn ${p.live ? "chr-danger" : "btn-primary"}" data-owner-switch${blocked ? " disabled" : ""}>${escapeHtml(t(p.live ? "chr_owner_switch_off" : "chr_owner_switch_on"))}</button>
        <p class="form-error" hidden></p></div>
      ${blocked ? `<p class="st-small muted chr-owner-wait" data-owner-wait>${escapeHtml(t("chr_owner_not_ready"))}</p>` : ""}
    </details>`;
    const btn = box.querySelector("[data-owner-switch]");
    const errEl = btn.nextElementSibling;
    btn.addEventListener("click", async () => {
      if (btn.disabled) return;
      errEl.hidden = true;
      if (!btn.dataset.armed) {
        btn.dataset.armed = "1";
        btn.textContent = p.live ? t("chr_owner_confirm_off") : fill("chr_owner_confirm_on", { n: p.total.toLocaleString("en-US") });
        return;
      }
      btn.disabled = true;
      try {
        const out = await api.setOwnerLive(!p.live);
        showToast(t(out.live ? "chr_owner_done_on" : "chr_owner_done_off"));
        await loadOwner();
        box.querySelector(".chr-owner")?.setAttribute("open", "");
      } catch (err) {
        btn.disabled = false;
        errEl.textContent = errText(err);
        errEl.hidden = false;
      }
    });
  }

  await load();
  loadOwner();
  loadSortOut();
}
