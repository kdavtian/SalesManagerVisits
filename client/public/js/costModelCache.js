// How the phone keeps the company cost model fresh (plan step B1): one copy in memory, read again from the server whenever a screen
// that shows costs opens -- but not more often than every FRESH_MS, and never with two requests at once. A copy that came from the
// offline store is used but marked stale, so the next reader (or the phone coming back online) asks the server again.
// Pure: the caller gives the fetch, the clock and what to do when the values changed (companyCostModel.js wires the real ones).
export const FRESH_MS = 15_000;

/**
 * fetch() -> Promise<{ value, offline }>: value = the answer (it carries a version number), offline = it came from the offline copy.
 * onChange(value) is called when an answer differs from the copy held (another version, or `differs(old, new)` says so).
 */
export function createRevalidatingCache({ fetch, now = () => Date.now(), onChange = () => {}, differs = (a, b) => a?.version !== b?.version, freshMs = FRESH_MS }) {
  let value = null;
  let fetchedAt = -Infinity;
  let stale = true;
  let inflight = null;
  const cache = {
    get value() { return value; },
    get stale() { return stale; },
    markStale() { stale = true; },
    /** An answer the caller already has (the reply of its own save): it IS the current value. */
    set(next) {
      value = next;
      fetchedAt = now();
      stale = false;
    },
    /** The copy when it is fresh enough; otherwise one request (shared by everybody who asks meanwhile). fresh = ask in any case. */
    load({ fresh = false } = {}) {
      if (value && !stale && !fresh && now() - fetchedAt < freshMs) return Promise.resolve(value);
      if (!inflight) {
        inflight = Promise.resolve()
          .then(fetch)
          .then(({ value: next, offline = false }) => {
            const changed = value !== null && differs(value, next);
            value = next;
            fetchedAt = now();
            stale = offline;
            if (changed) onChange(value);
            return value;
          })
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    },
  };
  return cache;
}
