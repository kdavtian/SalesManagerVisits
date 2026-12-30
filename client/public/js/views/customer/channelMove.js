// A customer's sales channel that changes tomorrow (plan D1c4; server: team/channelMovePlans.js): the line on the card with its Cancel,
// and "Tomorrow / Today" in the account settings when another channel is chosen while somebody has the present one.
import { api } from "../../api.js";
import { channelDisplayLabel, escapeHtml, formatDayMonth, parseDateOnly, showToast } from "../../util.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { state } from "../../state.js";
import { cancelsChannelMove } from "../../shared/roles.js";

const dayOf = (ymd) => formatDayMonth(parseDateOnly(ymd));

/** "From 30 Dec: SM Gyumri · Anna" under the channel; Cancel for whoever may call it off (roles.js; a merge is cancelled in Channels & reps). */
export function channelMoveHtml(customer) {
  const m = customer.channel_move;
  if (!m) return "";
  const to = [m.to_code ? channelDisplayLabel(m.to_code) : t("channel_move_none"), m.set_manager ? m.to_manager_name ?? t("unassigned") : ""].filter(Boolean).join(" · ");
  const mayCancel = m.kind === "move" && cancelsChannelMove(state.user?.role, m.created_by, state.user?.id);
  return `<div class="detail-fact cd-channel-move" id="cd-channel-move"><span class="detail-fact-icon">${icons.repeat}</span>
    <span class="cd-channel-move-text">${escapeHtml(t("channel_move_line").replace("{a}", dayOf(m.from_date)).replace("{to}", () => to))}
    ${mayCancel ? `<button type="button" class="btn" data-cancel-move>${escapeHtml(t("channel_move_cancel"))}</button>` : ""}</span></div>`;
}

export function bindChannelMove(container, customer, reload) {
  const btn = container.querySelector("[data-cancel-move]");
  btn?.addEventListener("click", async () => {
    if (!btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = t("channel_move_cancel_confirm");
      return;
    }
    btn.disabled = true;
    try {
      await api.cancelCustomerChannelMove(customer.id);
      showToast(t("channel_move_cancelled"));
    } catch (err) {
      showToast(err.body?.code === "move_not_pending" ? t("channel_move_gone") : err.body?.code === "not_yours" ? t("channel_move_not_yours") : err.message);
    }
    reload(); // cancelled, or applied meanwhile: the card says what is true now
  });
}

/** The choice under the channel select; shown once a channel other than the present one is chosen. Nothing when a change is at once anyway. */
export function channelStartHtml(customer) {
  if (customer.channel_change_starts !== "tomorrow") return "";
  const option = (value, key, checked) =>
    `<label class="checkbox-row channel-start-row"><input type="radio" name="sales_channel_when" value="${value}" ${checked ? "checked" : ""} /> <span>${escapeHtml(t(key))}</span></label>`;
  return `<fieldset class="channel-start" data-channel-start data-now="${escapeHtml(customer.sales_channel ?? "")}" hidden>
      <legend>${escapeHtml(t("channel_starts"))}</legend>
      ${option("tomorrow", "channel_starts_tomorrow", true)}${option("today", "channel_starts_today", false)}
      <p class="muted">${escapeHtml(t("channel_starts_hint"))}</p>
    </fieldset>`;
}

/** Shows / hides the choice with the select. -> () => the field for the save ({} when there is no choice to make) */
export function wireChannelStart(form) {
  const box = form.querySelector("[data-channel-start]");
  if (!box) return () => ({});
  const select = form.querySelector('select[name="sales_channel"]');
  const sync = () => (box.hidden = select.value === box.dataset.now);
  select.addEventListener("change", sync);
  sync();
  return () => (box.hidden ? {} : { sales_channel_when: form.querySelector('input[name="sales_channel_when"]:checked')?.value ?? "tomorrow" });
}

/** "The sales channel changes on 30 Dec": after a save or an approval whose channel waits. */
export function plannedToast(planned) {
  if (planned) showToast(t("channel_move_planned").replace("{a}", dayOf(planned.from_date)), { ms: 5000 });
}
