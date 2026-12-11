import { api } from "./api.js";
import { loadWithCache } from "./listCache.js";
import { state } from "./state.js";

const CACHE_KEY = "product-catalog";

// Shared, persisted (IndexedDB via listCache.js) product/pricelist cache --
// read on almost every order build (Create Order, add-product-to-an-
// existing-order) but rarely changes minute to minute, so an instant paint
// from cache followed by a silent background refresh beats a network round
// trip on every single open. Same stale-while-revalidate shape as every
// other list screen using loadWithCache: a network failure with a cached
// copy already returned is swallowed (useful offline, not just for speed);
// a network failure with nothing cached yet still rethrows.
//
// `fast` (owner, 2026-12-11: "too slow load of the products" -- the order-correction sheet waited for the whole catalog from the server on
// every open): answer with the copy already at hand (this session's, else the phone's saved one) and hand the fresh catalog to `onFresh`
// when it lands. Without `fast` the promise waits for the server, as before (Create Order, Settings' refresh).
// The catalog is redacted per role on the server: the memory copy belongs to the user it was fetched for (a different login on the same tab
// never sees it), and a copy younger than FRESH_MS is answered as it is, without asking the server again on every sheet.
const FRESH_MS = 2 * 60 * 1000;
let memo = null; // { userId, at, data }: the newest catalog this session has seen
const uid = () => state.user?.id ?? null;
const mine = () => (memo && memo.userId === uid() ? memo : null);
// A response belongs to the user who asked and to the cache it was asked in: one that lands after a logout (clearListCache fires
// fv:cache-cleared) or under another login is not kept (Codex review of #775: user B must never be served user A's redacted catalog).
let generation = 0;
if (typeof window !== "undefined") {
  window.addEventListener("fv:cache-cleared", () => {
    memo = null;
    generation += 1;
  });
}
const asker = () => ({ userId: uid(), gen: generation });
const stillMine = (who) => who.gen === generation && who.userId === uid();
const remember = (data, who) => {
  if (stillMine(who)) memo = { userId: who.userId, at: Date.now(), data };
};
export function getProductCatalog({ fast = false, onFresh } = {}) {
  const who = asker();
  if (!fast) {
    let result = null;
    return loadWithCache(CACHE_KEY, () => api.listProducts(), (data) => {
      result = data;
    }).then(() => {
      remember(result, who);
      return result;
    });
  }
  const held = mine();
  if (held && Date.now() - held.at < FRESH_MS) return Promise.resolve(held.data);
  return new Promise((resolve, reject) => {
    let answered = false;
    const answer = (data) => {
      answered = true;
      resolve(data);
    };
    if (held) answer(held.data);
    loadWithCache(CACHE_KEY, () => api.listProducts(), (data, { stale } = {}) => {
      if (!stale) remember(data, who);
      if (!answered) answer(data);
      else if (!stale && stillMine(who)) onFresh?.(data);
    }).catch((err) => {
      if (!answered) reject(err);
    });
  });
}

// Same call, used from Settings' manual "Refresh product catalog" action --
// loadWithCache always performs a real network fetch regardless of what's
// cached, so this already returns the freshest copy the server has; a
// separate name here is just for the call site's own clarity of intent.
export const refreshProductCatalog = getProductCatalog;
