// The rules of the customer volume potential sheet (owner, 2026-12-13), one file for the phone and the server
// (server/src/shared/volumeRules.js re-exports it): the services, the vehicles, the day <-> month conversion (26 working days, Mon-Sat),
// the oil estimate from the cars served, and the mapping of the services the sheet asked before 2026-12-13 to the new ones.

// Mon-Sat: a month has 26 working days
// What a save accepts (server/src/customers/volumePotential.js); the sheet checks the same before sending.
export const MAX_LITRES = 1000000;
export const MAX_CARS_MONTH = 100000;
export const MAX_BAYS = 1000;
export const WORKING_DAYS_PER_MONTH = 26;

// The services, in the sheet's order (stored as { "<key>": { does: true } }; labels i18n vp_svc_<key>)
export const SERVICE_KEYS = ["engine_oil", "gear_oil", "ev_service", "battery", "filter_service", "engine_repair", "gearbox_repair", "chassis_repair"];

// The services of the old sheet: the ones that are now part of a new service, and the ones removed. An old phone sends them for a few
// hours after the update; the migration (249) maps what was saved the same way.
export const OLD_SERVICE_INTO = {
  gear_manual: "gear_oil",
  atf_drain: "gear_oil",
  atf_flush: "gear_oil",
  dsg_dct: "gear_oil",
  cvt: "gear_oil",
  ev_transmission: "ev_service",
  ev_thermal: "ev_service",
};
export const OLD_SERVICES_REMOVED = ["hybrid", "coolant", "brake", "power_steering", "grease", "diesel_truck", "ac", "tyres", "diagnostics"];

// Vehicles: the type (with an icon) and the origin (with a flag); "hybrids" was removed (an old phone may still send it).
// Six types since 2026-12-14 (owner): "agri_construction" became "tractors" and "construction" -- a record or an old phone's save that
// still has it shows both (nothing silently lost; the rep unticks the one that does not apply). No migration: mapped on read and save.
export const VEHICLE_TYPES = ["motorcycles", "passenger", "light_commercial", "trucks", "tractors", "construction"];
export const VEHICLE_ORIGINS = ["european", "asian", "us_market", "evs"];
export const VEHICLES = [...VEHICLE_TYPES, ...VEHICLE_ORIGINS];
export const OLD_VEHICLES_REMOVED = ["hybrids"];
export const OLD_VEHICLE_INTO = { agri_construction: ["tractors", "construction"] };

// Vehicles as sent or saved (old or new keys) -> the new keys in the sheet's order; a removed one dropped. Unknown keys are kept at the
// end, so a save can refuse them (server/src/customers/volumePotential.js); the reader filters them out. An old key is mapped only when
// none of the keys it became is there: the server also sends `agri_construction` next to tractors / construction, for phones still on
// the old version (withOldVehicleKeys), and a list that has both says the new keys are the truth.
export function normalizeVehicles(raw) {
  if (!Array.isArray(raw)) return [];
  const list = raw.map(String);
  const out = new Set();
  for (const v of list) {
    if (OLD_VEHICLES_REMOVED.includes(v)) continue;
    const into = OLD_VEHICLE_INTO[v];
    if (into && into.some((k) => list.includes(k))) continue;
    for (const k of into ?? [v]) out.add(k);
  }
  return [...VEHICLES.filter((k) => out.has(k)), ...[...out].filter((k) => !VEHICLES.includes(k))];
}

// Litres of oil one service of a vehicle takes. Passenger cars alone: 5 L (owner's example: 4 cars a day -> 20 L a day); several types:
// the average of the chosen types; none chosen: 5 L.
export const LITRES_PER_CAR = { motorcycles: 1, passenger: 4.5, light_commercial: 6, trucks: 25, tractors: 15, construction: 15 };
export const DEFAULT_LITRES_PER_CAR = 5;

// For a phone still on the old version (one "agri_construction" tile, review of #784): the new keys plus the old one, so its tile shows
// ticked and its save keeps them (normalizeVehicles maps it back). Phones on the new version ignore it.
export function withOldVehicleKeys(mix = []) {
  return mix.some((k) => OLD_VEHICLE_INTO.agri_construction.includes(k)) ? [...mix, "agri_construction"] : mix;
}

export function litresPerCar(vehicles = []) {
  // tractors and construction are one 15 L type in the average, as the old "agri / construction" was: splitting it must not raise an
  // old record's estimate (review of #784)
  const set = new Set(vehicles);
  if (set.has("tractors")) set.delete("construction");
  const types = [...set].filter((v) => v in LITRES_PER_CAR);
  if (!types.length || (types.length === 1 && types[0] === "passenger")) return DEFAULT_LITRES_PER_CAR;
  return types.reduce((s, v) => s + LITRES_PER_CAR[v], 0) / types.length;
}

const round1 = (n) => Math.round(n * 10) / 10;
const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

// a day's number -> the month's (whole cars, litres to 0.1); a month's -> the day's (0.1). Blank / not a number -> null.
export function carsPerMonthFromDay(day) {
  const n = num(day);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * WORKING_DAYS_PER_MONTH) : null;
}
export function litresPerMonthFromDay(day) {
  const n = num(day);
  return Number.isFinite(n) && n >= 0 ? round1(n * WORKING_DAYS_PER_MONTH) : null;
}
export function perDayFromMonth(month) {
  const n = num(month);
  return Number.isFinite(n) && n >= 0 ? round1(n / WORKING_DAYS_PER_MONTH) : null;
}

// The monthly oil potential estimated from the cars served a month and the vehicle types; null without cars
export function estimateMonthlyOil(carsPerMonth, vehicles = []) {
  const n = num(carsPerMonth);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_LITRES, round1(n * litresPerCar(vehicles)));
}

// One oil type's litres <-> its % of the total (whole %; litres to 0.1). null when it cannot be worked out.
export function shareOfTotal(litres, total) {
  const l = num(litres);
  const t = num(total);
  return Number.isFinite(l) && Number.isFinite(t) && t > 0 && l >= 0 ? Math.round((l / t) * 100) : null;
}
export function litresFromShare(pct, total) {
  const p = num(pct);
  const t = num(total);
  return Number.isFinite(p) && Number.isFinite(t) && t > 0 && p >= 0 ? round1((p * t) / 100) : null;
}

// Services as sent or saved (old or new keys) -> { "<new key>": { does: true } } for the services done; a removed old service is dropped.
// Returns { services, unknown: [keys that are neither new nor old] }.
export function normalizeServices(raw) {
  const services = {};
  const unknown = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { services, unknown };
  for (const [key, v] of Object.entries(raw)) {
    const into = SERVICE_KEYS.includes(key) ? key : OLD_SERVICE_INTO[key];
    if (!into) {
      if (!OLD_SERVICES_REMOVED.includes(key)) unknown.push(key);
      continue;
    }
    if (v && typeof v === "object" && v.does === true) services[into] = { does: true };
  }
  // the sheet's order
  return { services: Object.fromEntries(SERVICE_KEYS.filter((k) => services[k]).map((k) => [k, services[k]])), unknown };
}
