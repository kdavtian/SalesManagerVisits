// The weight of a product's box on its card (owner, 2026-12-28: 23 Royal products had one bottle's weight where the box's belongs, so freight,
// excise and customs were counted on a twelfth of it and their cost looked half as high). Used by the server and the screens.
// Oil weighs 0.83-0.9 kg a litre, coolant 1.1, with the packaging up to about 1.4.
export const KG_PER_LITER_MIN = 0.6;
export const KG_PER_LITER_MAX = 1.5;

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const likely = (kg, liters) => kg / liters >= KG_PER_LITER_MIN && kg / liters <= KG_PER_LITER_MAX;

/** The figures a weight is judged by: any of them changed = the person looked at them (server: cost_inputs_checked_at). */
const FIGURES = ["size_l", "items_per_pack", "pack_netto_kg"];
export const packFiguresChanged = (before, after) => FIGURES.some((f) => Number(before[f] ?? 0) !== Number(after[f] ?? 0));

/**
 * { size_l, items_per_pack, pack_netto_kg } of a product: null when the weight can be right (or a figure is missing), else
 * { suggested } -- the box's weight when the card holds one piece's, null when nothing explains it (a person types it).
 */
export function packWeightProblem(p) {
  const size = num(p.size_l);
  const items = num(p.items_per_pack);
  const kg = num(p.pack_netto_kg);
  if (!size || !items || !kg || likely(kg, size * items)) return null;
  return { suggested: items > 1 && likely(kg, size) ? Math.round(kg * items * 1000) / 1000 : null };
}
