// Staff (owner, 2026-10-23): people, who reports to whom, payroll of a month, the day-by-day calendar of a person, premiums / bonuses / deductions
// and the company rules. Replaces the Excel sheets Tabel, Sales Team and Plan. Pay maths is on the server (server/src/money/payroll.js); this screen shows
// it and lets the right people change it: admin / CEO / accountant manage, a boss marks the days of the people below, everybody sees their own.
import { api } from "../api.js";
import { t, getLang } from "../i18n.js";
import { activateDialog, escapeHtml, showToast, bindAmdInput, parseAmd, formatDayMonth, formatDateTime, yerevanToday } from "../util.js";
import { deskSelectChips } from "../deskTable.js";
import { state } from "../state.js";
import { seesAllStaff, staffIsStructureOnly } from "../shared/roles.js";
import { MARKS_ON_NON_WORKING_DAYS, MARKS_ON_WORKING_DAYS } from "../shared/staffDays.js";

const TABS = ["pay", "people", "tree", "rules"];
const KINDS = ["executive", "director", "rep", "office", "warehouse", "driver"];
const nf = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");
// every {name} of the text replaced in one pass, so a value that itself holds "{x}" (a person's name) is never replaced again
const fill = (key, vars) => t(key).replace(/\{(\w+)\}/g, (all, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : all));
// the company's month (Yerevan), not the phone's clock: a phone set to another zone opened the wrong month around midnight
const thisMonth = () => yerevanToday().slice(0, 7);
const shiftMonth = (m, delta) => {
  const [y, mo] = m.split("-").map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};
// Armenian names written out: many phones (and headless Chrome) have no hy-AM in Intl and showed "October 2026" on the Armenian screen
const HY_MONTHS = ["Հունվար", "Փետրվար", "Մարտ", "Ապրիլ", "Մայիս", "Հունիս", "Հուլիս", "Օգոստոս", "Սեպտեմբեր", "Հոկտեմբեր", "Նոյեմբեր", "Դեկտեմբեր"];
const HY_WEEKDAYS_NARROW = ["Եր", "Եք", "Չո", "Հի", "Ու", "Շա", "Կի"]; // Monday first
const monthTitle = (m) => {
  const [y, mo] = m.split("-").map(Number);
  if (getLang() === "hy") return `${HY_MONTHS[mo - 1]} ${y}`;
  return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, mo - 1, 1)));
};
const signed = (n) => `${n < 0 ? "−" : ""}${nf(Math.abs(n))}`;

// ---- pay history (plan 1.8) ----
function histValue(k, v) {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return t(v ? "st_yes" : "st_no");
  if (Array.isArray(v)) return v.length ? v.join(", ") : "—";
  if (k.endsWith("_amd")) return nf(v); // money fields of the log: salary, item amount
  if (k === "commission_pct" || k === "min_visit_pct") return `${v}%`;
  if (k === "kind") return t(`st_item_${v}`);
  if (k === "commission_basis") return t(`st_basis_${v}`);
  return String(v);
}
const HIST_FIELD_KEY = {
  fixed_salary_amd: "st_fixed_salary", commission_basis: "st_commission_basis", commission_pct: "st_commission_pct", commission_channels: "st_commission_channels",
  commission_excluded: "st_commission_excluded", visit_based: "st_visit_based", min_visit_pct: "st_min_visit", paid_dayoffs_per_month: "st_dayoffs",
  pay_keys: "st_pay_keys", start_date: "st_start", end_date: "st_end", active: "st_active", user_id: "st_login", position: "st_position",
  effective_from: "st_effective_from",
};
const histField = (k) => (HIST_FIELD_KEY[k] ? t(HIST_FIELD_KEY[k]) : k);
const ymdDate = (ymd) => new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));
// a day mark in the history: its kind and note, or "—" (not marked)
const histMark = (m) => (m?.status ? `${t(DAY_KIND_TEXT[m.status]?.[0] ?? m.status)}${m.note ? ` · ${m.note}` : ""}` : "—");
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

function openSheet(html) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet">${html}</div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  return overlay;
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
  return renderMain(root, navigate, month0, access, TABS.includes(query.get("tab")) ? query.get("tab") : staffIsStructureOnly(state.user?.role) ? "tree" : "pay");
}

// ---- the list screen: Payroll / People / Structure / Rules ---------------------------------------------------------------------
async function renderMain(root, navigate, month0, access, tab0) {
  const st = { tab: tab0, month: month0 };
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
  async function paintPay() {
    body.innerHTML = `${monthBar(st.month)}<p class="loading-state" role="status">${t("loading")}</p>`;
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
      ${rows.length > 1 ? `<div class="cf-sum st-sum">
        <div><span class="cf-sum-label">${t("st_total")}</span><strong>${nf(payroll.totals.total)}</strong></div>
        <div><span class="cf-sum-label">${t("st_paid")}</span><strong>${nf(payroll.totals.paid)}</strong></div>
        <div><span class="cf-sum-label">${t("st_balance")}</span><strong class="${payroll.totals.balance > 0 ? "cf-out" : "cf-in"}">${signed(payroll.totals.balance)}</strong></div>
      </div>` : ""}
      ${payroll.totals.unchecked_days ? `<p class="st-unchecked-total"><i class="st-dot st-dot-unchecked"></i>${escapeHtml(fill("st_unchecked_days", { n: payroll.totals.unchecked_days }))}</p>` : ""}
      <div class="st-list">${rows.length ? rows.map(payRow).join("") : `<p class="muted">${t("st_none")}</p>`}</div>
      ${unmatchedHtml(payroll.unmatched ?? [])}`;
    wireMonth();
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

  // -- add / edit a person --
  async function openPersonSheet(p) {
    const candidates = access.can_manage ? await api.getStaffCandidates().catch(() => []) : [];
    const loginOptions = [...(p?.user ? [{ id: p.user.id, name: p.user.name }] : []), ...candidates.filter((c) => c.id !== p?.user_id)];
    const bosses = people.filter((x) => x.id !== p?.id);
    const v = p ?? { name: "", position: "", pay_keys: [], kind: "rep", user_id: null, reports_to: null, channel: "", fixed_salary_amd: 0, visit_based: false, min_visit_pct: null, paid_dayoffs_per_month: 0, commission_basis: "none", commission_pct: 0, commission_channels: null, commission_excluded: [], start_date: "", end_date: "", active: true, birth_day: null, birth_month: null };
    const opt = (value, label, sel) => `<option value="${value}" ${sel ? "selected" : ""}>${escapeHtml(label)}</option>`;
    const overlay = openSheet(`
      <h2>${p ? t("st_edit_person") : t("st_add_person")}</h2>
      <form id="st-form" class="st-form">
        <label>${t("st_name")}<input name="name" required value="${escapeHtml(v.name)}" /></label>
        <label>${t("st_position")}<input name="position" required value="${escapeHtml(v.position)}" /></label>
        <p class="muted st-small">${t("st_position_hint")}</p>
        <label>${t("st_pay_keys")}<input name="pay_keys" value="${escapeHtml((v.pay_keys ?? []).join(", "))}" /></label>
        <label>${t("st_kind")}<select name="kind">${KINDS.map((k) => opt(k, t(`st_kind_${k}`), k === v.kind)).join("")}</select></label>
        <label>${t("st_login")}<select name="user_id">${opt("", t("st_login_none"), !v.user_id)}${loginOptions.map((u) => opt(u.id, u.name, u.id === v.user_id)).join("")}</select></label>
        <label>${t("st_reports_to")}<select name="reports_to">${opt("", t("st_reports_none"), !v.reports_to)}${bosses.map((b) => opt(b.id, `${b.name} · ${b.position}`, b.id === v.reports_to)).join("")}</select></label>
        <label>${t("st_channel")}<input name="channel" value="${escapeHtml(v.channel ?? "")}" /></label>
        <label>${t("st_fixed_salary")}<input name="fixed_salary_amd" inputmode="numeric" value="${v.fixed_salary_amd ? nf(v.fixed_salary_amd) : ""}" /></label>
        ${p ? `<label>${t("st_pay_effective")}<select name="effective_from">${opt(thisMonth(), fill("st_effective_this", { m: monthTitle(thisMonth()) }), true)}${opt(shiftMonth(thisMonth(), -1), fill("st_effective_last", { m: monthTitle(shiftMonth(thisMonth(), -1)) }), false)}</select></label>` : ""}
        <label class="checkbox-row"><input type="checkbox" name="visit_based" ${v.visit_based ? "checked" : ""} /> ${t("st_visit_based")}</label>
        <label>${t("st_min_visit")}<input name="min_visit_pct" type="number" min="1" max="100" inputmode="numeric" value="${v.min_visit_pct ?? ""}" /></label>
        <label>${t("st_dayoffs")}<input name="paid_dayoffs_per_month" type="number" min="0" max="31" inputmode="numeric" value="${v.paid_dayoffs_per_month ?? 0}" /></label>
        <label>${t("st_commission_basis")}<select name="commission_basis">${["none", "collected", "sales"].map((k) => opt(k, t(`st_basis_${k}`), k === v.commission_basis)).join("")}</select></label>
        <label>${t("st_commission_pct")}<input name="commission_pct" type="number" min="0" max="100" step="0.1" inputmode="decimal" value="${v.commission_pct ?? 0}" /></label>
        <label>${t("st_commission_channels")}<input name="commission_channels" value="${escapeHtml((v.commission_channels ?? []).join(", "))}" /></label>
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
    overlay.querySelector("#st-form").addEventListener("submit", async (e) => {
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
        channel: f.get("channel"),
        fixed_salary_amd: parseAmd(f.get("fixed_salary_amd")) || 0,
        visit_based: f.get("visit_based") === "on",
        min_visit_pct: num("min_visit_pct"),
        paid_dayoffs_per_month: Number(f.get("paid_dayoffs_per_month")) || 0,
        commission_basis: f.get("commission_basis"),
        commission_pct: Number(f.get("commission_pct")) || 0,
        commission_channels: f.get("commission_channels"),
        commission_excluded: f.get("commission_excluded"),
        birth_day: num("birth_day"),
        birth_month: num("birth_month"),
        start_date: f.get("start_date") || null,
        end_date: f.get("end_date") || null,
        active: f.get("active") === "on",
        // why pay changed: kept in the person's History (plan 1.8); ignored when nothing pay-related changes
        reason: f.get("reason") || undefined,
      };
      // a new salary / commission % applies from this month or the one before (the form's choice); sent only when one of them changed
      if (p && (data.fixed_salary_amd !== Number(p.fixed_salary_amd) || data.commission_pct !== Number(p.commission_pct))) data.effective_from = f.get("effective_from");
      const btn = e.target.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        if (p) await api.updateStaffPerson(p.id, data);
        else await api.createStaffPerson(data);
        overlay.remove();
        showToast(t("st_saved"));
        await loadPeople();
        paint();
      } catch (err) {
        showError(err.message);
        btn.disabled = false;
      }
    });
  }

  async function paint() {
    if (st.tab === "pay") return paintPay();
    if (!people.length) await loadPeople();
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

// ---- one person's month ------------------------------------------------------------------------------------------------------------
const STATE_CLASS = {
  paid: "ok", unpaid: "bad", dayoff_paid: "off-paid", dayoff_unpaid: "off-unpaid", sick: "sick", vacation: "vacation", half: "half", extra: "extra",
  future: "future", off: "none", outside: "none",
};
// The legend: every kind the calendar can show, then "not checked" (a past working day nobody marked: paid by the automatic rule).
const LEGEND = ["paid", "half", "vacation", "dayoff_paid", "dayoff_unpaid", "sick", "unpaid", "extra", "unchecked"];
// The short sign inside a marked day (owner, 2026-12-02: a ✓ on an unpaid day read as "paid").
const MARK_SIGN = { completed: "✓", extra: "+1", half_day: "½", vacation: "V", dayoff: "Off", birthday_off: "B", sick: "✚", unpaid: "✕" };
const MARK_SIGN_HY = { vacation: "Ար", dayoff: "Հն", birthday_off: "Ծն" };
const markSign = (mark) => (getLang() === "hy" && MARK_SIGN_HY[mark]) || MARK_SIGN[mark] || "";
// The colour class of a day: an unmarked day the automatic rule paid is "not checked" (grey, dashed); one it did not pay stays red, dashed.
const dayClass = (day) => (day.checked === false ? (day.state === "paid" ? "unchecked" : `${STATE_CLASS[day.state]} st-day-auto`) : STATE_CLASS[day.state]);
const stateLabel = (s) => t(`st_state_${s}`);
// The day sheet's buttons: kind -> [label, what it does to pay, the colour it gets]
const DAY_KIND_TEXT = {
  completed: ["st_day_completed", "st_state_paid", "paid"],
  extra: ["st_day_worked_off", "st_pay_extra", "extra"], // worked on a Sunday / holiday
  half_day: ["st_day_half", "st_pay_half", "half"],
  vacation: ["st_day_vacation", "st_state_paid", "vacation"],
  dayoff: ["st_day_dayoff", "st_pay_allowance", "dayoff_paid"],
  birthday_off: ["st_day_birthday", "st_state_paid", "dayoff_paid"],
  sick: ["st_day_sick", "st_state_unpaid", "sick"],
  unpaid: ["st_day_unpaid", "st_state_unpaid", "unpaid"],
};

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
          <p class="muted st-small">${fill("st_days_paid", { n: d.paid_days, w: d.working_days })} · ${t("st_daily")} ${nf(d.daily_rate)}${d.extra_days ? `<br>${fill("st_extra_days", { n: d.extra_days })}` : ""}${d.unchecked_days ? `<br><span class="st-row-unchecked">${escapeHtml(fill("st_unchecked_days", { n: d.unchecked_days }))}</span>` : ""}${d.day_pay_max !== d.day_pay ? `<br>${fill("st_day_pay_to_date", { a: nf(d.day_pay_to_date), b: nf(d.day_pay_max) })}` : ""}</p>
          ${p.commission_basis !== "none" ? line(`${t("st_commission")} <small class="muted">${fill("st_commission_line", { pct: d.commission.pct, base: nf(d.commission.base_amd) })}</small>`, nf(d.commission.amount)) : ""}
          ${d.premiums ? line(t("st_premiums"), nf(d.premiums)) : ""}
          ${d.bonuses ? line(t("st_bonuses"), nf(d.bonuses)) : ""}
          ${d.claim_bonuses ? line(t("st_claim_bonuses"), nf(d.claim_bonuses)) : ""}
          ${d.deductions ? line(t("st_deductions"), `−${nf(d.deductions)}`) : ""}
          ${line(t("st_total"), nf(d.total), "st-line-total")}
          ${line(`${t("st_paid_cashflow")} <span role="button" tabindex="0" class="settings-inline-hint-icon" id="st-paid-hint" aria-expanded="false" aria-controls="st-paid-text" aria-label="${t("more_info")}">!</span>`, nf(d.paid_cashflow ?? d.paid))}
          <p class="muted st-small" id="st-paid-text" hidden>${fill("st_paid_count", { n: d.payments })}. ${t("st_paid_hint")}</p>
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
    const errEl = root.querySelector("#st-error");
    const fail = (err) => ((errEl.textContent = err.message), (errEl.hidden = false));

    root.querySelectorAll(".st-day[data-day]").forEach((el) =>
      el.addEventListener("click", () => {
        const day = d.days.find((x) => x.date === el.dataset.day);
        // a Sunday / holiday opens only to mark work on it (or to show / clear a mark already there)
        if (day && (day.state !== "off" || d.can_mark || day.mark)) openDaySheet(d, day);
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

  function openDaySheet(d, day) {
    const nonWorking = day.state === "off" || day.state === "extra";
    const info = nonWorking ? "" : day.planned ? fill("st_day_visits", { d: day.done, p: day.planned, pct: day.pct }) : t("st_day_noplan");
    const shown = day.checked === false && day.state === "paid" ? "unchecked" : day.state;
    // each kind with what it does to pay, so the accountant does not have to remember it
    const kinds = nonWorking ? MARKS_ON_NON_WORKING_DAYS : MARKS_ON_WORKING_DAYS;
    const btn = (status) => {
      const [label, effect, look] = DAY_KIND_TEXT[status];
      return `<button type="button" class="btn btn-block st-kind st-kind-${status}${day.mark === status ? " st-kind-on" : ""}" data-status="${status}" aria-pressed="${day.mark === status}">
        <i class="st-dot st-dot-${STATE_CLASS[look]}"></i><span>${escapeHtml(t(label))}</span><small class="muted">${escapeHtml(t(effect))}</small></button>`;
    };
    const who = day.mark && day.marked_by_name ? fill("st_day_marked_by", { name: day.marked_by_name, when: day.marked_at ? formatDateTime(day.marked_at) : "" }) : "";
    const overlay = openSheet(`
      <h2>${escapeHtml(formatDayMonth(dateOf(day.date), { weekday: true, year: true }))}</h2>
      <p class="muted st-small"><i class="st-dot st-dot-${shown === "unchecked" ? "unchecked" : STATE_CLASS[shown]}"></i>${escapeHtml(stateLabel(shown))}${info ? ` · ${escapeHtml(info)}` : ""}</p>
      ${who ? `<p class="muted st-small st-day-who">${escapeHtml(who)}</p>` : ""}
      ${d.can_mark
        ? `<div class="st-day-actions">
            ${kinds.map(btn).join("")}
            ${day.mark ? `<button type="button" class="btn btn-block" data-status="clear">${t("st_day_clear")}</button>` : ""}
          </div>
          <label class="st-field">${t("st_note")}<input id="st-day-note" maxlength="300" value="${escapeHtml(day.note ?? "")}" /></label>`
        : `<p class="st-small st-mark-block">${escapeHtml(t(`st_mark_block_${d.mark_block || "not_boss"}`))}</p>`}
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
          await api.markStaffDay(id, day.date, typed ? { status, note: typed } : day.note ? { status, clear_note: true } : { status });
          overlay.remove();
          paint();
        } catch (err) {
          overlay.querySelectorAll("[data-status]").forEach((x) => (x.disabled = false));
          const e = overlay.querySelector("#st-day-error");
          e.textContent = err.message;
          e.hidden = false;
        }
      })
    );
  }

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
