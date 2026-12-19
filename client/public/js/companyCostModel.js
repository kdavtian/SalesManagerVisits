// The company cost model on the phone (docs/data-simplification-plan.md step B1): the ONE set of rates behind every landing cost, net
// cost and margin lives on the server (GET /api/settings/cost-model; server/src/products/costModelStore.js). This module keeps the last
// answer in memory, so every screen that computes a cost or a margin (the calculator, the product card) uses the same company numbers.
// Before the first answer, and for nobody else, the built-in values of costModel.js stand in. Without a connection the read answers with
// its saved offline copy (api/core.js), so the calculator still opens with the last known company values.
// Kept fresh (costModelCache.js): every screen that opens paints from this copy and then asks the server again (at most once per 15 s,
// one request at a time), so a change made on another device shows without restarting the app; "cost-model-updated" tells the open
// screens. An answer from the offline copy is marked stale and read again when the phone is back online.
// Nothing here is ever stored per phone: a number tried in the calculator stays in the open calculator only.
import { api } from "./api.js";
import { costModelChanges, defaultCostModel, normalizeCostModel } from "./costModel.js";
import { createRevalidatingCache } from "./costModelCache.js";
import { t } from "./i18n.js";

/** Who made a change of the company values: the person's name, "Cash ledger" for the monthly measurement (no person), else "—". */
export const changedByText = (name, source) => name || (source === "ledger" ? t("cc_led_by_ledger") : "—");

const shape = (res) => ({
  model: normalizeCostModel(res?.model),
  defaults: normalizeCostModel(res?.defaults),
  version: Number.isInteger(res?.version) ? res.version : null,
  can_edit: res?.can_edit === true,
  changed_at: res?.changed_at ?? null,
  changed_by_name: res?.changed_by_name ?? null,
  changed_source: res?.changed_source ?? null,
  // plan step B5, for the roles that may edit: the overhead items measured from the cash ledger and the frozen ones
  ledger: res?.ledger && typeof res.ledger === "object" ? { measured: [...(res.ledger.measured ?? [])], frozen: [...(res.ledger.frozen ?? [])] } : null,
});

// api/core.js says "fv:offline-copy" when a read was answered from the offline store instead of the server
let offlineAnswers = 0;
window.addEventListener("fv:offline-copy", () => {
  offlineAnswers += 1;
});

const cache = createRevalidatingCache({
  async fetch() {
    const before = offlineAnswers;
    const res = await api.getCostModel();
    return { value: shape(res), offline: offlineAnswers !== before };
  },
  differs: (a, b) =>
    a.version !== b.version || a.can_edit !== b.can_edit || costModelChanges(a.model, b.model).length > 0 || JSON.stringify(a.ledger) !== JSON.stringify(b.ledger),
  onChange: () => window.dispatchEvent(new Event("cost-model-updated")),
});

/** The company rates as last read (a fresh copy); the built-in ones until the first read. Pass them to costModel.js's functions. */
export function companyRates() {
  return normalizeCostModel(cache.value?.model ?? defaultCostModel());
}

/** The last answer with who may edit and who changed it last, or null before the first read. */
export const companyCostInfo = () => cache.value;

/**
 * Reads the company model: the copy in memory when it was read in the last 15 seconds, else the server (one request at a time).
 * Call it whenever a screen that shows costs opens. Only for roles that see product costs: the others get 403.
 */
export const loadCompanyCostModel = ({ fresh = false } = {}) => cache.load({ fresh });

/** Saves a change of the company values (admin, CEO, accountant). Every screen re-reads after it. Throws the server's refusal. */
export async function saveCompanyCostModel(patch) {
  const res = await api.saveCostModel({ patch, version: cache.value?.version ?? undefined });
  cache.set(shape(res)); // the answer of the save IS the current model
  // other screens showing costs (price list, product cards, Settings) drop what they hold and read again
  ownSave = true;
  try {
    window.dispatchEvent(new Event("app-preferences-changed"));
  } finally {
    ownSave = false;
  }
  window.dispatchEvent(new Event("cost-model-updated"));
  return cache.value;
}

// somebody changed a setting on this phone (the old App configuration fields can change a rate too): the next reader asks the server again
let ownSave = false;
window.addEventListener("app-preferences-changed", () => {
  if (!ownSave) cache.markStale();
});
// back online with a copy that came from the offline store (or none): read the company values now
window.addEventListener("online", () => {
  if (cache.stale) cache.load().catch(() => {});
});
