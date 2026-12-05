// Which fields of a proposed customer change really differ from the card. The edit sheet sends every field, so a request used to list
// (and, once approved, rewrite) the name, phone and address that nobody touched (owner, 2026-12-05: "Show only CHANGED fields").
// `current` = the customer's row (needs visit_frequency_manual when visit_frequency_days is proposed).
const empty = (v) => v === null || v === undefined || v === "";

export function sameAsCard(current, field, value) {
  // an emptied frequency = "back to the default of the customer's type": a change only when the card has its own number now
  if (field === "visit_frequency_days" && (empty(value) || value === 0)) return !current.visit_frequency_manual;
  const was = current[field];
  if (empty(was) || empty(value)) return empty(was) && empty(value);
  if (String(was) === String(value)) return true;
  const a = Number(was);
  const b = Number(value);
  return typeof value !== "boolean" && Number.isFinite(a) && Number.isFinite(b) && a === b;
}

// The proposed fields that differ from the card. A moved pin keeps both of its numbers: one without the other is not a place.
export function changedOnly(current, changes) {
  const out = {};
  for (const [field, value] of Object.entries(changes)) if (!sameAsCard(current, field, value)) out[field] = value;
  if (("lat" in out || "lng" in out) && changes.lat !== undefined && changes.lng !== undefined) {
    out.lat = changes.lat;
    out.lng = changes.lng;
  }
  return out;
}
