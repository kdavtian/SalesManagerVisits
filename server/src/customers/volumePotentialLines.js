// The oil types (product lines) of the customer volume potential (owner, 2026-11-17; Settings > Sales > "Potential product lines").
// 2026-12-13 (owner): a rep adds a new oil type on the sheet -- usable at once by them, waiting for management, who approve it or delete it
// in Settings (the competitor brands' pattern, field/competitorBrands.js); and a line switched off or deleted while customers have
// litres on it first moves those litres to a line management picks (summed per customer when both are there), in one transaction.
// A deleted line stays as a row (deleted_at, merged_into): old competitor prices and history keep its name. A save (open sheet, queued
// offline save, old phone) that still names a merged line -- deleted or switched off -- lands on the line it was merged into; one that
// names a line deleted with nothing to move (a turned-down waiting type) drops that row and saves the rest.
import { pool } from "../db/pool.js";
import { nameKey } from "../shared/nameKey.js";

export class VolumePotentialError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

const GROUPS = ["pcmo", "hdeo", "transmission", "ev", "coolant", "brake", "grease", "other"];
const COLS = "id, code, group_key, name_en, name_hy, unit, castrol_hint, sort_order, active, status, requested_by, requested_at";

// The lines a person may pick on the sheet: switched on, not deleted, approved or added by them and still waiting.
// all (management, Settings): every line not deleted, the waiting ones first, with how many customers have litres on each.
export async function activeLines(db = pool, { all = false, userId = null } = {}) {
  if (all) {
    const { rows } = await db.query(
      `SELECT ${COLS.split(", ").map((c) => `l.${c}`).join(", ")}, COALESCE(u.name_hy, u.name) AS requested_by_name,
              (SELECT COUNT(*)::int FROM volume_potential_amounts a WHERE a.line_id = l.id) AS customers
         FROM volume_potential_lines l LEFT JOIN users u ON u.id = l.requested_by
        WHERE l.deleted_at IS NULL
        ORDER BY l.status = 'pending' DESC, l.sort_order, l.id`
    );
    return rows;
  }
  const { rows } = await db.query(
    `SELECT ${COLS} FROM volume_potential_lines
      WHERE active AND deleted_at IS NULL AND (status = 'approved' OR requested_by = $1)
      ORDER BY sort_order, id`,
    [userId]
  );
  return rows;
}

// Pure: rows { id, deleted_at, merged_into } -> Map line id -> the line its litres and sales count on, or DROP.
// A line merged into another (deleted, or switched off with its customers moved) follows merged_into to the end; a line deleted with
// nothing to follow, a chain that ends on a deleted line or a cycle -> DROP. A line switched off without a merge stays itself.
// the live line a line's customers' litres now sit on (followMerges), by code; null when the line is gone with nothing to follow.
// For readers of the potential amounts (the product's Market card); price comparisons keep the original line on purpose.
export async function liveLineIdForCode(db, code) {
  const { rows } = await db.query("SELECT id, code, deleted_at, merged_into FROM volume_potential_lines");
  const own = rows.find((r) => r.code === code);
  if (!own) return null;
  const to = followMerges(rows).get(own.id);
  return to == null || to === DROP ? null : to;
}
export const DROP = "drop";
export function followMerges(rows) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map();
  for (const r of rows) {
    let cur = r;
    const seen = new Set();
    while (cur && cur.merged_into != null && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.merged_into);
    }
    const ends = cur && cur.merged_into == null && !cur.deleted_at;
    out.set(r.id, ends ? cur.id : DROP);
  }
  return out;
}

// line id -> the line a save puts its litres on (followMerges); lines that do not exist are not in the map.
export async function lineResolver(db = pool, { lock = false } = {}) {
  const { rows } = await db.query(`SELECT id, deleted_at, merged_into FROM volume_potential_lines${lock ? " FOR SHARE" : ""}`);
  return followMerges(rows);
}

// The catalogue (management): change a line, or add one (approved at once). A code never changes (it is the line's key). A line that
// customers have litres on is not switched off here: mergeLine moves them first (409 needs_merge).
export async function saveLine(id, b, db = pool) {
  const name_en = String(b?.name_en ?? "").trim().slice(0, 80);
  const name_hy = String(b?.name_hy ?? "").trim().slice(0, 80);
  if (!name_en || !name_hy) throw new VolumePotentialError("Both names are required");
  const unit = b?.unit === "kg" ? "kg" : "L";
  const hint = String(b?.castrol_hint ?? "").trim().slice(0, 80) || null;
  const sort = Number.isInteger(Number(b?.sort_order)) ? Math.max(-1e6, Math.min(1e6, Number(b.sort_order))) : 0; // INTEGER column
  const active = b?.active !== false;
  if (id) {
    if (!active) {
      const n = await customersOn(id, db);
      if (n > 0) throw new VolumePotentialError("Customers have litres on this line: pick the line to move them to", 409, { needs_merge: true, customers: n });
    }
    const { rows: [r] } = await db.query(
      `UPDATE volume_potential_lines SET name_en = $2, name_hy = $3, unit = $4, castrol_hint = $5, sort_order = $6, active = $7,
           merged_into = CASE WHEN $7 THEN NULL ELSE merged_into END, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
      [id, name_en, name_hy, unit, hint, sort, active]
    );
    if (!r) throw new VolumePotentialError("Line not found", 404);
    return r;
  }
  const group = GROUPS.includes(b?.group_key) ? b.group_key : "other";
  const { rows: [r] } = await db.query(
    `INSERT INTO volume_potential_lines (code, group_key, name_en, name_hy, unit, castrol_hint, sort_order, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [newCode(), group, name_en, name_hy, unit, hint, sort, active]
  );
  return r;
}

const newCode = () => `custom_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const customersOn = async (id, db) => (await db.query("SELECT COUNT(*)::int AS n FROM volume_potential_amounts WHERE line_id = $1", [id])).rows[0].n;

// A rep adds an oil type on the sheet ("+ New oil type"). The same name already there (any case / spacing, either language): that line is
// returned and nothing new is asked. approve = added by management: approved at once. -> { line, created }
export async function requestLine(name, userId, { approve = false } = {}, db = pool) {
  const clean = String(name ?? "").normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 80);
  if (clean.length < 2) throw new VolumePotentialError("Write the oil type (2 letters or more)");
  const key = nameKey(clean);
  // only lines this rep can pick: in use and approved, or their own still waiting (not someone else's waiting or a switched-off one)
  const { rows: same } = await db.query(
    `SELECT ${COLS} FROM volume_potential_lines WHERE deleted_at IS NULL AND active AND (status = 'approved' OR requested_by = $1)`,
    [userId]
  );
  const found = same.find((l) => nameKey(l.name_hy) === key || nameKey(l.name_en) === key || nameKey(l.code) === key);
  if (found) return { line: found, created: false };
  const { rows: [r] } = await db.query(
    `INSERT INTO volume_potential_lines (code, group_key, name_en, name_hy, unit, sort_order, active, status, requested_by, requested_at, decided_by, decided_at)
     VALUES ($1, 'other', $2, $2, 'L', 900, true, $3, $4, now(), $5, $6) RETURNING ${COLS}`,
    [newCode(), clean, approve ? "approved" : "pending", userId, approve ? userId : null, approve ? new Date() : null]
  );
  return { line: r, created: true };
}

// Management approves a waiting line (every rep sees it from then on).
export async function approveLine(id, userId, db = pool) {
  const { rows: [r] } = await db.query(
    `UPDATE volume_potential_lines SET status = 'approved', decided_by = $2, decided_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'pending' AND deleted_at IS NULL RETURNING ${COLS}`,
    [id, userId]
  );
  if (!r) throw new VolumePotentialError("This line was already decided", 409);
  return r;
}

// Switch a line off (remove = false) or delete it (remove = true, also how a waiting line is turned down). When customers have litres on it,
// `into` (another usable line of the same unit) is required and the litres move there -- added to what a customer already has on it --
// with the products management placed on it; one transaction. -> { moved: customers, summed: customers who had both }
export async function retireLine(id, { into = null, remove = false, userId = null } = {}, db = pool) {
  const client = db === pool ? await pool.connect() : db;
  const own = db === pool;
  try {
    if (own) await client.query("BEGIN");
    const ids = [id, into].filter((x) => x != null).sort((a, b) => a - b); // one lock order: two merges at once never deadlock
    const { rows } = await client.query("SELECT id, unit, active, status, deleted_at, merged_into FROM volume_potential_lines WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE", [ids]);
    const src = rows.find((r) => r.id === id);
    if (!src || src.deleted_at) throw new VolumePotentialError("Line not found", 404);
    const n = await customersOn(id, client);
    let moved = 0;
    let summed = 0;
    if (n > 0 || into != null) {
      const dst = rows.find((r) => r.id === into);
      if (into == null) throw new VolumePotentialError("Customers have litres on this line: pick the line to move them to", 409, { needs_merge: true, customers: n });
      if (into === id || !dst || dst.deleted_at || !dst.active || dst.status !== "approved" || dst.merged_into === id) throw new VolumePotentialError("Pick another line that is in use");
      if (dst.unit !== src.unit) throw new VolumePotentialError("Pick a line with the same unit (L / kg)");
      ({ rows: [{ n: summed }] } = await client.query(
        `SELECT COUNT(*)::int AS n FROM volume_potential_amounts a JOIN volume_potential_amounts b ON b.customer_id = a.customer_id AND b.line_id = $2 WHERE a.line_id = $1`,
        [id, into]
      ));
      ({ rowCount: moved } = await client.query(
        `INSERT INTO volume_potential_amounts (customer_id, line_id, amount_month)
         SELECT customer_id, $2, amount_month FROM volume_potential_amounts WHERE line_id = $1
         ON CONFLICT (customer_id, line_id) DO UPDATE SET amount_month = LEAST(1000000, volume_potential_amounts.amount_month + EXCLUDED.amount_month)`,
        [id, into]
      ));
      await client.query("DELETE FROM volume_potential_amounts WHERE line_id = $1", [id]);
      // older lines merged into it follow; the target is a live end (never a cycle). The products management placed on it
      // (volume_potential_sku_map) stay on it: their sales follow the merge in volumeActuals.js, and the price index keeps them on the
      // line their competitor prices were recorded on.
      await client.query("UPDATE volume_potential_lines SET merged_into = $2 WHERE merged_into = $1", [id, into]);
      await client.query("UPDATE volume_potential_lines SET merged_into = NULL WHERE id = $1", [into]);
    }
    await client.query(
      `UPDATE volume_potential_lines SET active = false, merged_into = COALESCE($2, merged_into), deleted_at = CASE WHEN $3 THEN now() ELSE deleted_at END,
         decided_by = CASE WHEN status = 'pending' THEN $4 ELSE decided_by END, decided_at = CASE WHEN status = 'pending' THEN now() ELSE decided_at END,
         updated_at = now()
       WHERE id = $1`,
      [id, into, remove, userId]
    );
    if (own) await client.query("COMMIT");
    return { moved, summed };
  } catch (err) {
    if (own) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (own) client.release();
  }
}
