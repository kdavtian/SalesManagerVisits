// Settings > Finance > Cost model: the overhead items measured from the cash ledger every month (plan step B5; server
// products/overheadFromLedger.js). For the people who may edit the company cost model (admin, CEO, accountant) only: the others see the
// values and nothing of where they come from (the server refuses them the measurement: it holds the company's 12-month spend).
// Part of the Cost model sheet (costCalculator.js openCostSettings): the sheet asks this module for the HTML of its "Measured from the cash
// ledger" box and of each item's source line, and hands it its own element to bind; it never touches another screen.
//   per item: a source chip (Ledger / Manual / Frozen / Pending), the measured value with its period, Freeze / Unfreeze, "How measured";
//   the box: the last run, the proposals waiting for a confirmation (Confirm / Reject), "Recalculate now".
import { catName } from "./cashCategoryNames.js";
import { api } from "./api.js";
import { t } from "./i18n.js";
import { escapeHtml, formatDateTime, groupDigits, openInfoPopup, showToast } from "./util.js";

const UNIT = { pct: "cc_unit_pct", liter: "cc_unit_liter", pack: "cc_unit_pack" };
const num = (v, d = 2) => (Number.isFinite(Number(v)) ? String(+Number(v).toFixed(d)) : "—");
const amd = (v) => (Number.isFinite(Number(v)) ? `${groupDigits(Math.round(Number(v)))} ${t("amd")}` : "—");
const valueText = (v, kind) => (v == null ? "—" : `${num(v)} ${t(UNIT[kind] || UNIT.pct)}`);
const periodOf = (run) => (run ? `${String(run.period_from).slice(0, 7)} – ${String(run.period_to).slice(0, 7)}` : "");
// the period "2025-12 – 2026-11" never breaks inside (a narrow phone wrapped it at its hyphens)
const nowrapPeriod = (html, period) => (period ? html.replace(escapeHtml(period), `<span class="cc-led-period">${escapeHtml(period)}</span>`) : html);
const itemName = (it) => (it?.labelKey ? t(it.labelKey) : it?.label || it?.id || "");

/**
 * session: the sheet's cost session (costCalculator.js createCostSession): its rates (the items), canEdit, and load() to read the
 * company values again after a change made here. repaint(): the sheet draws itself again.
 */
export function createLedgerPanel({ session, repaint }) {
  let status = null; // GET /settings/cost-model/overhead, null until read
  let loadError = null;
  let actionError = "";
  let busy = false;
  let loading = null;

  const ruleOf = (id) => status?.rules?.find((r) => r.item_id === id) ?? null;
  const pendingOf = (id) => status?.pending?.find((p) => p.item_id === id) ?? null;
  const measuredOf = (id) => status?.last_run?.measured?.[id] ?? null;
  const fxOf = (id) => (Number(measuredOf(id)?.fx_missing_rows) || 0) > 0;

  async function load() {
    if (!session.canEdit) return;
    loading ??= api
      .getCostOverhead()
      .then((s) => {
        status = s;
        loadError = null;
      })
      .catch((err) => {
        loadError = err;
      })
      .finally(() => {
        loading = null;
        repaint();
      });
    return loading;
  }

  // an action's answer IS the new status; the company values may have changed too (a confirmed proposal, a recalculation)
  async function act(fn, { reloadModel = true, done = null } = {}) {
    if (busy) return;
    busy = true;
    actionError = "";
    repaint();
    try {
      const answer = await fn();
      status = answer;
      if (done) showToast(done(answer));
      if (reloadModel) await session.load({ fresh: true }).catch(() => {});
    } catch (err) {
      actionError = err?.message || String(err);
      // somebody decided it first or the item changed: show the current state with the reason
      if (err?.status === 409) await api.getCostOverhead().then((s) => (status = s)).catch(() => {});
    } finally {
      busy = false;
      repaint();
    }
  }

  function chipOf(it) {
    const rule = ruleOf(it.id);
    if (!rule?.measured_from_ledger) return ["manual", t("cc_led_chip_manual")];
    if (pendingOf(it.id)) return ["pending", t("cc_led_chip_pending")];
    if (rule.frozen) return ["frozen", t("cc_led_chip_frozen")];
    return ["ledger", t("cc_led_chip_ledger")];
  }

  /** The source line under one overhead item (editors, once the status is read). */
  function itemHtml(it) {
    if (!session.canEdit || !status) return "";
    const rule = ruleOf(it.id);
    const [kind, label] = chipOf(it);
    const chip = `<span class="cc-led-chip cc-led-chip-${kind}">${escapeHtml(label)}</span>`;
    if (!rule?.measured_from_ledger) return `<div class="cc-led-line">${chip}</div>`;
    const run = status.last_run;
    // a last run that measured nothing usable says so; it never shows a value from it
    const measuredRun = run && run.status === "done";
    const m = measuredRun ? measuredOf(it.id) : null;
    let text = "";
    if (run?.status === "not_enough_data") text = t("cc_led_line_not_enough").replace("{period}", periodOf(run));
    else if (run?.status === "waiting_for_data") text = t("cc_led_line_waiting").replace("{month}", lastMonthOf(run));
    else if (m?.value != null && rule.frozen) text = t("cc_led_measured_frozen").replace("{v}", valueText(m.value, it.kind)).replace("{cur}", valueText(it.value, it.kind));
    else if (m?.value != null) text = t("cc_led_measured").replace("{v}", valueText(m.value, it.kind)).replace("{period}", periodOf(run));
    const hand = rule.frozen && rule.frozen_reason === "hand_edit" ? `<small class="cc-led-hand">${escapeHtml(t("cc_led_frozen_hand"))}</small>` : "";
    return `<div class="cc-led-line">
      ${chip}<span class="cc-led-text"><span>${nowrapPeriod(escapeHtml(text), periodOf(run))}</span>${hand}</span>
      <span class="cc-led-acts">
        ${m ? `<button type="button" class="btn btn-small cc-led-how" data-led-how="${escapeHtml(it.id)}">${t("cc_led_how")}</button>` : ""}
        <button type="button" class="btn btn-small cc-led-freeze" data-led-freeze="${escapeHtml(it.id)}" aria-pressed="${rule.frozen ? "true" : "false"}" ${busy ? "disabled" : ""}>${t(rule.frozen ? "cc_led_unfreeze" : "cc_led_freeze")}</button>
      </span>
    </div>`;
  }

  /** The "Measured from the cash ledger" box at the top of the overhead section. */
  function panelHtml() {
    if (!session.canEdit) return "";
    if (loadError) return `<div class="cc-led" id="cc-led"><p class="form-error cc-note">${escapeHtml(loadError.message || "")}</p></div>`;
    if (!status) return `<div class="cc-led" id="cc-led"><p class="muted cc-note">${t("loading")}</p></div>`;
    const run = status.last_run;
    const items = session.rates.items || [];
    let last;
    if (!run) last = t("cc_led_never").replace("{d}", status.next_window ? `${nextFirstOf(status.next_window)}` : "—");
    else {
      last = t("cc_led_last").replace("{d}", formatDateTime(run.ran_at, { year: true })).replace("{period}", periodOf(run));
      last += ` · ${run.run_by_name ? run.run_by_name : t("cc_led_auto")}`;
    }
    const warnText =
      run?.status === "not_enough_data"
        ? t("cc_led_not_enough").replace("{period}", periodOf(run))
        : run?.status === "waiting_for_data"
          ? t("cc_led_waiting").replace("{month}", lastMonthOf(run))
          : "";
    const notEnough = warnText ? `<p class="cc-led-warn" role="status">${nowrapPeriod(escapeHtml(warnText), periodOf(run))}</p>` : "";
    const proposals = (status.pending || [])
      .map((p) => {
        const it = items.find((i) => i.id === p.item_id) || { id: p.item_id, kind: "pct" };
        const change = p.old_value ? Math.round(((p.new_value - p.old_value) / p.old_value) * 1000) / 10 : null;
        return `<li class="cc-led-prop" data-prop="${p.id}">
          <span class="cc-led-prop-text"><b>${escapeHtml(itemName(it))}</b><span><s>${escapeHtml(valueText(p.old_value, it.kind))}</s> → <b>${escapeHtml(valueText(p.new_value, it.kind))}</b>${change == null ? "" : ` (${change > 0 ? "+" : ""}${change}%)`}</span>${fxOf(p.item_id) ? `<small class="cc-led-prop-fx">${escapeHtml(t("cc_led_prop_fx"))}</small>` : ""}</span>
          <span class="cc-led-prop-acts">
            <button type="button" class="btn" data-prop-reject="${p.id}" ${busy ? "disabled" : ""}>${t("cc_led_reject")}</button>
            <button type="button" class="btn btn-primary" data-prop-confirm="${p.id}" ${busy ? "disabled" : ""}>${t("cc_led_confirm")}</button>
          </span>
        </li>`;
      })
      .join("");
    return `<div class="cc-led" id="cc-led">
      <h4 class="cc-led-title">${t("cc_led_title")}</h4>
      <p class="muted cc-note">${t("cc_led_intro")}</p>
      <p class="cc-led-last" id="cc-led-last">${nowrapPeriod(escapeHtml(last), periodOf(run))}</p>
      ${notEnough}
      ${proposals ? `<div class="cc-led-pending"><strong>${t("cc_led_pending_title")}</strong><p class="muted cc-note">${t("cc_led_pending_note")}</p><ul class="cc-led-props">${proposals}</ul></div>` : ""}
      <p class="form-error cc-led-error" id="cc-led-error" role="alert" ${actionError ? "" : "hidden"}>${escapeHtml(actionError)}</p>
      <button type="button" class="btn cc-led-recalc" id="cc-led-recalc" ${busy ? "disabled" : ""}>${t("cc_led_recalc")}</button>
      <p class="muted cc-note">${t("cc_led_edit_freezes")}</p>
    </div>`;
  }

  function howHtml(id) {
    const it = (session.rates.items || []).find((i) => i.id === id) || { id, kind: "pct" };
    const run = status?.last_run;
    const m = run?.status === "done" ? measuredOf(id) : null;
    if (!m) return "";
    const totals = run.breakdown?.totals ?? {};
    const cats = (m.categories || [])
      .map((c) => `<li>${escapeHtml(catName(c.category || c.name))}${c.id == null ? ` <em class="muted">(${escapeHtml(t("cc_led_how_missing"))})</em>` : ""}</li>`)
      .join("");
    const rows = [[t("cc_led_how_spend"), amd(m.spend_amd)]];
    if (m.commission_amd != null) {
      rows.push([t("cc_led_how_comm"), `− ${amd(m.commission_amd)}`]);
      // which months came from Payroll and which at the rates, as runs of months ("2030-07 – 2030-12: commission from Payroll")
      for (const r of monthRuns(run.breakdown?.commission_by_month ?? {}, run.breakdown?.months ?? [])) {
        rows.push(["", t(r.source === "payroll" ? "cc_led_how_comm_payroll" : "cc_led_how_comm_rates").replace("{range}", r.range)]);
      }
      rows.push([t("cc_led_how_net"), amd(m.net_amd)]);
    }
    const base = it.kind === "liter" ? [t("cc_led_how_liters"), `${groupDigits(Math.round(Number(totals.liters) || 0))} ${t("cc_l")}`] : [t("cc_led_how_sales"), amd(totals.sales_amd)];
    rows.push(base);
    const formula =
      m.value == null
        ? t("cc_led_how_problem").replace("{why}", t(`cc_led_problem_${["negative", "no_category", "out_of_range"].includes(m.problem) ? m.problem : "other"}`))
        : it.kind === "liter"
          ? `${amd(m.net_amd)} ÷ ${groupDigits(Math.round(Number(totals.liters) || 0))} ${t("cc_l")} = ${valueText(m.value, "liter")}`
          : `${amd(m.net_amd)} ÷ ${amd(totals.sales_amd)} × 100 = ${valueText(m.value, "pct")}`;
    rows.push([t("cc_led_how_formula"), formula]);
    const fx = Number(m.fx_missing_rows) || 0;
    return `<h3>${escapeHtml(itemName(it))}</h3>
      <p class="muted">${escapeHtml(periodOf(run))}</p>
      ${fx ? `<p class="cc-led-warn cc-led-how-fx" role="status">${escapeHtml(t("cc_led_how_fx").replace("{n}", fx))}</p>` : ""}
      <p><strong>${t("cc_led_how_cats")}</strong></p><ul class="cc-led-cats">${cats}</ul>
      <dl class="cc-led-how-rows">${rows.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join("")}</dl>`;
  }

  /** Listeners on the sheet's freshly drawn HTML. */
  function bind(root) {
    if (!session.canEdit || !status) return;
    root.querySelectorAll("[data-led-freeze]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.ledFreeze;
        const frozen = b.getAttribute("aria-pressed") !== "true";
        act(() => api.freezeCostItem(id, frozen));
      })
    );
    // (above the Cost model sheet, as its save confirmation)
    root.querySelectorAll("[data-led-how]").forEach((b) =>
      b.addEventListener("click", () => openInfoPopup(`<div class="cc-led-how-doc">${howHtml(b.dataset.ledHow)}</div>`).classList.add("cc-led-how-overlay"))
    );
    root.querySelectorAll("[data-prop-confirm]").forEach((b) => b.addEventListener("click", () => act(() => api.confirmCostProposal(b.dataset.propConfirm))));
    root.querySelectorAll("[data-prop-reject]").forEach((b) => b.addEventListener("click", () => act(() => api.rejectCostProposal(b.dataset.propReject), { reloadModel: false })));
    root.querySelector("#cc-led-recalc")?.addEventListener("click", () =>
      act(() => api.recalcCostOverhead(), {
        done: (a) => t("cc_led_recalc_done").replace("{a}", a?.run?.applied?.length ?? 0).replace("{p}", a?.run?.pending?.length ?? 0),
      })
    );
  }

  return { load, itemHtml, panelHtml, bind, get status() { return status; } };
}

/**
 * Names of the measured items whose VALUE a save changes and that are not frozen yet: the server freezes them (shown in the save
 * confirmation). session.info.ledger comes with the company values for the roles that may edit them.
 */
export function measuredItemsToFreeze(session, changes) {
  const measured = new Set(session.info?.ledger?.measured ?? []);
  const frozen = new Set(session.info?.ledger?.frozen ?? []);
  return changes
    .filter((c) => c.key.startsWith("items.") && c.old && c.new && Number(c.old.value) !== Number(c.new.value))
    .map((c) => c.key.slice(6))
    .filter((id) => measured.has(id) && !frozen.has(id))
    .map((id) => itemName((session.rates.items || []).find((i) => i.id === id) || { id }));
}

const lastMonthOf = (run) => String(run?.period_to ?? "").slice(0, 7);

/** Consecutive months with the same commission source: [{ source, range: "2030-01 – 2030-06" }], in the window's order. */
export function monthRuns(byMonth, months) {
  const out = [];
  for (const m of months) {
    const source = byMonth[m]?.source;
    if (!source) continue;
    const last = out[out.length - 1];
    if (last && last.source === source && last.to === months[months.indexOf(m) - 1]) last.to = m;
    else out.push({ source, from: m, to: m });
  }
  return out.map((r) => ({ source: r.source, range: r.from === r.to ? r.from : `${r.from} – ${r.to}` }));
}

// "2027-01-01": the day the next window is measured, the 1st of the month after its last month: the 1st of the month after its last month
function nextFirstOf(win) {
  const last = String(win.to).slice(0, 7);
  const [y, m] = last.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}
