// Tender deposits (owner, 2026-12-27), a sheet of the Cashflow screen: what was paid for each tender, what came back and what is still to get
// back. Everything is done here -- a new deposit, the return, a lost or won tender, a bank guarantee -- and each makes its own Cashflow row.
// Server: server/src/money/routes/tenders.js.
import { api } from "../api.js";
import { catName } from "../cashCategoryNames.js";
import { t } from "../i18n.js";
import { nativeDate } from "../nativeDate.js";
import { icons } from "../icons.js";
import { activateDialog, bindAmdInput, escapeHtml, formatAmd, formatDateDMY, parseAmd, showToast } from "../util.js";

const ERRORS = ["exists", "too_much", "due_needed", "has_rows", "fixed_row", "amount", "account", "code"];
const errorText = (err) => (ERRORS.includes(err?.body?.code) ? t(`tn_err_${err.body.code}`) : err.message);
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Yerevan" });
const newRef = () => globalThis.crypto?.randomUUID?.() ?? `tn-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const active = (x) => x.owed_amd > 0;
const late = (x) => active(x) && x.due_date && x.due_date < today();

/**
 * Opens the sheet. `start`: nothing = the list; { create: true } = a new deposit; { id } = one tender; { entry } = a Cashflow row to be put on
 * a tender (one of the list, or a new one).
 */
export function openTenders({ meta, onChanged, start = {} }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet tn-sheet"></div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  const body = overlay.firstElementChild;
  const canEdit = Boolean(meta.can_edit);
  let list = { tenders: [], owed_amd: 0 };

  const head = (title, back = true) =>
    `<div class="tn-head">${back ? `<button type="button" class="icon-btn" data-back aria-label="${escapeHtml(t("back"))}">${icons.chevronLeft ?? "‹"}</button>` : ""}<h2>${escapeHtml(title)}</h2>
      <button type="button" class="icon-btn sheet-close-x" data-close aria-label="${escapeHtml(t("close"))}">${icons.close}</button></div>`;
  const wireHead = () => {
    body.querySelector("[data-close]").addEventListener("click", () => overlay.remove());
    body.querySelector("[data-back]")?.addEventListener("click", showList);
    body.scrollTop = 0;
  };
  const statusBadge = (x) => {
    const [tone, key] = late(x) ? ["danger", "late"] : active(x) ? [{ waiting: "neutral", won: "success", lost: "warning" }[x.status], x.status] : x.guarantee_amd ? ["neutral", "guarantee"] : x.n ? ["success", "closed"] : ["neutral", x.status];
    return `<span class="badge badge-${tone}">${escapeHtml(t(`tn_st_${key}`))}</span>`;
  };

  // ---- the form fields ----
  const accountField = (current) =>
    `<label>${escapeHtml(t("cf_f_account"))}<select name="account_id">${meta.accounts
      .filter((a) => a.active !== false && !/usd/i.test(a.name))
      .map((a) => `<option value="${a.id}" ${String(a.id) === String(current) ? "selected" : ""}>${escapeHtml(a.name)}</option>`)
      .join("")}</select></label>`;
  const bank = () => meta.accounts.find((a) => a.kind === "bank" && !/usd/i.test(a.name))?.id ?? meta.accounts[0]?.id;
  const amountField = (label, name = "amount", value = "") => `<label>${escapeHtml(label)}<input name="${name}" inputmode="numeric" value="${value ? value.toLocaleString("en-US") : ""}" /></label>`;
  const dateField = (label, name, value) =>
    `<label>${escapeHtml(label)}<button type="button" class="tn-date" data-date="${name}" data-value="${value ?? ""}">${value ? escapeHtml(formatDateDMY(value)) : "—"}</button></label>`;
  const wireForm = (form) => {
    form.querySelectorAll("[inputmode=numeric]").forEach((i) => bindAmdInput(i));
    form.querySelectorAll("[data-date]").forEach((b) =>
      nativeDate(b, {
        value: () => b.dataset.value,
        label: b.parentElement.firstChild.textContent,
        onPick: (v) => {
          b.dataset.value = v;
          b.textContent = formatDateDMY(v);
        },
      })
    );
  };
  const dateOf = (form, name) => form.querySelector(`[data-date="${name}"]`)?.dataset.value || null;

  // One save: the button waits, an error is said in place, the money made shows behind the sheet.
  async function save(btn, work, then) {
    const box = body.querySelector("[data-error]");
    if (box) box.hidden = true;
    btn.disabled = true;
    try {
      const r = await work();
      showToast(t("cf_saved"));
      onChanged?.();
      await then(r);
    } catch (err) {
      btn.disabled = false;
      if (!box) return void showToast(errorText(err));
      box.textContent = errorText(err);
      box.hidden = false;
    }
  }
  const errorLine = `<p class="form-error" data-error role="alert" hidden></p>`;

  // ---- the list ----
  const card = (x) => `<button type="button" class="card tn-card" data-id="${x.id}">
      <span class="tn-card-main"><strong>${escapeHtml(x.code)}</strong>${x.holder ? `<span class="muted">${escapeHtml(x.holder)}</span>` : ""}
        ${active(x) && x.due_date ? `<span class="${late(x) ? "tn-late" : "muted"}">${escapeHtml(t("tn_due"))} ${escapeHtml(formatDateDMY(x.due_date))}</span>` : ""}
        ${x.guarantee_amd ? `<span class="muted">${escapeHtml(t("tn_guarantee"))} ${escapeHtml(formatAmd(x.guarantee_amd))}${x.guarantee_until ? ` · ${escapeHtml(formatDateDMY(x.guarantee_until))}` : ""}</span>` : ""}</span>
      <span class="tn-card-end"><strong>${active(x) ? escapeHtml(formatAmd(x.owed_amd)) : ""}</strong>${statusBadge(x)}</span></button>`;
  async function showList() {
    body.innerHTML = `${head(t("tn_title"), false)}<p class="loading-state" role="status">${t("loading")}</p>`;
    wireHead();
    try {
      list = await api.listTenders();
    } catch (err) {
      body.querySelector(".loading-state").outerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    const open = list.tenders.filter((x) => active(x) || x.guarantee_amd || !x.n);
    const done = list.tenders.filter((x) => !open.includes(x));
    body.innerHTML = `${head(t("tn_title"), false)}
      <p class="tn-total"><span class="muted">${escapeHtml(t("tn_owed"))}</span><strong>${escapeHtml(formatAmd(list.owed_amd))}</strong></p>
      <div class="tn-list">${open.map(card).join("") || `<p class="muted">${escapeHtml(t("tn_none"))}</p>`}</div>
      ${done.length ? `<details class="tn-done"><summary>${escapeHtml(t("tn_done"))} (${done.length})</summary><div class="tn-list">${done.map(card).join("")}</div></details>` : ""}
      ${canEdit ? `<div class="sheet-actions"><button type="button" class="btn btn-primary" data-new>+ ${escapeHtml(t("tn_new"))}</button></div>` : ""}`;
    wireHead();
    body.querySelectorAll("[data-id]").forEach((b) => b.addEventListener("click", () => showTender(Number(b.dataset.id))));
    body.querySelector("[data-new]")?.addEventListener("click", () => showNew());
  }

  // ---- a new tender: a deposit, or a bank guarantee ----
  function showNew() {
    const ref = newRef();
    let kind = "pay";
    body.innerHTML = `${head(t("tn_new"))}
      <form class="tn-form" autocomplete="off">
        <div class="tn-seg" role="group"><button type="button" data-kind="pay">${escapeHtml(t("tn_deposit"))}</button><button type="button" data-kind="guarantee">${escapeHtml(t("tn_guarantee"))}</button></div>
        <label>${escapeHtml(t("tn_code"))}<input name="code" maxlength="80" required /></label>
        <label>${escapeHtml(t("tn_holder"))}<input name="holder" maxlength="120" /></label>
        ${amountField(t("cf_f_amount"))}
        <div data-only="guarantee">${amountField(t("tn_fee"), "fee")}${dateField(t("tn_until"), "until", null)}</div>
        ${accountField(bank())}
        ${dateField(t("tn_paid_on"), "date", today())}
        <div data-only="pay">${dateField(t("tn_due_when"), "due_date", null)}</div>
        ${errorLine}
        <div class="sheet-actions"><button type="submit" class="btn btn-primary">${escapeHtml(t("save"))}</button></div>
      </form>`;
    wireHead();
    const form = body.querySelector("form");
    wireForm(form);
    const paint = () => {
      form.querySelectorAll("[data-kind]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.kind === kind)));
      form.querySelectorAll("[data-only]").forEach((d) => (d.hidden = d.dataset.only !== kind));
    };
    paint();
    form.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => ((kind = b.dataset.kind), paint())));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const el = form.elements;
      const money = { action: kind, amount: parseAmd(el.amount.value), account_id: Number(el.account_id.value), date: dateOf(form, "date"), client_ref: ref };
      if (kind === "guarantee") Object.assign(money, { fee: parseAmd(el.fee.value), until: dateOf(form, "until") });
      save(form.querySelector("[type=submit]"), () => api.addTender({ code: el.code.value, holder: el.holder.value, due_date: kind === "pay" ? dateOf(form, "due_date") : null, money }), (r) => showTender(r.tender.id));
    });
  }

  // ---- one tender ----
  async function showTender(id) {
    let x;
    try {
      ({ tender: x } = await api.getTender(id));
    } catch (err) {
      showToast(err.message);
      return showList();
    }
    const line = (label, value) => (value ? `<div class="cf-d-line"><span class="muted">${escapeHtml(label)}</span><span>${escapeHtml(value)}</span></div>` : "");
    body.innerHTML = `${head(x.code)}
      <p class="tn-total"><span class="muted">${escapeHtml(x.holder || t("tn_owed"))}</span><strong>${escapeHtml(formatAmd(Math.max(0, x.owed_amd)))}</strong></p>
      <div class="cf-d-lines">${line(t("tn_paid"), x.paid_amd ? formatAmd(x.paid_amd) : "")}${line(t("tn_returned"), x.returned_amd ? formatAmd(x.returned_amd) : "")}${line(t("tn_lost_sum"), x.lost_amd ? formatAmd(x.lost_amd) : "")}
        ${line(t("tn_guarantee"), x.guarantee_amd ? `${formatAmd(x.guarantee_amd)}${x.guarantee_until ? ` · ${formatDateDMY(x.guarantee_until)}` : ""}` : "")}</div>
      ${canEdit ? `<div class="tn-seg" role="group" aria-label="${escapeHtml(t("tn_result"))}">${["waiting", "won", "lost"].map((s) => `<button type="button" data-status="${s}" aria-pressed="${x.status === s}">${escapeHtml(t(`tn_st_${s}`))}</button>`).join("")}</div>
      <div class="tn-form">${dateField(t("tn_due_when"), "due_date", x.due_date)}</div>` : line(t("tn_due_when"), x.due_date ? formatDateDMY(x.due_date) : "")}
      ${errorLine}
      <div data-act></div>
      ${canEdit ? `<div class="tn-actions">
        ${active(x) ? `<button type="button" class="btn btn-primary" data-do="return">${escapeHtml(t("tn_do_return"))}</button><button type="button" class="btn" data-do="kept">${escapeHtml(t("tn_do_kept"))}</button>` : ""}
        ${x.kept ? `<button type="button" class="btn" data-do="kept_undo">${escapeHtml(t("tn_do_kept_undo"))}</button>` : ""}
        <button type="button" class="btn" data-do="pay">+ ${escapeHtml(t("tn_deposit"))}</button>
        <button type="button" class="btn" data-do="${x.guarantee_amd ? "guarantee_off" : "guarantee"}">${escapeHtml(x.guarantee_amd ? t("tn_do_guarantee_off") : `+ ${t("tn_guarantee")}`)}</button>
        ${x.n ? "" : `<button type="button" class="btn btn-danger" data-do="delete">${escapeHtml(t("cf_delete_short"))}</button>`}</div>` : ""}
      ${x.rows.length ? `<h3 class="cf-d-subtitle">${escapeHtml(t("cf_entries"))}</h3>${x.rows
        .map((r) => `<div class="tn-row"><span>${escapeHtml(formatDateDMY(r.date))} · ${escapeHtml(catName(r.category))}<small class="muted">${escapeHtml(r.account ?? "")}</small></span><strong class="${r.amount < 0 ? "cf-out" : "cf-in"}">${r.amount < 0 ? "−" : "+"}${Math.abs(Math.round(r.amount)).toLocaleString("en-US")}</strong></div>`)
        .join("")}` : ""}`;
    wireHead();
    const again = () => showTender(id);
    const act = body.querySelector("[data-act]");

    body.querySelector("[data-date=due_date]")?.addEventListener("click", () => dueForm(null));
    body.querySelectorAll("[data-status]").forEach((b) =>
      b.addEventListener("click", () => {
        const status = b.dataset.status;
        if (status === x.status) return;
        // won: when does it come back, asked first; lost: 7 days, set by the server
        if (status === "won") return dueForm(status);
        save(b, () => api.updateTender(id, { status }), again);
      })
    );
    let armed = "";
    body.querySelectorAll("[data-do]").forEach((b) =>
      b.addEventListener("click", () => {
        const action = b.dataset.do;
        if (action === "return" || action === "pay" || action === "guarantee") return moneyForm(action);
        // the ones without a form: a second tap confirms
        if (armed !== action && action !== "kept_undo") {
          armed = action;
          b.textContent = action === "kept" ? t("tn_kept_sure").replace("{amount}", formatAmd(x.owed_amd)) : t("cf_delete_confirm");
          return;
        }
        if (action === "delete") save(b, () => api.deleteTender(id), showList);
        else save(b, () => api.tenderMoney(id, { action, client_ref: newRef() }), again);
      })
    );

    // The date with a Save of its own: a phone's date selector tells every day passed on the way, and some fill in today by themselves.
    function dueForm(status) {
      act.innerHTML = `<form class="tn-form tn-box" autocomplete="off">
          ${dateField(t("tn_due_when"), "due", status && !(x.due_date > today()) ? null : x.due_date)}
          <button type="submit" class="btn btn-primary btn-block">${escapeHtml(status ? `${t(`tn_st_${status}`)} · ${t("save")}` : t("save"))}</button>
        </form>`;
      const form = act.querySelector("form");
      wireForm(form);
      act.scrollIntoView({ block: "nearest" });
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const due = dateOf(form, "due");
        if (!due) return form.querySelector(".date-over-input").focus();
        save(form.querySelector("[type=submit]"), () => api.updateTender(id, { ...(status ? { status } : {}), due_date: due }), again);
      });
    }

    function moneyForm(action) {
      const ref = newRef();
      act.innerHTML = `<form class="tn-form tn-box" autocomplete="off">
          ${amountField(t("cf_f_amount"), "amount", action === "return" ? Math.round(x.owed_amd) : "")}
          ${action === "guarantee" ? `${amountField(t("tn_fee"), "fee")}${dateField(t("tn_until"), "until", null)}` : ""}
          ${accountField(bank())}${dateField(t(action === "return" ? "tn_returned_on" : "tn_paid_on"), "date", today())}
          <button type="submit" class="btn btn-primary btn-block">${escapeHtml(t(action === "return" ? "tn_do_return" : "save"))}</button>
        </form>`;
      const form = act.querySelector("form");
      wireForm(form);
      body.querySelector(".tn-actions").hidden = true;
      act.scrollIntoView({ block: "nearest" });
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const el = form.elements;
        const money = { action, amount: parseAmd(el.amount.value), account_id: Number(el.account_id.value), date: dateOf(form, "date"), client_ref: ref };
        if (action === "guarantee") Object.assign(money, { fee: parseAmd(el.fee.value), until: dateOf(form, "until") });
        save(form.querySelector("[type=submit]"), () => api.tenderMoney(id, money), again);
      });
    }
  }

  // ---- a Cashflow row that is a tender's deposit (or its return) ----
  async function showLink(entry) {
    list = await api.listTenders().catch(() => list);
    body.innerHTML = `${head(t("tn_link"), false)}
      <p class="tn-total"><span class="muted">${escapeHtml([formatDateDMY(entry.date), entry.info].filter(Boolean).join(" · "))}</span><strong>${escapeHtml(formatAmd(Math.abs(entry.amount_amd)))}</strong></p>
      ${errorLine}
      <form class="tn-form tn-box" autocomplete="off">
        <label>${escapeHtml(t("tn_code"))}<input name="code" maxlength="80" required /></label>
        <label>${escapeHtml(t("tn_holder"))}<input name="holder" maxlength="120" /></label>
        ${dateField(t("tn_due_when"), "due_date", null)}
        <button type="submit" class="btn btn-primary btn-block">${escapeHtml(t("tn_link_new"))}</button>
      </form>
      ${list.tenders.length ? `<h3 class="cf-d-subtitle">${escapeHtml(t("tn_link_pick"))}</h3><div class="tn-list">${list.tenders.map(card).join("")}</div>` : ""}`;
    wireHead();
    const form = body.querySelector("form");
    wireForm(form);
    const link = (btn, to) => save(btn, () => api.linkTender({ entry_id: entry.id, ...to }), (r) => showTender(r.tender.id));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      link(form.querySelector("[type=submit]"), { code: form.elements.code.value, holder: form.elements.holder.value, due_date: dateOf(form, "due_date") });
    });
    body.querySelectorAll("[data-id]").forEach((b) => b.addEventListener("click", () => link(b, { tender_id: Number(b.dataset.id) })));
  }

  if (start.entry) showLink(start.entry);
  else if (start.id) showTender(start.id);
  else if (start.create) showNew();
  else showList();
}
