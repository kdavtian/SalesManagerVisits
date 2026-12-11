// A shared, live purchase draft on the screen (owner, 2026-12-10: "both can work on the same draft and track changes from other user").
// The suggestions screen hands it a draft; from then on
//   - every change of a quantity or a price is sent by itself a moment later (line by line, so two people on different products never undo
//     each other; server: products/suggestionDrafts.js changeLines),
//   - every POLL_MS the server is asked "anything new since version N?" and the other person's lines are handed back to the screen
//     (a line this phone is still sending is left alone: its own change is the later one),
//   - the screen is told the state: saving / saved / offline / gone (the draft was deleted or made into a purchase),
//   - and who else has the draft open now (each answer's `here`, owner 2026-12-11; an older server sends none: nobody is shown).
// No DOM here: the screen draws; this file only keeps the two sides in step.
export const POLL_MS = 15000;
export const SEND_AFTER_MS = 700;

/**
 * @param {object} o
 * @param {object} o.api            { changeSuggestionDraftLines, getSuggestionDraft }
 * @param {object} o.draft          the draft as the server gave it ({ id, version, lines, ... })
 * @param {(lines: object[], draft: object) => void} o.onRemote   the draft's lines that differ from what this phone last knew
 * @param {(state: 'saving'|'saved'|'offline'|'refused'|'gone', draft: object) => void} o.onState
 * @param {(here: {id: number, name: string}[]) => void} [o.onHere]  the others who have this draft open now, when that list changes
 * @param {() => number|null} [o.total]  the order's dollars as the screen counts them (sent with each change for the Drafts list)
 * @param {() => boolean} [o.alive]      false once the screen is gone (the polling stops by itself)
 */
export function createLiveDraft({ api, draft, onRemote, onState, onHere = () => {}, total = () => null, alive = () => true, pollMs = POLL_MS, sendAfterMs = SEND_AFTER_MS, timers = globalThis }) {
  let current = draft;
  let known = new Map((draft.lines ?? []).map((l) => [Number(l.product_id), l]));
  const pending = new Map(); // product id -> { qty?, cost_usd? } not sent yet
  let sending = null; // the lines being sent now
  let sendTimer = null;
  let pollTimer = null;
  let stopped = false;
  const people = (list) => (Array.isArray(list) ? list.filter((p) => p && p.id != null).map((p) => ({ id: Number(p.id), name: String(p.name ?? "") })) : []);
  let here = people(draft.here);

  // who else is in the draft: told to the screen only when the list changed (every answer carries it, the unchanged ones too)
  function takeHere(next) {
    if (!Array.isArray(next?.here)) return;
    const list = people(next.here);
    const key = (l) => l.map((p) => `${p.id}:${p.name}`).join("|");
    if (key(list) === key(here)) return;
    here = list;
    onHere(here);
  }

  const differs = (a, b) => Number(a?.qty ?? 0) !== Number(b?.qty ?? 0) || (a?.cost_usd ?? null) !== (b?.cost_usd ?? null) || (a?.at ?? null) !== (b?.at ?? null);

  // the server's draft: what changed against what this phone knew goes to the screen, except the lines it is changing itself
  // sent = the lines this answer is the reply to (my own change just saved)
  function take(next, sent = null) {
    if (!next) return;
    // an answer older than what this phone already holds (a check that was on its way while a change was saved) would bring the old
    // quantities back (review 2026-12-10) -- and an older "who is here" (review 2026-12-11)
    if (Number(next.version) < Number(current.version)) return;
    if (!stopped) takeHere(next);
    if (next.unchanged) return;
    const changed = [];
    const seen = new Set();
    for (const l of next.lines ?? []) {
      const id = Number(l.product_id);
      seen.add(id);
      if (pending.has(id)) continue;
      const mine = sent?.get(id) ?? sending?.get(id);
      if (mine) {
        // my change of this line: nothing new -- unless the answer holds another value than I sent (the other person changed the same
        // line a moment later; theirs is the later one and must reach this screen too: Codex review 2026-12-10)
        const lost = (mine.qty !== undefined && Number(l.qty ?? 0) !== Number(mine.qty)) || (mine.cost_usd != null && l.cost_usd != null && Number(l.cost_usd) !== Number(mine.cost_usd));
        if (sent && lost) changed.push(l);
        continue;
      }
      if (differs(known.get(id), l)) changed.push(l);
    }
    // a line that is not in the draft any more (an older app saved the whole draft without it) is a line at 0
    for (const [id, l] of known) {
      if (seen.has(id) || pending.has(id) || sending?.has(id) || !(Number(l.qty) > 0)) continue;
      changed.push({ product_id: id, qty: 0 });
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
      if (!alive()) return stop();
      // refused (a wrong value, the role changed, signed out): sending it again would be refused again. The change is dropped, the
      // screen says so and takes the draft as the server has it (review 2026-12-10)
      const status = Number(err?.status);
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        onState("refused", current);
        known = new Map();
        if (pollTimer) timers.clearTimeout(pollTimer);
        poll(true);
        return;
      }
      // not sent (no signal, the server busy): kept and tried again; a newer change of the same line stays the newer one
      for (const [id, c] of failed) pending.set(id, { ...c, ...(pending.get(id) ?? {}) });
      onState("offline", current);
      if (!stopped) sendTimer = timers.setTimeout(send, 5000);
      return;
    }
    // the answer holds my own lines as saved (not "the other person's"): they are still marked as being sent while it is read
    take(next, sending);
    sending = null;
    onState("saved", current);
    if (pending.size && !stopped) sendTimer = timers.setTimeout(send, sendAfterMs);
  }

  let polling = false;
  // whole = the full draft whatever the version (after a refused change)
  async function poll(whole = false) {
    pollTimer = null;
    if (stopped || polling) return;
    if (!alive()) return stop();
    // a hidden tab asks nothing; it catches up when it is looked at again
    if (globalThis.document?.hidden !== true && !sending) {
      polling = true;
      try {
        take(await api.getSuggestionDraft(current.id, whole ? null : current.version));
      } catch (err) {
        if (err?.status === 404) {
          polling = false;
          return gone();
        }
        // no signal: the next round tries again; who is here is not known any more (not shown as if still true)
        if (!stopped) takeHere({ here: [] });
      }
      polling = false;
    }
    if (!stopped && !pollTimer) pollTimer = timers.setTimeout(poll, pollMs);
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
    /** The others who have this draft open now ([{ id, name }], [] when alone or the server does not say). */
    get here() {
      return here;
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
      if (polling) return undefined;
      if (pollTimer) timers.clearTimeout(pollTimer);
      return poll();
    },
    stop,
  };
}
