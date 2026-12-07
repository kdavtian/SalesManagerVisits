// Whose a sales direction (later: a single client) is on a given day: the ONE place that says so (docs/staff-roadmap.md, step B; owner,
// 2026-12-06: "Admin records sales channel in separate field, then user can record elsewhere. Maybe they can conflict"; "I can also give
// one sales channel or some clients to another sales rep lets say from 17/12/26").
// A row = person + direction (or client) + from day + to day (empty = still theirs). Pay counts a payment or a sale for the person whose
// row covers its day. A direction normally belongs to one person at a time: giving it to somebody else asks first -- move it (the
// previous person's row ends the day before) or count it for both (a manager above a rep).
import { pool } from "../db/pool.js";
import { logStaffChange } from "./staffAudit.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COLS = "a.id, a.staff_id, a.channel_code, a.erp_customer_id, a.from_date::text AS from_date, a.to_date::text AS to_date";
const dayBefore = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
// a real calendar day ("2026-02-31" is not one: JavaScript would roll it over into March)
export function isDay(v) {
  if (typeof v !== "string" || !DATE.test(v) || v < "1990-01-01") return false;
  const at = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === v;
}

// Every row of the given people (all people when ids is null), oldest first, with the direction's name.
export async function assignmentsOf(ids = null, db = pool) {
  const { rows } = await db.query(
    `SELECT ${COLS}, c.name AS channel_name
       FROM staff_assignments a LEFT JOIN sales_channels c ON lower(c.code) = lower(a.channel_code)
      WHERE $1::int[] IS NULL OR a.staff_id = ANY($1)
      ORDER BY a.from_date, a.id`,
    [ids]
  );
  return rows;
}

// Do two day ranges share a day? (to = null: open-ended)
const overlaps = (aFrom, aTo, bFrom, bTo) => (!aTo || aTo >= bFrom) && (!bTo || bTo >= aFrom);
// The rows of `list` that cover at least one day of from..to.
export const coveringRows = (list, from, to) => list.filter((a) => overlaps(a.from_date, a.to_date, from, to));

/**
 * Gives a direction to a person from a day on. Run inside the caller's transaction.
 * mode: undefined = ask when somebody else has it then; "move" = theirs ends the day before; "share" = both count.
 * -> { id } | { error: "unknown_channel" | "already" | "bad_date" } | { taken: [{ staff_id, name, from_date, to_date }] }
 */
export async function giveChannel(db, { staff, channel, from, mode, actor }) {
  if (!isDay(from)) return { error: "bad_date" };
  // the direction's own row is locked first: two people giving the same direction at once go one after the other, so the second one
  // sees the first one's row (locking only the rows found would miss a row that did not exist yet)
  const { rows: known } = await db.query("SELECT code FROM sales_channels WHERE lower(code) = lower(trim($1)) FOR UPDATE", [String(channel ?? "")]);
  if (!known[0]) return { error: "unknown_channel" };
  const code = known[0].code;
  // the rows of this direction that still run on or after `from`
  const { rows: live } = await db.query(
    `SELECT ${COLS}, s.name FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
      WHERE lower(a.channel_code) = lower($1) AND (a.to_date IS NULL OR a.to_date >= $2) ORDER BY a.from_date, a.id FOR UPDATE OF a`,
    [code, from]
  );
  if (live.some((a) => a.staff_id === staff.id)) return { error: "already" };
  if (live.length && mode !== "move" && mode !== "share") {
    return { taken: live.map((a) => ({ staff_id: a.staff_id, name: a.name, from_date: a.from_date, to_date: a.to_date })) };
  }
  if (mode === "move") {
    for (const a of live) {
      // a row that only starts on or after the day is not theirs any more at all; an earlier one ends the day before
      if (a.from_date >= from) await db.query("DELETE FROM staff_assignments WHERE id = $1", [a.id]);
      else await db.query("UPDATE staff_assignments SET to_date = $2 WHERE id = $1", [a.id, dayBefore(from)]);
      await logStaffChange(db, {
        staffId: a.staff_id, staffName: a.name, action: "channel_ended",
        before: { channel: a.channel_code, from_date: a.from_date, to_date: a.to_date },
        after: a.from_date >= from ? null : { channel: a.channel_code, from_date: a.from_date, to_date: dayBefore(from), moved_to: staff.name },
        actor,
      });
    }
  }
  const { rows } = await db.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date, created_by) VALUES ($1, $2, $3, $4) RETURNING id", [staff.id, code, from, actor?.id ?? null]);
  await logStaffChange(db, { staffId: staff.id, staffName: staff.name, action: "channel_given", after: { channel: code, from_date: from, to_date: null }, actor });
  return { id: rows[0].id };
}

/**
 * Sets the last day of a row (to = null: still theirs) or removes the row (a mistake). Run inside the caller's transaction.
 * A longer row (a later last day, or "still theirs" again) that runs into somebody else's row asks first, as giving does: mode "share".
 * -> { ok, staff_id } | { error: "not_found" | "bad_date" | "already" } | { taken: [...] }
 */
export async function changeAssignment(db, id, { to, remove = false, mode, actor }) {
  const { rows } = await db.query(`SELECT ${COLS}, s.name FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id WHERE a.id = $1 FOR UPDATE OF a`, [id]);
  const a = rows[0];
  if (!a) return { error: "not_found" };
  const before = { channel: a.channel_code, from_date: a.from_date, to_date: a.to_date };
  if (remove) {
    await db.query("DELETE FROM staff_assignments WHERE id = $1", [id]);
    await logStaffChange(db, { staffId: a.staff_id, staffName: a.name, action: "channel_ended", before, after: null, actor });
    return { ok: true, staff_id: a.staff_id };
  }
  if (to !== null && (!isDay(to) || to < a.from_date)) return { error: "bad_date" };
  // a longer row must not run into the person's own later row of the same direction
  const { rows: own } = await db.query(
    "SELECT from_date::text AS from_date, to_date::text AS to_date FROM staff_assignments WHERE staff_id = $1 AND lower(channel_code) = lower($2) AND id <> $3",
    [a.staff_id, a.channel_code, id]
  );
  if (own.some((o) => overlaps(o.from_date, o.to_date, a.from_date, to))) return { error: "already" };
  if (to === a.to_date) return { ok: true, staff_id: a.staff_id };
  if (a.to_date && (to === null || to > a.to_date) && mode !== "share") {
    // the days added: after the old last day, up to the new one
    const { rows: others } = await db.query(
      `SELECT x.staff_id, s.name, x.from_date::text AS from_date, x.to_date::text AS to_date
         FROM staff_assignments x JOIN staff_members s ON s.id = x.staff_id
        WHERE lower(x.channel_code) = lower($1) AND x.staff_id <> $2 AND (x.to_date IS NULL OR x.to_date > $3) AND ($4::date IS NULL OR x.from_date <= $4)`,
      [a.channel_code, a.staff_id, a.to_date, to]
    );
    if (others.length) return { taken: others };
  }
  await db.query("UPDATE staff_assignments SET to_date = $2 WHERE id = $1", [id, to]);
  await logStaffChange(db, { staffId: a.staff_id, staffName: a.name, action: "channel_ended", before, after: { ...before, to_date: to }, actor });
  return { ok: true, staff_id: a.staff_id };
}
