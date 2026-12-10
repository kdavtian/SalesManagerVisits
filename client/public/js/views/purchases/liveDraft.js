// A shared, live purchase draft on the screen (owner, 2026-12-10: "both can work on the same draft and track changes from other user").
// The suggestions screen hands it a draft; from then on
//   - every change of a quantity or a price is sent by itself a moment later (line by line, so two people on different products never undo
//     each other; server: products/suggestionDrafts.js changeLines),
//   - every POLL_MS the server is asked "anything new since version N?" and the other person's lines are handed back to the screen
//     (a line this phone is still sending is left alone: its own change is the later one),
//   - the screen is told the state: saving / saved / offline / gone (the draft was deleted or made into a purchase).
// No DOM here: the screen draws; this file only keeps the two sides in step.
export const POLL_MS = 15000;
export const SEND_AFTER_MS = 700;

/**
 * @param {object} o
 * @param {object} o.api            { changeSuggestionDraftLines, getSuggestionDraft }
 * @param {object} o.draft          the draft as the server gave it ({ id, version, lines, ... })
 * @param {(lines: object[], draft: object) => void} o.onRemote   the draft's lines that differ from what this phone last knew
 * @param {(state: 'saving'|'saved'|'offline'|'gone', draft: object) => void} o.onState
 * @param {() => number|null} [o.total]  the order's dollars as the screen counts them (sent with each change for the Drafts list)
 * @param {() => boolean} [o.alive]      false once the screen is gone (the polling stops by itself)
 */
export function createLiveDraft({ api, draft, onRemote, onState, total = () => null, alive = () => true, pollMs = POLL_MS, sendAfterMs = SEND_AFTER_MS, timers = globalThis }) {
  let current = draft;
  let known = new Map((draft.lines ?? []).map((l) => [Number(l.product_id), l]));
  const pending = new Map(); // product id -> { qty?, cost_usd? } not sent yet
  let sending = null; // the lines being sent now
  let sendTimer = null;
  let pollTimer = null;
  let stopped = false;

  const differs = (a, b) => Number(a?.qty ?? 0) !== Number(b?.qty ?? 0) || (a?.cost_usd ?? null) !== (b?.cost_usd ?? null) || (a?.at ?? null) !== (b?.at ?? null);

  // the server's draft: what changed against what this phone knew goes to the screen, except the lines it is changing itself
  function take(next) {
    if (!next || next.unchanged) return;
    const changed = [];
    for (const l of next.lines ?? []) {
      const id = Number(l.product_id);
      if (pending.has(id) || sending?.has(id)) continue;
      if (differs(known.get(id), l)) changed.push(l);
    }
    current = next;
    known = new Map((next.lines ?? []).map((l) => [Number(l.product_id), l]));
    if (changed.length) onRemote(changed, next);
  }

  function gone() {
    stop();
    onState("gone", current);
  }

  async function send() {
    sendTimer = null;
    if (stopped || sending || !pending.size) return;
    sending = new Map(pending);
    pending.clear();
    onState("saving", current);
    let next;
    try {
      next = await api.changeSuggestionDraftLines(current.id, {
        changes: [...sending.entries()].map(([product_id, c]) => ({ product_id, ...c })),
        ...(total() != null ? { total_usd: total() } : {}),
      });
    } catch (err) {
      const failed = sending;
      sending = null;
      if (err?.status === 404) return gone();
      // not sent (no signal, the server busy): kept and tried again; a newer change of the same line stays the newer one
      for (const [id, c] of failed) pending.set(id, { ...c, ...(pending.get(id) ?? {}) });
      onState("offline", current);
      if (!stopped) sendTimer = timers.setTimeout(send, 5000);
      return;
    }
    // the answer holds my own lines as saved (not "the other person's"): they are still marked as being sent while it is read
    take(next);
    sending = null;
    onState("saved", current);
    if (pending.size && !stopped) sendTimer = timers.setTimeout(send, sendAfterMs);
  }

  async function poll() {
    pollTimer = null;
    if (stopped) return;
    if (!alive()) return stop();
    // a hidden tab asks nothing; it catches up when it is looked at again
    if (globalThis.document?.hidden !== true && !sending) {
      try {
        take(await api.getSuggestionDraft(current.id, current.version));
      } catch (err) {
        if (err?.status === 404) return gone();
        // no signal: the next round tries again
      }
    }
    if (!stopped) pollTimer = timers.setTimeout(poll, pollMs);
  }
  pollTimer = timers.setTimeout(poll, pollMs);

  function stop() {
    stopped = true;
    if (sendTimer) timers.clearTimeout(sendTimer);
    if (pollTimer) timers.clearTimeout(pollTimer);
  }

  return {
    get draft() {
      return current;
    },
    /** A line changed on this phone: { qty } and / or { cost_usd }. */
    change(productId, what) {
      if (stopped) return;
      const id = Number(productId);
      pending.set(id, { ...(pending.get(id) ?? {}), ...what });
      if (sendTimer) timers.clearTimeout(sendTimer);
      sendTimer = timers.setTimeout(send, sendAfterMs);
    },
    /** Send what waits now (before the screen is left). */
    flush() {
      if (sendTimer) timers.clearTimeout(sendTimer);
      return send();
    },
    /** Ask the server now (the screen came back to the front). */
    refresh() {
      if (pollTimer) timers.clearTimeout(pollTimer);
      return poll();
    },
    stop,
  };
}
