// Customer volume potential (owner, 2026-11-17): the workshop profile, the services it does and its monthly potential per oil type
// (product line), on the combined «Պոտենցիալ» card. The TOTAL is customers.expected_volume_l, the existing "whole monthly need" (owner: one
// number), so the funnel (team/vaghinak/funnel.js) and the card always show the same value. Every save keeps a before/after row
// (volume_potential_history). Phase 2 compares the lines with what the customer buys from us.
// 2026-12-13 (owner): boxes, cars a month, vehicle types and origins, eight services, the oil total (estimated from the cars until typed)
// and the oil types; the oil brands, "data source", "confidence" and "our share %" were removed (migration 249). A phone still on the old
// sheet sends them for a few hours after the update: they are accepted and ignored, old services mapped (shared/volumeRules.js).
import { pool } from "../db/pool.js";
import { parseCapturedAt } from "../utils/capturedAt.js";
import { SERVICE_KEYS, VEHICLES, OLD_VEHICLE_INTO, normalizeVehicles, withOldVehicleKeys, normalizeServices, MAX_LITRES, MAX_CARS_MONTH, MAX_BAYS } from "../shared/volumeRules.js";
import { DROP, VolumePotentialError, lineResolver } from "./volumePotentialLines.js";

export { VolumePotentialError } from "./volumePotentialLines.js";
// the option lists the sheet reads with the catalogue (GET /lines). `brands: []` stays in that answer for the old sheet, which draws a
// chip per brand and would stop on a missing list.
export const SERVICES = SERVICE_KEYS.map((key) => ({ key }));
export { VEHICLES };

const fail = (m) => {
  throw new VolumePotentialError(m);
};
const intOrNull = (v, max, what) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) fail(`Bad ${what}`);
  return n;
};
const OLD_SPLIT = OLD_VEHICLE_INTO.agri_construction;
// An old phone sends its one tile for "tractors and/or construction": a record that already holds one of them keeps exactly that one
// (a tractor-only customer saved from an old phone stays tractor-only; Codex review of #784); otherwise both, as normalizeVehicles maps it.
export function keepStoredSplit(mix, storedMix = []) {
  const stored = OLD_SPLIT.filter((k) => storedMix.includes(k));
  if (!stored.length) return mix;
  return VEHICLES.filter((k) => (OLD_SPLIT.includes(k) ? stored.includes(k) : mix.includes(k)));
}
const pickVehicles = (values) => {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) fail("Bad vehicle");
  // an old phone's "agri_construction" -> tractors + construction, "hybrids" dropped (shared/volumeRules.js)
  const out = normalizeVehicles(values);
  if (out.some((v) => !VEHICLES.includes(v))) fail("Unknown vehicle");
  return out;
};

// The body of a save -> clean values (throws VolumePotentialError on a bad one). total_l: undefined = leave the monthly need as it is.
// `resolve`: line id -> the line its litres go on (volumePotentialLines.js lineResolver: a merged line -> its target; DROP -> row skipped).
// Accepted and ignored from the old sheet: brands, brands_other, source, confidence, our_share_pct, "hybrids"; its services are mapped.
export function cleanVolumePotential(b = {}, resolve = new Map()) {
  if (b.services !== undefined && b.services !== null && (typeof b.services !== "object" || Array.isArray(b.services))) fail("Bad services");
  const { services, unknown } = normalizeServices(b.services);
  if (unknown.length) fail("Unknown service");
  const lines = [];
  if (b.lines !== undefined && b.lines !== null) {
    if (!Array.isArray(b.lines)) fail("Bad lines");
    const sent = new Set();
    for (const l of b.lines) {
      const sentId = Number(l?.line_id);
      const lineId = resolve.get(sentId);
      if (!lineId) fail("Unknown product line");
      // a line deleted with nothing to move to (a turned-down waiting type): that row is dropped, the rest is saved
      if (lineId === DROP) continue;
      if (l.amount === null || l.amount === undefined || l.amount === "") continue;
      const amount = Number(l.amount);
      if (!Number.isFinite(amount) || amount < 0 || amount > MAX_LITRES) fail("Bad amount");
      if (amount === 0) continue;
      if (sent.has(sentId)) fail("A product line twice");
      sent.add(sentId);
      // two lines sent that were merged into one since (an old phone): their litres are added up
      const same = lines.find((x) => x.line_id === lineId);
      if (same) same.amount = Math.min(MAX_LITRES, Math.round((same.amount + amount) * 10) / 10);
      else lines.push({ line_id: lineId, amount: Math.round(amount * 10) / 10 });
    }
  }
  let total;
  if (b.total_l !== undefined) {
    if (b.total_l === null || b.total_l === "") total = null;
    else {
      total = Number(b.total_l);
      if (!Number.isFinite(total) || total < 0 || total > MAX_LITRES) fail("Bad total");
      total = Math.round(total * 10) / 10;
    }
  }
  return {
    cars_per_month: intOrNull(b.cars_per_month, MAX_CARS_MONTH, "cars per month"),
    bays: intOrNull(b.bays, MAX_BAYS, "bays"),
    vehicle_mix: pickVehicles(b.vehicle_mix),
    // an old phone's one "agri / construction" tile (no tractors / construction of its own): the save keeps the split already stored
    old_agri_tile: Array.isArray(b.vehicle_mix) && b.vehicle_mix.includes("agri_construction") && !b.vehicle_mix.some((k) => OLD_SPLIT.includes(k)),
    services,
    lines,
    // the new sheet sends every oil type row it shows: the customer's lines are replaced as a whole (the old sheet: only the lines it showed)
    all_lines: b.all_lines === true,
    total,
    // the total sent is the sheet's estimate from the cars (not typed): kept so the sheet shows it as an estimate next time
    oil_estimate: b.total_estimated === true && total != null ? total : null,
    client_ref: typeof b.client_ref === "string" && b.client_ref.length <= 80 ? b.client_ref : null,
    // when the rep pressed Save (an offline save arrives later): an older save never overwrites a newer monthly need
    captured_at: parseCapturedAt(b.captured_at),
  };
}

// Everything the card and the sheet show. `profile` is null when never filled. Each line comes with its name and unit (the sheet shows a
// customer's oil types even when the line is switched off or another rep's still waiting one). total_is_estimate: the saved total is the
// sheet's estimate from the cars (shown faded, still following the cars).
export async function loadVolumePotential(customerId, db = pool) {
  // one at a time: inside a save `db` is the transaction's single client, which must not run two queries at once
  const queries = [
    () => db.query(
      `SELECT p.cars_per_month, p.bays, p.vehicle_mix, p.services, p.oil_estimate_l::float8 AS oil_estimate_l, p.updated_at,
              COALESCE(p.captured_at, p.updated_at) AS captured_at, COALESCE(u.name_hy, u.name) AS updated_by_name
       FROM volume_potential_profiles p LEFT JOIN users u ON u.id = p.updated_by WHERE p.customer_id = $1`,
      [customerId]
    ),
    () => db.query(
      `SELECT a.line_id, a.amount_month::float8 AS amount, l.name_en, l.name_hy, l.unit, l.status
         FROM volume_potential_amounts a JOIN volume_potential_lines l ON l.id = a.line_id
        WHERE a.customer_id = $1 ORDER BY l.sort_order, l.id`,
      [customerId]
    ),
    () => db.query("SELECT expected_volume_l::float8 AS total_l, expected_volume_at FROM customers WHERE id = $1", [customerId]),
  ];
  const results = db === pool ? await Promise.all(queries.map((q) => q())) : [await queries[0](), await queries[1](), await queries[2]()];
  const [{ rows: [row] }, { rows: lines }, { rows: [c] }] = results;
  // saved before migration 249 by a server still on the old version: shown the new way
  const profile = row ? { ...row, services: normalizeServices(row.services).services, vehicle_mix: withOldVehicleKeys(normalizeVehicles(row.vehicle_mix ?? []).filter((v) => VEHICLES.includes(v))) } : null;
  const total = c?.total_l ?? null;
  return {
    profile,
    lines,
    total_l: total,
    total_at: c?.expected_volume_at ?? null,
    total_is_estimate: profile?.oil_estimate_l != null && total != null && Number(profile.oil_estimate_l) === Number(total),
  };
}

const snapshot = (v) => ({
  profile: v.profile ? { cars_per_month: v.profile.cars_per_month, bays: v.profile.bays, vehicle_mix: v.profile.vehicle_mix, services: v.profile.services, oil_estimate_l: v.profile.oil_estimate_l } : null,
  lines: v.lines.map((l) => ({ line_id: l.line_id, amount: l.amount })).sort((a, b) => a.line_id - b.line_id),
  total_l: v.total_l,
});

// One save: the profile, the lines (replaced as a whole) and, when sent, the total monthly need; plus the history row. A save sent again
// from the offline queue (same client_ref) changes nothing.
export async function saveVolumePotential(customerId, userId, body, db = pool) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // the lines are read (and held) inside the transaction: a line deleted in Settings at this moment moves its litres either before this
    // save (and the save follows it) or after it (and moves this save's litres too), never leaving litres on a deleted line
    const v = cleanVolumePotential(body, await lineResolver(client, { lock: true }));
    await client.query("SELECT id FROM customers WHERE id = $1 FOR UPDATE", [customerId]);
    if (v.client_ref) {
      const { rowCount } = await client.query("SELECT 1 FROM volume_potential_history WHERE client_ref = $1", [v.client_ref]);
      if (rowCount) {
        await client.query("ROLLBACK");
        return { ...(await loadVolumePotential(customerId, db)), duplicate: true };
      }
    }
    const before = await loadVolumePotential(customerId, client);
    // an offline save pressed before the stored record was last changed (by someone else, or by a later save that arrived first) changes
    // nothing: the newer profile, lines and total stay; the history keeps the row, marked superseded (Codex review, 2026-11-17)
    if (v.captured_at && before.profile?.captured_at && new Date(before.profile.captured_at) > new Date(v.captured_at)) {
      await client.query("INSERT INTO volume_potential_history (customer_id, changed_by, before, after, client_ref) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)", [
        customerId,
        userId,
        JSON.stringify(snapshot(before)),
        JSON.stringify({ ...snapshot(before), superseded: true }),
        v.client_ref,
      ]);
      await client.query("COMMIT");
      return { ...before, superseded: true };
    }
    if (v.old_agri_tile) v.vehicle_mix = keepStoredSplit(v.vehicle_mix, before.profile?.vehicle_mix ?? []);
    await client.query(
      `INSERT INTO volume_potential_profiles (customer_id, cars_per_month, bays, vehicle_mix, services, oil_estimate_l, updated_by, updated_at, captured_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, now(), COALESCE($8::timestamptz, now()))
       ON CONFLICT (customer_id) DO UPDATE SET cars_per_month = EXCLUDED.cars_per_month, bays = EXCLUDED.bays, vehicle_mix = EXCLUDED.vehicle_mix,
         services = EXCLUDED.services, oil_estimate_l = EXCLUDED.oil_estimate_l, updated_by = EXCLUDED.updated_by, updated_at = now(),
         captured_at = EXCLUDED.captured_at`,
      [customerId, v.cars_per_month, v.bays, v.vehicle_mix, JSON.stringify(v.services), v.oil_estimate, userId, v.captured_at]
    );
    // the new sheet sends every row it shows: all the customer's lines are replaced. The old sheet showed the lines in use only: a
    // switched-off line's amount, and another rep's waiting line, are kept unless the save sends that line (review, 2026-11-17)
    await client.query(
      v.all_lines
        ? "DELETE FROM volume_potential_amounts WHERE customer_id = $1"
        : `DELETE FROM volume_potential_amounts WHERE customer_id = $1
             AND (line_id = ANY($2::int[]) OR line_id IN (SELECT id FROM volume_potential_lines WHERE active AND (status = 'approved' OR requested_by = $3)))`,
      v.all_lines ? [customerId] : [customerId, v.lines.map((l) => l.line_id), userId]
    );
    for (const l of v.lines) {
      await client.query("INSERT INTO volume_potential_amounts (customer_id, line_id, amount_month) VALUES ($1, $2, $3)", [customerId, l.line_id, l.amount]);
    }
    // the total is the customer's whole monthly need (the funnel's stage 4 reads it): written, and dated, when a number is sent; a blank box
    // leaves it as it is (never blanks the funnel's number); an offline save never overwrites a number written after the rep pressed Save
    if (v.total !== undefined && v.total !== null) {
      await client.query(
        `UPDATE customers SET expected_volume_l = $2, expected_volume_at = COALESCE($4::timestamptz, now()), expected_volume_by = $3
         WHERE id = $1 AND (expected_volume_at IS NULL OR expected_volume_at <= COALESCE($4::timestamptz, now()))`,
        [customerId, v.total, userId, v.captured_at]
      );
    }
    const after = await loadVolumePotential(customerId, client);
    await client.query("INSERT INTO volume_potential_history (customer_id, changed_by, before, after, client_ref) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)", [
      customerId,
      userId,
      before.profile || before.lines.length || before.total_l != null ? JSON.stringify(snapshot(before)) : null,
      JSON.stringify(snapshot(after)),
      v.client_ref,
    ]);
    await client.query("COMMIT");
    return after;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function volumePotentialHistory(customerId, db = pool) {
  const { rows } = await db.query(
    `SELECT h.id, h.changed_at, COALESCE(u.name_hy, u.name) AS changed_by_name, h.before, h.after
     FROM volume_potential_history h LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.customer_id = $1 ORDER BY h.changed_at DESC, h.id DESC LIMIT 50`,
    [customerId]
  );
  return rows;
}
