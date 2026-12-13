// The oil-type catalogue (GET /api/volume-potential/lines): { lines, services, vehicles, can_add_lines }. One copy for every screen that
// shows the lines (the volume potential sheet, the competitor shelf). It holds the signed-in rep's own waiting types, so it belongs to
// that user: kept per user id for 10 minutes, dropped on logout (fv:cache-cleared) and after a change in Settings, and an answer that
// lands after a logout or under another login is not kept (Codex review of #781; the same rule as productCatalog.js).
import { api } from "./api.js";
import { state } from "./state.js";

const FRESH_MS = 10 * 60 * 1000;
let held = null; // { userId, at, data }
let generation = 0;
const uid = () => state.user?.id ?? null;
if (typeof window !== "undefined") {
  window.addEventListener("fv:cache-cleared", () => {
    held = null;
    generation += 1;
  });
}

export async function loadPotentialCatalogue() {
  const who = { userId: uid(), gen: generation };
  if (held && held.userId === who.userId && Date.now() - held.at <= FRESH_MS) return held.data;
  const data = await api.getPotentialLines();
  if (who.gen === generation && who.userId === uid()) held = { userId: who.userId, at: Date.now(), data };
  return data;
}

// the copy as it is, without asking (null when none is held for this user)
export const heldPotentialCatalogue = () => (held && held.userId === uid() ? held.data : null);

export function clearPotentialCatalogue() {
  held = null;
}
