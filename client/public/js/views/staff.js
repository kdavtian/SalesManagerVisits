// Staff (owner, 2026-10-23): people, who reports to whom, payroll of a month, the day-by-day calendar of a person, premiums / bonuses / deductions
// and the company rules. Replaces the Excel sheets Tabel, Sales Team and Plan. Pay maths is on the server (server/src/money/payroll.js); this screen shows
// it and lets the right people change it: admin / CEO / accountant manage, a boss marks the days of the people below, everybody sees their own.
import { api } from "../api.js";
import { t, getLang } from "../i18n.js";
import { escapeHtml, showToast, bindAmdInput, parseAmd, formatDayMonth, yerevanToday } from "../util.js";
import { deskSelectChips } from "../deskTable.js";
import { state } from "../state.js";
import { seesAllStaff, staffIsStructureOnly, endsBlockingChannelRow } from "../shared/roles.js";
import { renderTimesheetGrid } from "./staffGrid.js";
import { nf, fill, HY_MONTHS, HY_WEEKDAYS_NARROW, monthTitle, signed, ymdDate, openSheet, STATE_CLASS, LEGEND, markSign, dayClass, stateLabel, DAY_KIND_TEXT, openDaySheet } from "./staffShared.js";

const TABS = ["pay", "people", "tree", "rules"];
const KINDS = ["executive", "director", "rep", "office", "warehouse", "driver"];
// the company's month (Yerevan), not the phone's clock: a phone set to another zone opened the wrong month around midnight
const thisMonth = () => yerevanToday().slice(0, 7);
const shiftMonth = (m, delta) => {
  const [y, mo] = m.split("-").map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

// ---- pay history (plan 1.8) ----
function histValue(k, v) {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return t(v ? "st_yes" : "st_no");
  if (Array.isArray(v)) return v.length ? v.join(", ") : "—";
  if (k.endsWith("_amd")) return nf(v); // money fields of the log: salary, item amount
  if (k === "commission_pct" || k === "min_visit_pct") return `${v}%`;
  if (k === "kind") return t(`st_item_${v}`);
  if (k === "commission_basis") return t(`st_basis_${v}`);
  if (k === "effective_from" && /^\d{4}-\d{2}-\d{2}$/.test(String(v))) return formatDayMonth(ymdDate(v), { year: true }); // a day since step C
  return String(v);
}
const HIST_FIELD_KEY = {
  fixed_salary_amd: "st_fixed_salary", commission_basis: "st_commission_basis", commission_pct: "st_commission_pct", commission_channels: "st_commission_channels", commission_all_channels: "st_commission_all",
  commission_excluded: "st_commission_excluded", visit_based: "st_visit_based", min_visit_pct: "st_min_visit", paid_dayoffs_per_month: "st_dayoffs",
  pay_keys: "st_pay_keys", start_date: "st_start", end_date: "st_end", active: "st_active", user_id: "st_login", position: "st_position",
  effective_from: "st_effective_from", name: "st_name",
};
const histField = (k) => (HIST_FIELD_KEY[k] ? t(HIST_FIELD_KEY[k]) : k);
// a day mark in the history: its kind and note, or "—" (not marked)
const histMark = (m) => (m?.status ? `${t(DAY_KIND_TEXT[m.status]?.[0] ?? m.status)}${m.note ? ` · ${m.note}` : ""}` : "—");
// One rep per channel (owner, 2026-12-22; plan D1a): a 409 one_rep_per_channel lists the periods in the way (taken: row id, name, dates,
// left). Each gets a way out next to it: end it the day before the new start (one tap), or remove it when it only starts on or after that
// day (two taps) -- admin and CEO, through the usual Staff row change (logged in the person's History). Then the first button is tapped again.
const ymdBefore = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const blockDay = (d) => formatDayMonth(ymdDate(d), { year: true });
function blockersHtml(taken, from) {
  const end = ymdBefore(from);
  const may = endsBlockingChannelRow(state.user?.role);
  return `<div class="st-ch-block"><p class="st-small">${escapeHtml(t("st_ch_err_one_rep_per_channel"))}</p>
    ${taken.map((r) => `<div class="st-ch-block-row">
      <span class="st-small"><strong>${escapeHtml(r.name ?? "")}</strong>${r.inactive ? ` <small class="muted">${escapeHtml(t("st_inactive"))}</small>` : ""}
        <small class="muted">${escapeHtml(r.to_date ? fill("st_channel_dates", { a: blockDay(r.from_date), b: blockDay(r.to_date) }) : fill("st_channel_since", { a: blockDay(r.from_date) }))}</small></span>
      ${!may || !r.id ? "" : r.from_date <= end
        ? `<button type="button" class="btn btn-sm" data-block-end="${r.id}" data-to="${end}">${escapeHtml(fill("st_ch_block_end", { a: blockDay(end) }))}</button>`
        : `<button type="button" class="btn btn-sm" data-block-del="${r.id}">${escapeHtml(t("st_ch_block_remove"))}</button>`}
      <p class="form-error st-small" hidden></p>
    </div>`).join("")}
    ${may ? "" : `<p class="muted st-small">${escapeHtml(t("st_ch_block_ask"))}</p>`}</div>`;
}
// the buttons of blockersHtml inside `box`
function wireBlockers(box) {
  box.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-block-end], [data-block-del]");
    if (!btn || btn.disabled) return;
    const errEl = btn.parentElement.querySelector(".form-error");
    errEl.hidden = true;
    if (btn.dataset.blockDel && !btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = t("st_channel_remove_confirm");
      return;
    }
    btn.disabled = true;
    try {
      if (btn.dataset.blockEnd) await api.endStaffAssignment(btn.dataset.blockEnd, btn.dataset.to);
      else await api.removeStaffAssignment(btn.dataset.blockDel);
      btn.outerHTML = `<span class="st-small">✓ ${escapeHtml(t("st_ch_block_done"))}</span>`;
    } catch (err) {
      btn.disabled = false;
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });
}

function historyEntry(e) {
  const when = new Date(e.created_at).toLocaleString(getLang() === "hy" ? "hy-AM" : "en-GB", { timeZone: "Asia/Yerevan", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const b = e.before ?? {};
  const a = e.after ?? {};
  let lines = [];
  if (e.action === "pay_settings_changed" || e.action === "rules_changed" || e.action === "pay_key_linked") {
    lines = Object.keys(a).filter((k) => !["entry_id", "date"].includes(k) && (e.action !== "pay_key_linked" || k === "pay_keys")).map((k) => `${histField(k)}: ${escapeHtml(histValue(k, b[k]))} → <strong>${escapeHtml(histValue(k, a[k]))}</strong>`);
  } else if (e.action === "item_added" || e.action === "item_deleted") {
    const it = e.action === "item_added" ? a : b;
    lines = [`${escapeHtml(histValue("kind", it.kind))} · <strong>${it.kind === "deduction" ? "−" : ""}${escapeHtml(nf(it.amount_amd))}</strong> · ${escapeHtml(it.month ?? "")}${it.note ? ` · ${escapeHtml(it.note)}` : ""}`];
  } else if (e.action === "claim_not_duplicate" || e.action === "claim_duplicate_again") {
    lines = [`${escapeHtml(t("st_claim"))} · <strong>${escapeHtml(nf(a.amount_amd))}</strong>`];
  } else if (e.action === "day_marked") {
    const day = a.day ?? b.day;
    lines = [`${escapeHtml(day ? formatDayMonth(ymdDate(day), { weekday: true, year: true }) : "")}: ${escapeHtml(histMark(e.before))} → <strong>${escapeHtml(histMark(e.after))}</strong>`];
  } else if (["channel_given", "channel_ended", "client_given", "client_ended"].includes(e.action)) {
    const dates = (x) => (x ? `${x.from_date ?? ""} – ${x.to_date ?? "…"}` : "—");
    lines = [`<strong>${escapeHtml((a.channel ?? b.channel ?? a.client_name ?? b.client_name ?? a.client ?? b.client) || "")}</strong> · ${e.action.endsWith("_given") ? escapeHtml(dates(a)) : `${escapeHtml(dates(e.before))} → <strong>${escapeHtml(dates(e.after))}</strong>`}${a.moved_to ? ` · ${escapeHtml(a.moved_to)}` : ""}`];
  } else if (e.action === "person_created" || e.action === "person_deleted") {
    const p = e.action === "person_created" ? a : b;
    lines = [`${histField("fixed_salary_amd")}: <strong>${escapeHtml(histValue("fixed_salary_amd", p.fixed_salary_amd))}</strong>${p.commission_basis && p.commission_basis !== "none" ? ` · ${histField("commission_pct")}: ${escapeHtml(histValue("commission_pct", p.commission_pct))}` : ""}`];
  }
  return `<li class="st-hist-item" data-action="${escapeHtml(e.action)}">
    <div class="st-hist-head"><strong>${escapeHtml(t(`st_hist_a_${e.action}`))}</strong><span class="muted">${escapeHtml(when)}</span></div>
    ${lines.map((l) => `<div class="st-hist-line">${l}</div>`).join("")}
    ${e.reason ? `<div class="st-hist-line muted">${escapeHtml(t("st_reason"))}: ${escapeHtml(e.reason)}</div>` : ""}
    <div class="st-hist-line muted">${escapeHtml(e.actor_name ?? "—")}</div>
  </li>`;
}

function monthBar(month) {
  return `<div class="st-monthbar">
    <button type="button" class="btn st-month-btn" data-month="-1" aria-label="${escapeHtml(t("st_month_prev"))}">‹</button>
    <strong>${escapeHtml(monthTitle(month))}</strong>
    <button type="button" class="btn st-month-btn" data-month="1" aria-label="${escapeHtml(t("st_month_next"))}">›</button>
  </div>`;
}

// The company structure as a tree: names and positions (the server sends nothing else). `clickable` = the ids whose person page this user may open.
function structureTreeHtml(structure, clickable = new Set()) {
  const nodes = structure.people;
  const ids = new Set(nodes.map((p) => p.id));
  const kids = (id) => nodes.filter((p) => p.reports_to === id);
  const roots = nodes.filter((p) => !p.reports_to || !ids.has(p.reports_to));
  const node = (p) => {
    const sub = kids(p.id);
    return `<li>
      <button type="button" class="st-node${p.mine ? " st-node-me" : ""}" ${clickable.has(p.id) ? `data-person="${p.id}"` : ""}>
        <strong>${escapeHtml(p.name)}</strong><span class="muted">${escapeHtml(p.position)}</span>
      </button>${sub.length ? `<ul>${sub.map(node).join("")}</ul>` : ""}
    </li>`;
  };
  const boss = structure.boss;
  const bossLine = `<p class="st-boss">${boss ? `${escapeHtml(t("st_your_boss"))}: <strong>${escapeHtml(boss.name)}</strong> <span class="muted">${escapeHtml(boss.position)}</span>` : escapeHtml(t("st_no_boss"))}</p>`;
  return `${bossLine}<ul class="st-tree">${roots.map(node).join("")}</ul>`;
}

// A person with no Staff card (and so no pay or days of their own) still sees the company structure.
async function renderStructureOnly(root) {
  root.innerHTML = `<div class="st-view"><div class="st-head"><h1>${t("st_title")}</h1></div><div id="st-body"><p class="loading-state" role="status">${t("loading")}</p></div></div>`;
  const body = root.querySelector("#st-body");
  try {
    const structure = await api.getStaffStructure();
    body.innerHTML = structure.people.length ? structureTreeHtml(structure) : `<p class="muted">${t("st_tree_empty")}</p>`;
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

export async function renderStaff(root, navigate, personId = null, query = new URLSearchParams()) {
  const month0 = /^\d{4}-\d{2}$/.test(query.get("month") ?? "") ? query.get("month") : thisMonth();
  root.innerHTML = `<div class="st-view"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  let access;
  try {
    access = await api.getStaffAccess();
  } catch (err) {
    root.innerHTML = `<div class="st-view"><p class="form-error">${escapeHtml(err.message)}</p></div>`;
    return;
  }
  if (!access.has_access) return renderStructureOnly(root);
  if (personId) return renderPerson(root, navigate, personId, month0, access);
  const view = ["list", "grid"].includes(query.get("view")) ? query.get("view") : null;
  return renderMain(root, navigate, month0, access, TABS.includes(query.get("tab")) ? query.get("tab") : staffIsStructureOnly(state.user?.role) ? "tree" : "pay", view);
}

// ---- the list screen: Payroll / People / Structure / Rules ---------------------------------------------------------------------
async function renderMain(root, navigate, month0, access, tab0, view0 = null) {
  // Payroll as a list or as the team grid (owner, 2026-12-02); the choice is remembered on this device
  const readView = () => {
    try {
      return localStorage.getItem("fieldvisits_staff_payview") === "grid" ? "grid" : "list";
    } catch {
      return "list";
    }
  };
  const st = { tab: tab0, month: month0, payView: view0 ?? readView() };
  const tabs = TABS.filter((x) => (x === "people" || x === "rules" ? access.can_manage || (x === "rules" && access.can_set_rules) : true));
  let people = [];
  let payroll = null;

  root.innerHTML = `
    <div class="st-view">
      <div class="st-head"><h1>${t("st_title")}</h1></div>
      <div class="activity-tabs" role="tablist" id="st-tabs"></div>
      <div id="st-body"></div>
    </div>`;
  const body = root.querySelector("#st-body");

  const paintTabs = () => {
    root.querySelector("#st-tabs").innerHTML = tabs
      .map((x) => `<button role="tab" aria-selected="${x === st.tab}" class="activity-tab ${x === st.tab ? "activity-tab-active" : ""}" data-tab="${x}">${t(`st_tab_${x}`)}</button>`)
      .join("");
  };
  root.querySelector("#st-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]");
    if (!b || b.dataset.tab === st.tab) return;
    st.tab = b.dataset.tab;
    paintTabs();
    paint();
  });

  const personLink = (id) => `#/staff/${id}?month=${st.month}`;
  const goPerson = (id) => navigate(personLink(id));

  async function loadPeople() {
    people = (await api.getStaffPeople()).people;
  }

  // -- payroll --
  // List | Grid: the grid is the same people and month as the list, so it lives here and shares the month switcher (a tab of its own would
  // need a second month bar and would split one job, "pay the month", in two places). Shown when there is more than one person to see.
  const viewSwitch = () =>
    people.length > 1
      ? `<div class="segmented st-payview" role="group" aria-label="${escapeHtml(t("st_tab_pay"))}">${["list", "grid"]
          .map((v) => `<button type="button" class="chip${st.payView === v ? " chip-active" : ""}" data-payview="${v}" aria-pressed="${st.payView === v}">${t(`st_view_${v}`)}</button>`)
          .join("")}</div>`
      : "";
  function wireViewSwitch() {
    body.querySelectorAll("[data-payview]").forEach((b) =>
      b.addEventListener("click", () => {
        if (b.dataset.payview === st.payView) return;
        st.payView = b.dataset.payview;
        try {
          localStorage.setItem("fieldvisits_staff_payview", st.payView);
        } catch {
          /* private mode: the choice is simply not remembered */
        }
        paint();
      })
    );
  }
  async function paintGrid() {
    body.innerHTML = `${monthBar(st.month)}${viewSwitch()}<div id="ts-host"></div>`;
    wireMonth();
    wireViewSwitch();
    await renderTimesheetGrid(body.querySelector("#ts-host"), { month: st.month, navigate });
  }
  async function paintPay() {
    if (st.payView === "grid" && people.length > 1) return paintGrid();
    body.innerHTML = `${monthBar(st.month)}${viewSwitch()}<p class="loading-state" role="status">${t("loading")}</p>`;
    wireMonth();
    try {
      payroll = await api.getStaffPayroll(st.month);
    } catch (err) {
      body.insertAdjacentHTML("beforeend", `<p class="form-error">${escapeHtml(err.message)}</p>`);
      return;
    }
    const rows = payroll.rows;
    body.innerHTML = `
      ${monthBar(st.month)}
      ${viewSwitch()}
      ${rows.length > 1 ? `<div class="cf-sum st-sum">
        <div><span class="cf-sum-label">${t("st_total")}</span><strong>${nf(payroll.totals.total)}</strong></div>
        <div><span class="cf-sum-label">${t("st_paid")}</span><strong>${nf(payroll.totals.paid)}</strong></div>
        <div><span class="cf-sum-label">${t("st_balance")}</span><strong class="${payroll.totals.balance > 0 ? "cf-out" : "cf-in"}">${signed(payroll.totals.balance)}</strong></div>
      </div>` : ""}
      ${payroll.totals.unchecked_days ? `<p class="st-unchecked-total"><i class="st-dot st-dot-unchecked"></i>${escapeHtml(fill("st_unchecked_days", { n: payroll.totals.unchecked_days }))}</p>` : ""}
      <div class="st-list">${rows.length ? rows.map(payRow).join("") : `<p class="muted">${t("st_none")}</p>`}</div>
      ${unmatchedHtml(payroll.unmatched ?? [])}`;
    wireMonth();
    wireViewSwitch();
    wireUnmatched(payroll.unmatched ?? []);
    body.querySelectorAll("[data-person]").forEach((el) => el.addEventListener("click", () => goPerson(el.dataset.person)));
  }
  // Salary rows of Cashflow that name nobody (owner, 2026-10-27: a payment to Martin showed in Cashflow, Staff said "nothing paid").
  const unmatchedHtml = (list) =>
    list.length
      ? `<h2 class="section-title">${t("st_unmatched_title")} <span role="button" tabindex="0" class="settings-inline-hint-icon" id="st-unm-hint" aria-expanded="false" aria-controls="st-unm-text" aria-label="${t("more_info")}">!</span></h2>
        <p class="muted" id="st-unm-text" hidden>${t("st_unmatched_hint")}</p>
        <div class="st-list">${list
          .map(
            (u) => `<button type="button" class="st-row" data-unmatched="${u.id}">
              <span class="st-row-main"><strong>${escapeHtml(u.info || "—")}</strong>
                <span class="muted st-row-sub">${escapeHtml([u.date.split("-").reverse().join("-"), u.account].filter(Boolean).join(" · "))}${u.month_from_date ? ` · ${escapeHtml(t("st_unmatched_from_date"))}` : ""}</span></span>
              <span class="st-row-amt"><strong>${nf(u.amount_amd)}</strong></span>
            </button>`
          )
          .join("")}</div>`
      : "";
  function wireUnmatched(list) {
    const hint = body.querySelector("#st-unm-hint");
    hint?.addEventListener("click", () => {
      const open = hint.getAttribute("aria-expanded") === "true";
      hint.setAttribute("aria-expanded", String(!open));
      body.querySelector("#st-unm-text").hidden = open;
    });
    body.querySelectorAll("[data-unmatched]").forEach((el) =>
      el.addEventListener("click", async () => {
        const line = list.find((u) => String(u.id) === el.dataset.unmatched);
        if (!people.length) await loadPeople().catch(() => {});
        const overlay = openSheet(`<h2>${t("st_link_title")}</h2>
          <p class="muted">${escapeHtml(line.info || "")} · ${nf(line.amount_amd)}</p>
          <div class="st-list">${people
            .filter((p) => p.active)
            .map((p) => `<button type="button" class="st-row" data-link="${p.id}"><span class="st-row-main"><strong>${escapeHtml(p.name)}</strong><span class="muted st-row-sub">${escapeHtml(p.position)}</span></span></button>`)
            .join("")}</div>
          <p class="form-error" id="st-link-error" hidden></p>
          <div class="sheet-actions"><button type="button" class="btn" data-close>${t("cancel")}</button></div>`);
        overlay.querySelector("[data-close]").addEventListener("click", () => overlay.remove());
        overlay.querySelectorAll("[data-link]").forEach((b) =>
          b.addEventListener("click", async () => {
            b.disabled = true;
            try {
              await api.linkSalaryPayment(b.dataset.link, line.id);
              overlay.remove();
              showToast(fill("st_linked", { name: people.find((p) => String(p.id) === b.dataset.link)?.name ?? "" }));
              paint();
            } catch (err) {
              const e = overlay.querySelector("#st-link-error");
              e.textContent = err.message;
              e.hidden = false;
              b.disabled = false;
            }
          })
        );
      })
    );
  }
  const payRow = (r) => `
    <button type="button" class="st-row" data-person="${r.id}">
      <span class="st-row-main">
        <strong>${escapeHtml(r.name)}</strong>
        <span class="muted st-row-sub">${escapeHtml(r.position)}${r.active === false ? ` · ${t("st_inactive")}` : ""}${r.working_days ? ` · ${fill("st_days_paid", { n: r.paid_days, w: r.working_days })}` : ""}</span>
        ${r.unchecked_days ? `<span class="st-row-unchecked">${escapeHtml(fill("st_unchecked_days", { n: r.unchecked_days }))}</span>` : ""}
        ${r.visits_unknown ? `<span class="st-row-unchecked">${t("st_visits_unknown_short")}</span>` : ""}
        ${r.commission?.no_channels ? `<span class="st-row-unchecked">${t("st_needs_channels_short")}</span>` : ""}
      </span>
      <span class="st-row-amt">
        <strong>${nf(r.total)}</strong>
        <small class="muted">${t("st_paid")} ${nf(r.paid)}</small>
        <small class="${r.balance > 0 ? "cf-out" : "cf-in"}">${t("st_balance")} ${signed(r.balance)}</small>
      </span>
    </button>`;
  function wireMonth() {
    body.querySelectorAll("[data-month]").forEach((b) =>
      b.addEventListener("click", () => {
        st.month = shiftMonth(st.month, Number(b.dataset.month));
        paint();
      })
    );
  }

  // -- people --
  function paintPeople() {
    const byId = new Map(people.map((p) => [p.id, p]));
    body.innerHTML = `
      <div id="st-ch-check"></div>
      <button type="button" class="btn btn-primary btn-block desk-inline" id="st-add">${t("st_add_person")}</button>
      <div class="st-list">${people.length ? people
        .map(
          (p) => `<button type="button" class="st-row ${p.active ? "" : "st-row-off"}" data-edit="${p.id}">
            <span class="st-row-main"><strong>${escapeHtml(p.name)}</strong>
              <span class="muted st-row-sub">${escapeHtml(p.position)} · ${t(`st_kind_${p.kind}`)}${p.reports_to ? ` → ${escapeHtml(byId.get(p.reports_to)?.name ?? "")}` : ""}${p.active ? "" : ` · ${t("st_inactive")}`}</span></span>
            <span class="st-row-amt"><strong>${nf(p.fixed_salary_amd)}</strong></span>
          </button>`
        )
        .join("") : `<p class="muted">${t("st_none")}</p>`}</div>`;
    body.querySelector("#st-add").addEventListener("click", () => openPersonSheet(null));
    paintChannelCheck(body.querySelector("#st-ch-check"));
    body.querySelectorAll("[data-edit]").forEach((el) => el.addEventListener("click", () => openPersonSheet(people.find((p) => String(p.id) === el.dataset.edit))));
  }

  // -- structure: the tree (admin > CEO > sales director > reps; warehouse; driver ...) --
  async function paintTree() {
    // Admin, CEO and the accountant see the full tree with every person's page. Everybody else sees the whole company's structure and who
    // their boss is -- names and positions only (owner, 2026-11-03) -- and opens the pages of the people in their own scope.
    if (!seesAllStaff(state.user?.role)) {
      try {
        const structure = await api.getStaffStructure();
        const own = new Set(people.map((p) => p.id));
        body.innerHTML = structure.people.length ? structureTreeHtml(structure, staffIsStructureOnly(state.user?.role) ? new Set() : own) : `<p class="muted">${t("st_tree_empty")}</p>`;
        body.querySelectorAll("[data-person]").forEach((el) => el.addEventListener("click", () => goPerson(el.dataset.person)));
      } catch (err) {
        body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      }
      return;
    }
    const nodes = people;
    if (!nodes.length) {
      body.innerHTML = `<p class="muted">${t("st_tree_empty")}</p>`;
      return;
    }
    const ids = new Set(nodes.map((p) => p.id));
    const kids = (id) => nodes.filter((p) => p.reports_to === id);
    // the roots: nobody above, or the boss is not visible to this user
    const roots = nodes.filter((p) => !p.reports_to || !ids.has(p.reports_to));
    const node = (p) => {
      const sub = kids(p.id);
      return `<li>
        <button type="button" class="st-node ${p.active ? "" : "st-row-off"}" data-person="${p.id}">
          <strong>${escapeHtml(p.name)}</strong><span class="muted">${escapeHtml(p.position)}</span>
        </button>${sub.length ? `<ul>${sub.map(node).join("")}</ul>` : ""}
      </li>`;
    };
    body.innerHTML = `<ul class="st-tree">${roots.map(node).join("")}</ul>`;
    body.querySelectorAll("[data-person]").forEach((el) => el.addEventListener("click", () => goPerson(el.dataset.person)));
  }

  // -- rules --
  async function paintRules() {
    body.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    const s = await api.getStaffSettings();
    body.innerHTML = `
      <h2 class="section-title">${t("st_rules_title")} <span role="button" tabindex="0" class="settings-inline-hint-icon" id="st-rule-hint" aria-expanded="false" aria-controls="st-rule-text" aria-label="${t("more_info")}">!</span></h2>
      <p class="muted" id="st-rule-text" hidden>${t("st_min_visit_rule_hint")}</p>
      <label class="st-field">${t("st_min_visit_rule")}
        <input type="number" id="st-min-visit" min="1" max="100" step="1" inputmode="numeric" value="${s.min_visit_pct}" ${s.can_edit ? "" : "disabled"} /></label>
      ${s.can_edit ? `<button type="button" class="btn btn-primary btn-block" id="st-rule-save">${t("save")}</button>` : ""}
      <p class="form-error" id="st-rule-error" hidden></p>`;
    const hint = body.querySelector("#st-rule-hint");
    const text = body.querySelector("#st-rule-text");
    const toggle = () => {
      const open = hint.getAttribute("aria-expanded") === "true";
      hint.setAttribute("aria-expanded", String(!open));
      text.hidden = open;
    };
    hint.addEventListener("click", toggle);
    hint.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()));
    body.querySelector("#st-rule-save")?.addEventListener("click", async () => {
      const err = body.querySelector("#st-rule-error");
      err.hidden = true;
      try {
        await api.saveStaffSettings({ min_visit_pct: Number(body.querySelector("#st-min-visit").value) });
        showToast(t("st_saved"));
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
      }
    });
  }

  // -- one place says whose a channel is (roadmap point 5): until it is finished once, a card on People leads to the check --
  async function paintChannelCheck(el) {
    let check;
    try {
      check = await api.getChannelCheck();
    } catch {
      return; // the card is a pointer, never a blocker
    }
    if (check.lead || !el.isConnected) return;
    const n = check.channels.length + check.logins.length;
    el.innerHTML = `<button type="button" class="st-chk-card" id="st-chk-open">
        <strong>${t("st_chk_title")}</strong>
        <span class="muted st-small">${escapeHtml(n ? fill("st_chk_card_n", { n }) : t("st_chk_card_none"))}</span>
      </button>`;
    el.querySelector("#st-chk-open").addEventListener("click", () => openChannelCheck(check));
  }

  function openChannelCheck(check) {
    const who = (x) => (x ? escapeHtml(x.name) : `<span class="muted">${t("st_chk_nobody")}</span>`);
    const today = yerevanToday();
    const overlay = openSheet(`
      <h2>${t("st_chk_title")}</h2>
      <p class="muted st-small">${t("st_chk_intro")}</p>
      <div id="st-chk-list" class="st-chk-list">
        ${check.channels.map((c) => `<div class="st-chk-row" data-chk="${c.id}">
            <div class="st-chk-name"><strong>${escapeHtml(c.code)}</strong>${c.name && c.name !== c.code ? ` <small class="muted">${escapeHtml(c.name)}</small>` : ""}</div>
            <div class="st-chk-sides"><span>${t("st_chk_admin")}: ${who(c.admin)}</span><span>${t("st_chk_staff")}: <strong>${who(c.staff)}</strong></span></div>
            ${c.admin && c.admin_holds ? `<p class="muted st-small">${escapeHtml(fill("st_chk_admin_holds", { who: c.admin.name, top: c.staff?.name ?? "" }))}</p>`
              : c.admin && c.admin_staff_id ? `<div class="st-chk-acts"><label class="st-small">${t("st_chk_from")}<input type="date" class="st-chk-from" value="${today}" min="${today}" /></label>
              <button type="button" class="btn btn-sm" data-admin-right="${c.id}" data-staff="${c.admin_staff_id}" data-replace="${c.staff?.staff_id ?? 0}" data-code="${escapeHtml(c.code)}">${escapeHtml(fill("st_chk_admin_right", { who: c.admin.name }))}</button></div>`
              : c.admin ? `<p class="muted st-small">${escapeHtml(fill("st_chk_no_person", { who: c.admin.name }))}</p>` : ""}
          </div>`).join("")}
        ${check.logins.map((u) => `<div class="st-chk-row">
            <div class="st-chk-name"><strong>${escapeHtml(u.name)}</strong> <small class="muted">${t("sales_channel")}</small></div>
            <div class="st-chk-sides"><span>${t("st_chk_admin")}: ${u.position ? escapeHtml(u.position) : `<span class="muted">${t("st_chk_nobody")}</span>`}</span><span>${t("st_chk_staff")}: <strong>${escapeHtml(u.becomes)}</strong></span></div>
          </div>`).join("")}
        ${check.channels.length || check.logins.length ? "" : `<p class="st-small">${t("st_chk_all_agree")}</p>`}
      </div>
      <p class="form-error" id="st-chk-error" hidden></p>
      <p class="muted st-small">${t(check.can_finish ? "st_chk_finish_hint" : "st_chk_admin_finishes")}</p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="st-chk-close">${t("cancel")}</button>
        ${check.can_finish ? `<button type="button" class="btn btn-primary" id="st-chk-finish">${t("st_chk_finish")}</button>` : ""}
      </div>`);
    const errEl = overlay.querySelector("#st-chk-error");
    // one rep per channel (owner, 2026-12-22): said in the person's language, next to the buttons
    const fail = (err) => ((errEl.textContent = err.body?.code === "one_rep_per_channel" ? t("st_ch_err_one_rep_per_channel") : err.message), (errEl.hidden = false));
    overlay.querySelector("#st-chk-close").addEventListener("click", () => overlay.remove());
    // the Admin owner is right: the channel is given to that person in Staff from the day chosen, today or later (the person Staff names loses it then)
    overlay.querySelectorAll("[data-admin-right]").forEach((b) =>
      b.addEventListener("click", async () => {
        errEl.hidden = true;
        b.disabled = true;
        try {
          const from = b.closest(".st-chk-row").querySelector(".st-chk-from").value;
          // only the person Staff names loses it; a manager who shares it keeps theirs
          await api.giveStaffChannel(Number(b.dataset.staff), { channel_code: b.dataset.code, from_date: from < today ? today : from, mode: "move", replace_staff_id: Number(b.dataset.replace) });
          const row = b.closest(".st-chk-row");
          row.querySelector(".st-chk-acts").innerHTML = `<p class="st-small">✓ ${escapeHtml(t("st_chk_done"))}</p>`;
          row.querySelector(".st-ch-block-box")?.remove(); // the way out was taken: nothing left in the way
        } catch (err) {
          b.disabled = false;
          const row = b.closest(".st-chk-row");
          let box = row.querySelector(".st-ch-block-box");
          // one rep per channel: the periods in the way, each with its way out, under this channel; then "... is right" again
          if (err.body?.code === "one_rep_per_channel" && err.body.taken?.length) {
            if (!box) {
              box = document.createElement("div");
              box.className = "st-ch-block-box";
              row.append(box);
              wireBlockers(box);
            }
            const from = row.querySelector(".st-chk-from").value;
            box.innerHTML = blockersHtml(err.body.taken, from < today ? today : from);
          } else fail(err);
        }
      })
    );
    // finished: a second tap confirms (from now on every place reads the Staff list)
    const finish = overlay.querySelector("#st-chk-finish");
    finish?.addEventListener("click", async () => {
      if (!finish.dataset.sure) {
        finish.dataset.sure = "1";
        finish.textContent = t("st_chk_finish_sure");
        return;
      }
      finish.disabled = true;
      try {
        await api.finishChannelCheck();
        overlay.remove();
        showToast(t("st_chk_finished"));
        paint();
      } catch (err) {
        finish.disabled = false;
        fail(err);
      }
    });
  }

  // -- add / edit a person --
  async function openPersonSheet(p) {
    const candidates = access.can_manage ? await api.getStaffCandidates().catch(() => []) : [];
    const loginOptions = [...(p?.user ? [{ id: p.user.id, name: p.user.name }] : []), ...candidates.filter((c) => c.id !== p?.user_id)];
    const bosses = people.filter((x) => x.id !== p?.id);
    const v = p ?? { name: "", position: "", pay_keys: [], kind: "rep", user_id: null, reports_to: null, channel: "", fixed_salary_amd: 0, visit_based: false, min_visit_pct: null, paid_dayoffs_per_month: 0, commission_basis: "none", commission_pct: 0, commission_channels: null, commission_all_channels: false, commission_excluded: [], start_date: "", end_date: "", active: true, birth_day: null, birth_month: null };
    const opt = (value, label, sel) => `<option value="${value}" ${sel ? "selected" : ""}>${escapeHtml(label)}</option>`;
    const overlay = openSheet(`
      <h2>${p ? t("st_edit_person") : t("st_add_person")}</h2>
      <form id="st-form" class="st-form">
        <label>${t("st_name")}<input name="name" required value="${escapeHtml(v.name)}" ${v.user_id ? "readonly" : ""} /></label>
        <p class="muted st-small" id="st-name-hint" ${v.user_id ? "" : "hidden"}>${t("st_name_from_login")}</p>
        <label>${t("st_position")}<input name="position" required value="${escapeHtml(v.position)}" /></label>
        <p class="muted st-small">${t("st_position_hint")}</p>
        <label>${t("st_pay_keys")}<input name="pay_keys" value="${escapeHtml((v.pay_keys ?? []).join(", "))}" /></label>
        <label>${t("st_kind")}<select name="kind">${KINDS.map((k) => opt(k, t(`st_kind_${k}`), k === v.kind)).join("")}</select></label>
        <label>${t("st_login")}<select name="user_id">${opt("", t("st_login_none"), !v.user_id)}${loginOptions.map((u) => opt(u.id, u.name, u.id === v.user_id)).join("")}</select></label>
        <label>${t("st_reports_to")}<select name="reports_to">${opt("", t("st_reports_none"), !v.reports_to)}${bosses.map((b) => opt(b.id, `${b.name} · ${b.position}`, b.id === v.reports_to)).join("")}</select></label>
        <fieldset class="st-rule-card">
          <legend>${t("st_rule_title")}</legend>
          <label>${t("st_fixed_salary")}<input name="fixed_salary_amd" inputmode="numeric" value="${v.fixed_salary_amd ? nf(v.fixed_salary_amd) : ""}" /></label>
          <label>${t("st_commission_basis")}<select name="commission_basis">${["none", "collected", "sales"].map((k) => opt(k, t(`st_basis_${k}`), k === v.commission_basis)).join("")}</select></label>
          <label>${t("st_commission_pct")}<input name="commission_pct" type="number" min="0" max="100" step="0.1" inputmode="decimal" value="${v.commission_pct ?? 0}" /></label>
          <label class="checkbox-row"><input type="checkbox" name="visit_based" ${v.visit_based ? "checked" : ""} /> ${t("st_visit_based")}</label>
          <label>${t("st_min_visit")}<input name="min_visit_pct" type="number" min="1" max="100" inputmode="numeric" value="${v.min_visit_pct ?? ""}" /></label>
          <label>${t("st_dayoffs")}<input name="paid_dayoffs_per_month" type="number" min="0" max="31" inputmode="numeric" value="${v.paid_dayoffs_per_month ?? 0}" /></label>
          ${p ? `<label>${t("st_rule_from")}<input name="from_date" type="date" required value="${thisMonth()}-01" /></label>
          <p class="st-small st-row-unchecked" id="st-rule-past" hidden></p>
          <p class="muted st-small" id="st-rule-later" hidden></p>` : ""}
        </fieldset>
        <label class="checkbox-row" id="st-all-ch-row"><input type="checkbox" name="commission_all_channels" ${v.commission_all_channels ? "checked" : ""} /> ${t("st_commission_all")}</label>
        <div id="st-ch-row" class="st-ch-block">
          <strong class="st-small">${t("st_channels_title")}</strong>
          ${p ? `<div id="st-ch-list"></div>
          <div class="st-ch-add">
            <select id="st-ch-code" aria-label="${escapeHtml(t("st_channel_pick"))}"><option value="">${t("st_channel_pick")}</option></select>
            <label class="st-ch-from">${t("st_channel_from")}<input id="st-ch-from" type="date" value="${yerevanToday()}" /></label>
            <button type="button" class="btn" id="st-ch-give">${t("st_channel_add")}</button>
          </div>
          <label class="st-cl-search">${t("st_client_add")}<input id="st-cl-q" type="search" autocomplete="off" placeholder="${escapeHtml(t("st_client_search"))}" /></label>
          <div id="st-cl-found" class="st-cl-found" hidden></div>
          <div id="st-ch-taken" class="st-ch-taken" hidden></div>
          <p class="form-error" id="st-ch-error" hidden></p>` : `<p class="muted st-small">${t("st_channels_after_save")}</p>`}
        </div>
        <label>${t("st_commission_excluded")}<input name="commission_excluded" value="${escapeHtml((v.commission_excluded ?? []).join(", "))}" /></label>
        <label>${t("st_birthday")}<span class="st-birthday"><input name="birth_day" type="number" min="1" max="31" inputmode="numeric" placeholder="${t("st_birth_day")}" value="${v.birth_day ?? ""}" /><select name="birth_month"><option value="">${t("st_birth_month")}</option>${Array.from({ length: 12 }, (_, i) => opt(i + 1, getLang() === "hy" ? HY_MONTHS[i] : new Intl.DateTimeFormat("en", { month: "long" }).format(new Date(2000, i, 1)), v.birth_month === i + 1)).join("")}</select></span></label>
        <p class="muted st-small">${t("st_birthday_hint")}</p>
        <label>${t("st_start")}<input name="start_date" type="date" value="${v.start_date ?? ""}" /></label>
        <label>${t("st_end")}<input name="end_date" type="date" value="${v.end_date ?? ""}" /></label>
        <label class="checkbox-row"><input type="checkbox" name="active" ${v.active ? "checked" : ""} /> ${t("st_active")}</label>
        ${p ? `<label>${t("st_change_reason")}<input name="reason" maxlength="300" /></label>` : ""}
        <p class="form-error" id="st-form-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="st-cancel">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary">${t("save")}</button>
        </div>
        ${p ? `<button type="button" class="btn btn-block btn-danger" id="st-del">${t("st_delete")}</button>` : ""}
      </form>`);
    bindAmdInput(overlay.querySelector('[name="fixed_salary_amd"]'));
    deskSelectChips(overlay); // desktop: dropdown chips instead of window-wide selects (roadmap step 9)
    overlay.querySelector("#st-cancel").addEventListener("click", () => overlay.remove());
    const errEl = overlay.querySelector("#st-form-error");
    const showError = (m) => ((errEl.textContent = m), (errEl.hidden = false));
    let armed = false;
    overlay.querySelector("#st-del")?.addEventListener("click", async (e) => {
      if (!armed) {
        armed = true;
        e.target.textContent = t("st_delete_confirm");
        return;
      }
      try {
        await api.deleteStaffPerson(p.id);
        overlay.remove();
        await loadPeople();
        paint();
      } catch (err) {
        showError(err.message);
      }
    });
    // the directions matter only with a percentage; "all" replaces the list
    const form = overlay.querySelector("#st-form");
    // a person with a login carries the login's name (typed once, in Admin)
    form.elements.user_id.addEventListener("change", (e) => {
      const linked = e.target.value !== "";
      form.elements.name.readOnly = linked;
      overlay.querySelector("#st-name-hint").hidden = !linked;
      if (linked) form.elements.name.value = e.target.selectedOptions[0].textContent;
    });
    const paintChannels = () => {
      const none = form.elements.commission_basis.value === "none";
      const all = form.elements.commission_all_channels.checked;
      overlay.querySelector("#st-all-ch-row").hidden = none;
      overlay.querySelector("#st-ch-row").hidden = none || all;
      form.elements.commission_excluded.closest("label").hidden = none;
    };
    // the person's directions: each with its dates, ended or removed in place; a new one is saved at once (not with the form)
    if (p) {
      const listEl = overlay.querySelector("#st-ch-list");
      const chErr = overlay.querySelector("#st-ch-error");
      const takenEl = overlay.querySelector("#st-ch-taken");
      const codeEl = overlay.querySelector("#st-ch-code");
      const fromEl = overlay.querySelector("#st-ch-from");
      const day = (d) => formatDayMonth(ymdDate(d), { year: true });
      const fail = (err) => ((chErr.textContent = err.body?.code && t(`st_ch_err_${err.body.code}`) !== `st_ch_err_${err.body.code}` ? t(`st_ch_err_${err.body.code}`) : err.message), (chErr.hidden = false));
      const paintRows = async () => {
        const rows = (await api.getStaffAssignments(p.id)).rows;
        listEl.innerHTML = rows.length
          ? rows.map((a) => `<div class="st-ch-item" data-id="${a.id}">
              <span><strong>${escapeHtml(a.channel_code ?? a.customer_name ?? a.erp_customer_id)}</strong>${a.channel_code ? "" : ` <small class="muted">${escapeHtml(t("st_client"))}</small>`} <small class="muted">${escapeHtml(a.to_date ? fill("st_channel_dates", { a: day(a.from_date), b: day(a.to_date) }) : fill("st_channel_since", { a: day(a.from_date) }))}</small></span>
              <span class="st-ch-acts">
                ${a.to_date ? "" : `<button type="button" class="btn btn-sm" data-ch-end="${a.id}" data-from="${a.from_date}">${t("st_channel_end")}</button>`}
                <button type="button" class="btn btn-sm st-ch-del" data-ch-del="${a.id}" aria-label="${escapeHtml(t("st_channel_remove"))}">×</button>
              </span>
            </div>`).join("")
          : `<p class="st-row-unchecked st-small">${t("st_channels_none")}</p>`;
      };
      // loaded beside the form, never before it: the form's own buttons must work at once, and a failed load only says so here
      paintRows().catch(fail);
      api.listSalesChannels()
        .then((channels) => codeEl.insertAdjacentHTML("beforeend", channels.filter((c) => c.active !== false).map((c) => opt(c.code, c.name && c.name !== c.code ? `${c.code} · ${c.name}` : c.code, false)).join("")))
        .catch(fail);
      let giving = false; // a second tap while the first is on its way
      // what is being given: a direction ({ channel_code }) or one client ({ erp_customer_id }), and how it reads in the question
      let what = null;
      const give = async (mode) => {
        chErr.hidden = true;
        if (!what || !fromEl.value || giving) return;
        giving = true;
        const cur = what; // what THIS request gives, whatever is tapped meanwhile
        try {
          await api.giveStaffChannel(p.id, { ...cur.key, from_date: fromEl.value, mode });
          takenEl.hidden = true;
          codeEl.value = "";
          await paintRows();
        } catch (err) {
          if (err.body?.code === "one_rep_per_channel" && err.body.taken?.length) {
            // the periods in the way, each with its way out; then "Add" again
            takenEl.innerHTML = blockersHtml(err.body.taken, fromEl.value);
            takenEl.hidden = false;
            return;
          }
          if (err.body?.code !== "taken") {
            fail(err);
            return;
          }
          // somebody else has it then: move it (theirs ends the day before); a single client may also be counted for both. A channel never:
          // one rep per channel per period (owner, 2026-12-22), said next to the button.
          // (a client nobody has by name, counted for the people of its direction: said by name, one answer)
          const who = [...new Set(err.body.taken.map((x) => x.name))].join(", ");
          const channel = Boolean(cur.key.channel_code);
          what = cur;
          takenEl.innerHTML = `<p class="st-small">${escapeHtml(fill(err.body.through ? "st_client_through" : "st_channel_taken", { who, ch: cur.label, a: day(fromEl.value) }))}</p>
            <div class="st-ch-acts"><button type="button" class="btn btn-primary btn-sm" data-ch-mode="move">${escapeHtml(fill(err.body.through ? "st_client_through_ok" : "st_channel_move", { a: day(fromEl.value) }))}</button>
            ${err.body.through || channel ? "" : `<button type="button" class="btn btn-sm" data-ch-mode="share">${t("st_channel_share")}</button>`}</div>
            ${channel ? `<p class="muted st-small">${escapeHtml(t("st_channel_one_rep"))}</p>` : ""}`;
          takenEl.hidden = false;
        } finally {
          giving = false;
        }
      };
      // a new thing to give: never while another one is on its way, and an earlier question is not about it
      const start = (next) => {
        if (giving) return;
        what = next;
        takenEl.hidden = true;
        give();
      };
      overlay.querySelector("#st-ch-give").addEventListener("click", () => {
        if (!codeEl.value) return;
        start({ key: { channel_code: codeEl.value }, label: codeEl.value });
      });
      // one client: typed, found, tapped -- given from the same "from" day
      const qEl = overlay.querySelector("#st-cl-q");
      const foundEl = overlay.querySelector("#st-cl-found");
      let asked = 0;
      let timer = null;
      qEl.addEventListener("input", () => {
        clearTimeout(timer);
        const text = qEl.value.trim();
        if (text.length < 2) {
          asked++; // an answer still on its way is not wanted any more
          foundEl.hidden = true;
          return;
        }
        timer = setTimeout(async () => {
          const mine = ++asked;
          try {
            const list = (await api.listCustomers({ search: text, limit: 8, only_erp: 1 })).filter((c) => c.erp_customer_id);
            if (mine !== asked) return; // an older answer arriving late
            foundEl.innerHTML = list.length
              ? list.map((c) => `<button type="button" class="st-cl-hit" data-cl="${escapeHtml(c.erp_customer_id)}" data-name="${escapeHtml(c.name)}">${escapeHtml(c.name)}${c.sales_channel ? ` <small class="muted">${escapeHtml(c.sales_channel)}</small>` : ""}</button>`).join("")
              : `<p class="muted st-small">${t("st_client_none")}</p>`;
            foundEl.hidden = false;
          } catch (err) {
            fail(err);
          }
        }, 250);
      });
      foundEl.addEventListener("click", (e) => {
        const hit = e.target.closest("[data-cl]");
        if (!hit) return;
        if (giving) return;
        asked++;
        clearTimeout(timer);
        foundEl.hidden = true;
        qEl.value = "";
        start({ key: { erp_customer_id: hit.dataset.cl }, label: hit.dataset.name });
      });
      takenEl.addEventListener("click", (e) => e.target.dataset.chMode && give(e.target.dataset.chMode));
      wireBlockers(takenEl);
      const hideTaken = () => (takenEl.hidden = true); // another direction or day is another question
      codeEl.addEventListener("change", hideTaken);
      fromEl.addEventListener("change", hideTaken);
      listEl.addEventListener("click", async (e) => {
        const btn = e.target.closest("[data-ch-end], [data-ch-del], [data-ch-end-ok]");
        if (!btn) return;
        chErr.hidden = true;
        try {
          if (btn.dataset.chEnd) {
            // the last day: asked in place, today by default
            const today = yerevanToday();
            btn.outerHTML = `<input type="date" class="st-ch-to" aria-label="${escapeHtml(t("st_channel_last_day"))}" value="${today < btn.dataset.from ? btn.dataset.from : today}" min="${btn.dataset.from}" /><button type="button" class="btn btn-primary btn-sm" data-ch-end-ok="${btn.dataset.chEnd}">${t("st_channel_end_ok")}</button>`;
            return;
          }
          if (btn.dataset.chEndOk) await api.endStaffAssignment(btn.dataset.chEndOk, btn.previousElementSibling.value);
          else if (!btn.dataset.armed) {
            // removing is for a mistake (the days it covered stop counting): a second tap
            btn.dataset.armed = "1";
            btn.textContent = t("st_channel_remove_confirm");
            return;
          } else await api.removeStaffAssignment(btn.dataset.chDel);
          await paintRows();
        } catch (err) {
          fail(err);
        }
      });
    }
    form.elements.commission_basis.addEventListener("change", paintChannels);
    form.elements.commission_all_channels.addEventListener("change", paintChannels);
    paintChannels();
    // owner, 2026-12-09: any from date; before the 1st of last month the months already paid change, so it says so first
    const fromEl = form.elements.from_date;
    const paintFrom = () => {
      const d = fromEl?.value ?? "";
      const past = overlay.querySelector("#st-rule-past");
      const later = overlay.querySelector("#st-rule-later");
      if (!past) return;
      const early = !!d && d < `${shiftMonth(thisMonth(), -1)}-01`;
      past.hidden = !early;
      if (early) past.textContent = fill("st_rule_past_warn", { d: formatDayMonth(ymdDate(d), { year: true }) });
      later.hidden = !(d && d > yerevanToday());
      if (!later.hidden) later.textContent = fill("st_rule_later", { d: formatDayMonth(ymdDate(d)) });
    };
    fromEl?.addEventListener("input", paintFrom);
    paintFrom();
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const num = (k) => (f.get(k) === "" ? null : Number(f.get(k)));
      const data = {
        name: f.get("name"),
        position: f.get("position"),
        pay_keys: f.get("pay_keys"),
        kind: f.get("kind"),
        user_id: num("user_id"),
        reports_to: num("reports_to"),
        fixed_salary_amd: parseAmd(f.get("fixed_salary_amd")) || 0,
        visit_based: f.get("visit_based") === "on",
        min_visit_pct: num("min_visit_pct"),
        paid_dayoffs_per_month: Number(f.get("paid_dayoffs_per_month")) || 0,
        commission_basis: f.get("commission_basis"),
        commission_pct: Number(f.get("commission_pct")) || 0,
        commission_all_channels: f.get("commission_all_channels") === "on",
        commission_excluded: f.get("commission_excluded"),
        birth_day: num("birth_day"),
        birth_month: num("birth_month"),
        start_date: f.get("start_date") || null,
        end_date: f.get("end_date") || null,
        active: f.get("active") === "on",
        // why pay changed: kept in the person's History (plan 1.8); ignored when nothing pay-related changes
        reason: f.get("reason") || undefined,
      };
      // a change of the pay rule starts on the card's day (step C point 11); sent only when a rule field changed
      const ruleChanged = p && (data.fixed_salary_amd !== Number(p.fixed_salary_amd) || data.commission_pct !== Number(p.commission_pct) || data.commission_basis !== p.commission_basis
        || data.visit_based !== !!p.visit_based || data.min_visit_pct !== (p.min_visit_pct ?? null) || data.paid_dayoffs_per_month !== Number(p.paid_dayoffs_per_month || 0));
      if (ruleChanged) data.from_date = f.get("from_date");
      const btn = e.target.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        let made = null;
        if (p) await api.updateStaffPerson(p.id, data);
        else made = (await api.createStaffPerson(data)).id;
        overlay.remove();
        showToast(t("st_saved"));
        await loadPeople();
        paint();
        // a new person paid a % of chosen directions: the form opens again, where the directions are picked
        if (made && data.commission_basis !== "none" && !data.commission_all_channels) openPersonSheet(people.find((x) => x.id === made));
      } catch (err) {
        showError(err.body?.code === "needs_channels" ? t("st_needs_channels") : err.message);
        btn.disabled = false;
      }
    });
  }

  async function paint() {
    if (!people.length) {
      try {
        await loadPeople();
      } catch (err) {
        // Payroll works without the list (it only decides whether List | Grid is offered); People / Structure / Rules show the error
        if (st.tab !== "pay") {
          body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
          return;
        }
      }
    }
    if (st.tab === "pay") return paintPay();
    if (st.tab === "people") return paintPeople();
    if (st.tab === "tree") return paintTree();
    if (st.tab === "rules") return paintRules();
  }

  try {
    await loadPeople();
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }
  // An empty company: start where the first person is added.
  if (!people.length && tabs.includes("people") && st.tab === "pay") st.tab = "people";
  paintTabs();
  paint();
}

async function renderPerson(root, navigate, id, month0, access) {
  let month = month0;
  root.innerHTML = `<div class="st-view"><p class="loading-state" role="status">${t("loading")}</p></div>`;

  async function paint() {
    let d;
    try {
      d = await api.getStaffPay(id, month);
    } catch (err) {
      root.innerHTML = `<div class="st-view"><button type="button" class="btn" id="st-back">‹</button><p class="form-error">${escapeHtml(err.message)}</p></div>`;
      root.querySelector("#st-back").addEventListener("click", () => navigate("#/staff"));
      return;
    }
    const p = d.person;
    // the % of THIS month's rule (a month before a change keeps its own), not only today's
    const cb = d.commission.basis ?? p.commission_basis;
    const earns = cb !== "none" || d.commission.segments?.length > 0;
    const span = (a, b) => `${formatDayMonth(ymdDate(a))}–${formatDayMonth(ymdDate(b))}`;
    const ruleText = (r) => [nf(r.fixed_salary_amd), r.commission_basis !== "none" ? `${r.commission_pct}% · ${t(`st_basis_${r.commission_basis}`)}` : null, r.visit_based ? t("st_rule_visits") : null, r.paid_dayoffs_per_month ? fill("st_rule_dayoffs", { n: r.paid_dayoffs_per_month }) : null].filter(Boolean).join(" · ");
    // a small "show the lines" button under a number: what it is made of opens in place
    const more = (id, label) => `<button type="button" class="st-more" data-more="${id}" aria-expanded="false" aria-controls="${id}">${escapeHtml(label)}<span aria-hidden="true"> ▾</span></button>`;
    // how the money left: a cash desk, a bank account or a card; any other account is named by its own name only
    const payType = (l) => (["cash", "bank", "card"].includes(l.account_kind) ? t(`st_pay_${l.account_kind}`) : "");
    const line = (label, value, cls = "") => `<div class="st-line ${cls}"><span>${label}</span><strong>${value}</strong></div>`;
    const lead = (new Date(`${month}-01T00:00:00Z`).getUTCDay() + 6) % 7; // Monday first
    const cells = [...Array(lead).fill(`<span class="st-day st-day-blank"></span>`), ...d.days.map(dayCell)];
    root.innerHTML = `
      <div class="st-view">
        <div class="st-head"><button type="button" class="btn st-back" id="st-back" aria-label="${escapeHtml(t("back"))}">‹</button>
          <div><h1>${escapeHtml(p.name)}</h1><span class="muted">${escapeHtml(p.position)}</span></div></div>
        ${monthBar(month)}
        <div class="st-card">
          ${line(t("st_day_pay"), nf(d.day_pay))}
          <p class="muted st-small">${d.fixed_salary_amd && !(d.rule_spans?.length > 1) ? `${escapeHtml(fill("st_day_formula", { fixed: nf(d.fixed_salary_amd), w: d.working_days, n: d.paid_days + d.extra_days }))}<br>` : ""}${fill("st_days_paid", { n: d.paid_days, w: d.working_days })} · ${t("st_daily")} ${nf(d.daily_rate)}${d.unpaid_days ? `<br>${escapeHtml(fill("st_unpaid_days_n", { n: d.unpaid_days }))}` : ""}${d.extra_days ? `<br>${fill("st_extra_days", { n: d.extra_days })}` : ""}${d.unchecked_days ? `<br><span class="st-row-unchecked">${escapeHtml(fill("st_unchecked_days", { n: d.unchecked_days }))}</span>` : ""}${d.visits_unknown ? `<br><span class="st-row-unchecked">${t("st_visits_unknown")}</span>` : ""}${d.day_pay_max !== d.day_pay ? `<br>${fill("st_day_pay_to_date", { a: nf(d.day_pay_to_date), b: nf(d.day_pay_max) })}` : ""}</p>
          ${d.rule_spans?.length > 1 ? `<p class="muted st-small">${t("st_rule_changed")}${d.rule_spans.map((r) => `<br>• ${escapeHtml(`${span(r.from, r.to)}: ${ruleText(r)}`)}`).join("")}</p>` : ""}
          ${earns ? line(`${t("st_commission")} <small class="muted">${(d.commission.segments?.length ? t("st_commission_parts") : fill("st_commission_line", { pct: d.commission.pct, base: nf(d.commission.base_amd) }))}</small>`, nf(d.commission.amount)) : ""}
          ${d.commission.segments?.length ? `<p class="muted st-small">${d.commission.segments.map((g) => escapeHtml(`• ${span(g.from, g.to)}: ${fill("st_commission_line", { pct: g.pct, base: nf(g.base_amd) })} · ${t(`st_basis_${g.basis}`)}`)).join("<br>")}</p>` : ""}
          ${earns && d.commission.from ? `<p class="muted st-small">${escapeHtml(fill("st_commission_window", { a: formatDayMonth(ymdDate(d.commission.from)), b: formatDayMonth(ymdDate(d.commission.to)) }))}</p>` : ""}
          ${earns && d.commission.outside ? `<p class="muted st-small">${t("st_commission_outside")}</p>` : ""}
          ${earns && d.channels?.length ? `<p class="muted st-small">${escapeHtml(t("st_channels_counted"))}: ${d.channels.map((c) => escapeHtml(`${c.code}${c.to_date ? ` (${fill("st_channel_dates", { a: formatDayMonth(ymdDate(c.from_date)), b: formatDayMonth(ymdDate(c.to_date)) })})` : c.from_date > `${d.month}-01` ? ` (${fill("st_channel_since", { a: formatDayMonth(ymdDate(c.from_date)) })})` : ""}`)).join(", ")}</p>` : ""}
          ${earns && d.clients?.length ? `<p class="muted st-small">${escapeHtml(t("st_clients_title"))}: ${d.clients.map((c) => escapeHtml(`${c.name ?? c.erp_customer_id}${c.to_date ? ` (${fill("st_channel_dates", { a: formatDayMonth(ymdDate(c.from_date)), b: formatDayMonth(ymdDate(c.to_date)) })})` : c.from_date > `${d.month}-01` ? ` (${fill("st_channel_since", { a: formatDayMonth(ymdDate(c.from_date)) })})` : ""}`)).join(", ")}</p>` : ""}
          ${earns && d.commission.no_channels ? `<p class="st-row-unchecked st-small">${t("st_needs_channels")}</p>` : ""}
          ${earns && d.commission.parts?.length ? `${more("st-comm-parts", `${t(`st_basis_${cb === "none" ? d.commission.parts[0].basis : cb}`)} · ${t("st_by_channel")}`)}
          <div class="st-more-list" id="st-comm-parts" hidden>${d.commission.parts.map((c) => `<div class="st-line st-small"><span>${escapeHtml(c.channel || t("st_no_channel"))}${c.basis && c.basis !== cb ? ` <span class="muted">${escapeHtml(t(`st_basis_${c.basis}`))}</span>` : ""}</span><strong>${nf(c.amd)}</strong></div>`).join("")}</div>` : ""}
          ${d.pay_rules?.length ? `${more("st-rule-hist", fill("st_rule_history_n", { n: d.pay_rules.length }))}
          <div class="st-more-list" id="st-rule-hist" hidden>${d.pay_rules.map((r) => `<div class="st-line st-small"><span>${escapeHtml(fill("st_rule_since", { d: formatDayMonth(ymdDate(r.from_date), { year: true }) }))}</span><strong>${escapeHtml(ruleText(r))}</strong></div>`).join("")}</div>` : ""}
          ${d.premiums ? line(t("st_premiums"), nf(d.premiums)) : ""}
          ${d.bonuses ? line(t("st_bonuses"), nf(d.bonuses)) : ""}
          ${d.claim_bonuses ? line(t("st_claim_bonuses"), nf(d.claim_bonuses)) : ""}
          ${d.deductions ? line(t("st_deductions"), `−${nf(d.deductions)}`) : ""}
          ${line(t("st_total"), nf(d.total), "st-line-total")}
          ${line(`${t("st_paid_cashflow")} <span role="button" tabindex="0" class="settings-inline-hint-icon" id="st-paid-hint" aria-expanded="false" aria-controls="st-paid-text" aria-label="${t("more_info")}">!</span>`, nf(d.paid_cashflow ?? d.paid))}
          <p class="muted st-small" id="st-paid-text" hidden>${fill("st_paid_count", { n: d.payments })}. ${t("st_paid_hint")}</p>
          ${d.payment_lines?.length ? `${more("st-pay-lines", fill("st_payments_n", { n: d.payment_lines.length }))}
          <div class="st-more-list" id="st-pay-lines" hidden>${d.payment_lines.map((l) => `<div class="st-line st-small"><span>${escapeHtml([formatDayMonth(ymdDate(l.date)), payType(l)].filter(Boolean).join(" · "))}${l.account ? ` <span class="muted">${escapeHtml(l.account)}</span>` : ""}</span><strong>${nf(l.amount_amd)}</strong></div>`).join("")}</div>` : ""}
          ${d.paid_claims ? line(t("st_paid_claims"), nf(d.paid_claims)) : ""}
          ${line(t("st_balance"), signed(d.balance), `st-line-total ${d.balance > 0 ? "cf-out" : "cf-in"}`)}
        </div>
        <h2 class="section-title">${t("st_calendar")}</h2>
        <div class="st-cal-head">${["1", "2", "3", "4", "5", "6", "7"].map((n) => `<span>${weekday(n)}</span>`).join("")}</div>
        <div class="st-cal" id="st-cal">${cells.join("")}</div>
        <div class="st-legend">${LEGEND.map((s) => `<span><i class="st-dot st-dot-${s === "unchecked" ? "unchecked" : STATE_CLASS[s]}"></i>${stateLabel(s)}</span>`).join("")}</div>
        <h2 class="section-title">${t("st_items")}</h2>
        <div id="st-items">${d.items.map((i) => `<div class="st-line"><span>${t(`st_item_${i.kind}`)}${i.note ? ` <small class="muted">${escapeHtml(i.note)}</small>` : ""}</span>
          <strong>${i.kind === "deduction" ? "−" : ""}${nf(i.amount_amd)}${d.can_manage ? ` <button type="button" class="st-x" data-del="${i.id}" aria-label="${escapeHtml(t("delete"))}">×</button>` : ""}</strong></div>`).join("")}
          ${(d.bonus_claims ?? []).map((c) => claimLine(c, d.can_mark_claims)).join("")}</div>
        ${d.can_manage ? `<button type="button" class="btn btn-block" id="st-add-item">${t("st_add_item")}</button>` : ""}
        ${d.can_see_history ? `<button type="button" class="btn btn-block" id="st-history">${t("st_history")}</button>` : ""}
        <p class="form-error" id="st-error" hidden></p>
      </div>`;
    wire(d);
  }

  // A bonus-challenge claim (plan 1.8): read-only, from the claim; a probable duplicate of a manual bonus is flagged and not counted.
  // Admin / CEO (canMark) can say "not a duplicate" (owner, 2026-11-29): the claim then counts, and the mark can be undone.
  function claimLine(c, canMark) {
    const dup = c.duplicate_of_item_id;
    const sub = [c.title, t(`st_claim_${c.status}`)].filter(Boolean).map(escapeHtml).join(" · ");
    const action = !canMark
      ? ""
      : dup
        ? `<button type="button" class="st-claim-btn" data-notdup="${c.id}">${escapeHtml(t("st_claim_not_duplicate"))}</button>`
        : c.payroll_not_duplicate
          ? `<button type="button" class="st-claim-btn" data-dupagain="${c.id}">${escapeHtml(t("st_claim_undo_not_duplicate"))}</button>`
          : "";
    return `<div class="st-line st-claim${dup ? " st-claim-dup" : ""}" data-claim="${c.id}"><span>${t("st_claim")} <small class="muted">${sub}</small>${
      dup ? `<small class="st-claim-flag">${escapeHtml(t("st_claim_duplicate"))}</small>` : ""
    }${c.payroll_not_duplicate ? `<small class="muted">${escapeHtml(t("st_claim_marked_separate"))}</small>` : ""}${action}</span><strong>${dup ? `<s>${nf(c.amount_amd)}</s>` : nf(c.amount_amd)}</strong></div>`;
  }

  const dateOf = ymdDate;
  const weekday = (n) => {
    if (getLang() === "hy") return HY_WEEKDAYS_NARROW[Number(n) - 1];
    // 2024-01-01 is a Monday
    return new Intl.DateTimeFormat("en-GB", { weekday: "narrow", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, Number(n))));
  };

  function dayCell(day) {
    const n = Number(day.date.slice(8));
    const sub = day.mark && day.state !== "off" && day.state !== "outside" ? markSign(day.mark) : day.pct != null ? `${day.pct}%` : "";
    const label = `${formatDayMonth(dateOf(day.date), { weekday: true })} ${stateLabel(day.checked === false && day.state === "paid" ? "unchecked" : day.state)}`;
    return `<button type="button" class="st-day st-day-${dayClass(day)}" data-day="${day.date}" data-state="${day.state}" data-checked="${day.checked !== false}" aria-label="${escapeHtml(label)}"><b>${n}</b><small>${sub}</small></button>`;
  }

  function wire(d) {
    root.querySelector("#st-back").addEventListener("click", () => navigate(`#/staff?month=${month}`));
    root.querySelectorAll("[data-month]").forEach((b) =>
      b.addEventListener("click", () => {
        month = shiftMonth(month, Number(b.dataset.month));
        paint();
      })
    );
    const hint = root.querySelector("#st-paid-hint");
    const text = root.querySelector("#st-paid-text");
    const toggle = () => {
      const open = hint.getAttribute("aria-expanded") === "true";
      hint.setAttribute("aria-expanded", String(!open));
      text.hidden = open;
    };
    hint.addEventListener("click", toggle);
    hint.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()));
    root.querySelectorAll("[data-more]").forEach((b) =>
      b.addEventListener("click", () => {
        const open = b.getAttribute("aria-expanded") === "true";
        b.setAttribute("aria-expanded", String(!open));
        root.querySelector(`#${b.dataset.more}`).hidden = open;
      })
    );
    const errEl = root.querySelector("#st-error");
    const fail = (err) => ((errEl.textContent = err.message), (errEl.hidden = false));

    root.querySelectorAll(".st-day[data-day]").forEach((el) =>
      el.addEventListener("click", () => {
        const day = d.days.find((x) => x.date === el.dataset.day);
        // a Sunday / holiday opens only to mark work on it (or to show / clear a mark already there)
        if (day && (day.state !== "off" || d.can_mark || day.mark)) openDay(d, day);
      })
    );
    root.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => openDeleteSheet(d.items.find((i) => String(i.id) === b.dataset.del))));
    root.querySelector("#st-add-item")?.addEventListener("click", () => openItemSheet(fail));
    root.querySelector("#st-history")?.addEventListener("click", () => openHistorySheet(d.person));
    root.querySelectorAll("[data-notdup]").forEach((b) => b.addEventListener("click", () => openNotDuplicateSheet(d.bonus_claims.find((c) => String(c.id) === b.dataset.notdup))));
    root.querySelectorAll("[data-dupagain]").forEach((b) =>
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          await api.setClaimNotDuplicate(b.dataset.dupagain, false);
          paint();
        } catch (err) {
          b.disabled = false;
          fail(err);
        }
      })
    );
  }

  const openDay = (d, day) => openDaySheet({ personId: id, day, canMark: d.can_mark, markBlock: d.mark_block, onSaved: paint });

  // Removing an item asks first and takes an optional reason (it is kept in the history, plan 1.8).
  function openDeleteSheet(item) {
    if (!item) return;
    const overlay = openSheet(`
      <h2>${t("st_delete_item_title")}</h2>
      <p>${t(`st_item_${item.kind}`)} · <strong>${item.kind === "deduction" ? "−" : ""}${nf(item.amount_amd)}</strong>${item.note ? ` <small class="muted">${escapeHtml(item.note)}</small>` : ""}</p>
      <form id="st-del-form" class="st-form">
        <label>${t("st_reason")}<input name="reason" maxlength="300" /></label>
        <p class="form-error" id="st-del-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="st-del-cancel">${t("cancel")}</button>
          <button type="submit" class="btn btn-danger">${t("delete")}</button>
        </div>
      </form>`);
    overlay.querySelector("#st-del-cancel").addEventListener("click", () => overlay.remove());
    overlay.querySelector("#st-del-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('[type="submit"]');
      btn.disabled = true;
      try {
        await api.deleteStaffItem(item.id, new FormData(e.target).get("reason") ?? "");
        overlay.remove();
        paint();
      } catch (err) {
        const el = overlay.querySelector("#st-del-error");
        el.textContent = err.message;
        el.hidden = false;
        btn.disabled = false;
      }
    });
  }

  // "Not a duplicate": asks first (the claim will be paid on top of the hand-typed bonus), with an optional reason kept in History.
  function openNotDuplicateSheet(claim) {
    if (!claim) return;
    const overlay = openSheet(`
      <h2>${t("st_claim_not_duplicate_title")}</h2>
      <p>${t("st_claim")} · <strong>${nf(claim.amount_amd)}</strong>${claim.title ? ` <small class="muted">${escapeHtml(claim.title)}</small>` : ""}</p>
      <p class="muted st-small st-sheet-hint">${t("st_claim_not_duplicate_hint")}</p>
      <form id="st-notdup-form" class="st-form">
        <label>${t("st_reason")}<input name="reason" maxlength="300" /></label>
        <p class="form-error" id="st-notdup-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="st-notdup-cancel">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary">${t("st_claim_not_duplicate")}</button>
        </div>
      </form>`);
    overlay.querySelector("#st-notdup-cancel").addEventListener("click", () => overlay.remove());
    overlay.querySelector("#st-notdup-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('[type="submit"]');
      btn.disabled = true;
      try {
        await api.setClaimNotDuplicate(claim.id, true, new FormData(e.target).get("reason") ?? "");
        overlay.remove();
        paint();
      } catch (err) {
        const el = overlay.querySelector("#st-notdup-error");
        el.textContent = err.message;
        el.hidden = false;
        btn.disabled = false;
      }
    });
  }

  // Admin / CEO: every pay change of this person, newest first (plan 1.8).
  async function openHistorySheet(person) {
    const overlay = openSheet(`<h2>${t("st_history")} · ${escapeHtml(person.name)}</h2><div id="st-hist-body"><p class="loading-state" role="status">${t("loading")}</p></div>
      <div class="sheet-actions"><button type="button" class="btn" id="st-hist-close">${t("close")}</button></div>`);
    overlay.querySelector("#st-hist-close").addEventListener("click", () => overlay.remove());
    const box = overlay.querySelector("#st-hist-body");
    try {
      const { entries } = await api.getStaffHistory(person.id);
      box.innerHTML = entries.length ? `<ul class="st-hist">${entries.map(historyEntry).join("")}</ul>` : `<p class="muted">${t("st_history_empty")}</p>`;
    } catch (err) {
      box.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }

  function openItemSheet(fail) {
    const overlay = openSheet(`
      <h2>${t("st_items")}</h2>
      <form id="st-item-form" class="st-form">
        <label>${t("st_kind")}<select name="kind">${["premium", "bonus", "deduction"].map((k) => `<option value="${k}">${t(`st_item_${k}`)}</option>`).join("")}</select></label>
        <label>${t("st_amount")}<input name="amount" inputmode="numeric" required /></label>
        <label>${t("st_note")}<input name="note" maxlength="300" /></label>
        <div class="sheet-actions">
          <button type="button" class="btn" id="st-item-cancel">${t("cancel")}</button>
          <button type="submit" class="btn btn-primary">${t("save")}</button>
        </div>
      </form>`);
    bindAmdInput(overlay.querySelector('[name="amount"]'));
    deskSelectChips(overlay);
    overlay.querySelector("#st-item-cancel").addEventListener("click", () => overlay.remove());
    overlay.querySelector("#st-item-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      try {
        await api.addStaffItem(id, { month, kind: f.get("kind"), amount_amd: parseAmd(f.get("amount")), note: f.get("note") });
        overlay.remove();
        paint();
      } catch (err) {
        overlay.remove();
        fail(err);
      }
    });
  }

  paint();
}
