// Whose a sales direction, or a single client, is on a given day: the ONE place that says so (docs/staff-roadmap.md, step B; owner,
// 2026-12-06: "Admin records sales channel in separate field, then user can record elsewhere. Maybe they can conflict"; "I can also give
// one sales channel or some clients to another sales rep lets say from 17/12/26").
// A row = person + direction (or client) + from day + to day (empty = still theirs). Pay counts a payment or a sale for the person whose
// row covers its day. A direction normally belongs to one person at a time: giving it to somebody else asks first -- move it (the
// previous person's row ends the day before) or count it for both (a manager above a rep).
// Owner, 2026-12-22 (plan D1a): ONE rep per channel per period. "Count for both" is refused for a channel ({ error: "one_rep_per_channel" });
// the database refuses it too (migration 263, trigger staff_assignments_one_rep, SQLSTATE KD001). A single client can still be shared
// until those rows are moved into a channel (D1e).
import { pool } from "../db/pool.js";
import { logStaffChange } from "./staffAudit.js";
import { basisOnSql } from "../money/payRules.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COLS = "a.id, a.staff_id, a.channel_code, a.erp_customer_id, a.from_date::text AS from_date, a.to_date::text AS to_date";
const dayBefore = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
// a real calendar day ("2026-02-31" is not one: JavaScript would roll it over into March)
export function isDay(v) {
  if (typeof v !== "string" || !DATE.test(v) || v < "1990-01-01") return false;
  const at = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === v;
}

// Every row of the given people (all people when ids is null), oldest first, with the direction's or the client's name.
export async function assignmentsOf(ids = null, db = pool) {
  const { rows } = await db.query(
    `SELECT ${COLS}, c.name AS channel_name, cu.name AS customer_name
       FROM staff_assignments a
       LEFT JOIN sales_channels c ON channel_key(c.code) = channel_key(a.channel_code)
       LEFT JOIN customers cu ON cu.erp_customer_id = a.erp_customer_id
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

// A row that keeps a second rep off a channel, as the 409 one_rep_per_channel answer lists it (the screen offers to end it the day before):
// row id, person, dates, and whether the person has left by that day.
const blocker = (a, from) => ({
  id: a.id, staff_id: a.staff_id, name: a.name, from_date: a.from_date, to_date: a.to_date,
  inactive: a.active === false || (a.end_date != null && a.end_date < from),
});

/**
 * The channel rows that share a day with from..to (to = null: open), but row exceptId / person exceptStaff: what keeps one more rep off
 * the channel then. Used when the database refused a write (trigger staff_assignments_one_rep, KD001) to say by whom.
 */
export async function channelBlockers(db, { channel, from, to = null, exceptId = null, exceptStaff = null }) {
  const { rows } = await db.query(
    `SELECT ${COLS}, s.name, s.active, s.end_date::text AS end_date FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
      WHERE a.channel_code IS NOT NULL AND channel_key(a.channel_code) = channel_key($1)
        AND a.from_date <= COALESCE($3::date, 'infinity'::date) AND COALESCE(a.to_date, 'infinity'::date) >= $2::date
        AND ($4::int IS NULL OR a.id <> $4) AND ($5::int IS NULL OR a.staff_id <> $5)
      ORDER BY a.from_date, a.id`,
    [String(channel ?? ""), from, to, exceptId, exceptStaff]
  );
  return rows.map((a) => blocker(a, from));
}
// the same for a change of row id to the last day `to` (null: open)
export async function rowBlockers(db, id, to) {
  const { rows } = await db.query("SELECT channel_code, from_date::text AS from_date FROM staff_assignments WHERE id = $1", [id]);
  if (!rows[0]?.channel_code) return [];
  return channelBlockers(db, { channel: rows[0].channel_code, from: rows[0].from_date, to, exceptId: id });
}

// A row is about a direction or about one client: which column holds its key, what the History calls it, and how the key reads there.
const kindOf = (a) => (a.erp_customer_id != null ? "client" : "channel");
// one comparison rule for channel text (migration 263 channel_key = channelHistoryRules.sameChannelKey): case, outer and double spaces ignored
const SAME = { channel: "channel_key(a.channel_code) = channel_key($1)", client: "a.erp_customer_id = $1" };
const keyOf = (a) => a.erp_customer_id ?? a.channel_code;
const logged = (a, name = a.customer_name) => (kindOf(a) === "client" ? { client: a.erp_customer_id, client_name: name ?? null } : { channel: a.channel_code });

/** A channel's rows that still run on or after `from` (locked), as endRowsFrom takes them. Run inside the caller's transaction. */
export async function liveChannelRows(db, channel, from) {
  const { rows } = await db.query(
    `SELECT ${COLS}, s.name FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
      WHERE a.channel_code IS NOT NULL AND channel_key(a.channel_code) = channel_key($1) AND (a.to_date IS NULL OR a.to_date >= $2)
      ORDER BY a.from_date, a.id FOR UPDATE OF a`,
    [String(channel ?? ""), from]
  );
  return rows;
}

/**
 * Ends rows (as read by giveAssignment: COLS + s.name) from a day on: a row that only starts on or after the day is not theirs any more
 * at all (removed); an earlier one ends the day before. Each is logged in the person's History. Run inside the caller's transaction.
 * name = the channel's / client's name for the History; movedTo = who (or what) has it from that day. -> { ended, removed }
 */
export async function endRowsFrom(db, rows, from, { name, movedTo, actor }) {
  const out = { ended: 0, removed: 0 };
  for (const a of rows) {
    const kind = kindOf(a);
    if (a.from_date >= from) await db.query("DELETE FROM staff_assignments WHERE id = $1", [a.id]);
    else await db.query("UPDATE staff_assignments SET to_date = $2 WHERE id = $1", [a.id, dayBefore(from)]);
    out[a.from_date >= from ? "removed" : "ended"] += 1;
    await logStaffChange(db, {
      staffId: a.staff_id, staffName: a.name, action: `${kind}_ended`,
      before: { ...logged(a, name), from_date: a.from_date, to_date: a.to_date },
      after: a.from_date >= from ? null : { ...logged(a, name), from_date: a.from_date, to_date: dayBefore(from), moved_to: movedTo },
      actor,
    });
  }
  return out;
}

/**
 * Gives a direction (channel) or one client (customer = its ERP id) to a person from a day on. Run inside the caller's transaction.
 * A client row beats the direction rows: that client's payments and sales count for the person named on it, whoever has the direction.
 * mode: undefined = ask when somebody else has it then; "move" = theirs ends the day before; "share" = both count.
 * replace (with "move"): only that Staff person's rows end, anybody else's (a manager sharing it) stay (0 = nobody's).
 * -> { id } | { error: "unknown_channel" | "unknown_customer" | "already" | "bad_date" } | { error: "one_rep_per_channel", taken } | { taken: [{ staff_id, name, from_date, to_date }], through? }
 *    (through: nobody has the client by name, but these people have its direction and lose the client's money from that day)
 */
export async function giveAssignment(db, { staff, channel, customer, from, mode, replace, actor }) {
  if (!isDay(from)) return { error: "bad_date" };
  const kind = customer != null && customer !== "" ? "client" : "channel";
  // the direction's (the client's) own row is locked first: two people giving the same one at once go one after the other, so the
  // second one sees the first one's row (locking only the rows found would miss a row that did not exist yet)
  const { rows: known } = kind === "client"
    ? await db.query("SELECT erp_customer_id AS key, name, sales_channel FROM customers WHERE erp_customer_id = trim($1) FOR NO KEY UPDATE", [String(customer)])
    : await db.query("SELECT code AS key, name FROM sales_channels WHERE channel_key(code) = channel_key($1) ORDER BY code LIMIT 1 FOR NO KEY UPDATE", [String(channel ?? "")]);
  if (!known[0]) return { error: kind === "client" ? "unknown_customer" : "unknown_channel" };
  const key = known[0].key;
  // its rows that still run on or after `from`
  const { rows: live } = await db.query(
    `SELECT ${COLS}, s.name, s.active, s.end_date::text AS end_date FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
      WHERE ${SAME[kind]} AND (a.to_date IS NULL OR a.to_date >= $2) ORDER BY a.from_date, a.id FOR UPDATE OF a`,
    [key, from]
  );
  if (live.some((a) => a.staff_id === staff.id)) return { error: "already" };
  if (live.length && mode !== "move" && mode !== "share") {
    return { taken: live.map((a) => ({ staff_id: a.staff_id, name: a.name, from_date: a.from_date, to_date: a.to_date })) };
  }
  // one rep per channel: every row that would still share a day with the new (open) row -- all of them for "share", the rows of the
  // people not replaced for a "move" of one person's rows
  if (kind === "channel" && live.length) {
    const stays = mode === "move" ? (replace != null ? live.filter((a) => a.staff_id !== Number(replace)) : []) : live;
    if (stays.length) return { error: "one_rep_per_channel", taken: stays.map((a) => blocker(a, from)) };
  }
  // A client nobody has by name still counts for whoever has its direction: giving it takes it out of their pay from that day, so it
  // is asked first (said by name), and written in their History too.
  let through = [];
  if (kind === "client" && !live.length && known[0].sales_channel) {
    ({ rows: through } = await db.query(
      `SELECT ${COLS}, s.name FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
        WHERE channel_key(a.channel_code) = channel_key($1) AND (a.to_date IS NULL OR a.to_date >= $2) AND a.staff_id <> $3
          AND s.commission_all_channels IS NOT TRUE AND ${basisOnSql("s", "GREATEST(a.from_date, $2::date)")} <> 'none'
        ORDER BY a.from_date, a.id`,
      [known[0].sales_channel, from, staff.id]
    ));
    if (through.length && mode !== "move" && mode !== "share") {
      return { taken: through.map((a) => ({ staff_id: a.staff_id, name: a.name, from_date: a.from_date, to_date: a.to_date })), through: true };
    }
    for (const a of through) {
      const day = a.from_date > from ? a.from_date : from;
      await logStaffChange(db, {
        staffId: a.staff_id, staffName: a.name, action: "client_ended",
        before: { client: key, client_name: known[0].name, from_date: a.from_date, to_date: a.to_date },
        after: { client: key, client_name: known[0].name, from_date: a.from_date, to_date: dayBefore(day), moved_to: staff.name },
        actor,
      });
    }
  }
  if (mode === "move") {
    const ending = replace != null ? live.filter((a) => a.staff_id === Number(replace)) : live;
    await endRowsFrom(db, ending, from, { name: known[0].name, movedTo: staff.name, actor });
  }
  const { rows } = await db.query(
    `INSERT INTO staff_assignments (staff_id, ${kind === "client" ? "erp_customer_id" : "channel_code"}, from_date, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
    [staff.id, key, from, actor?.id ?? null]
  );
  const made = kind === "client" ? { erp_customer_id: key } : { channel_code: key };
  await logStaffChange(db, { staffId: staff.id, staffName: staff.name, action: `${kind}_given`, after: { ...logged(made, known[0].name), from_date: from, to_date: null }, actor });
  return { id: rows[0].id };
}

/**
 * Sets the last day of a row (to = null: still theirs) or removes the row (a mistake). Run inside the caller's transaction.
 * A longer row (a later last day, or "still theirs" again) that runs into somebody else's row asks first, as giving does: mode "share".
 * -> { ok, staff_id } | { error: "not_found" | "bad_date" | "already" } | { error: "one_rep_per_channel", taken } | { taken: [...] }
 */
export async function changeAssignment(db, id, { to, remove = false, mode, actor }) {
  const { rows } = await db.query(
    `SELECT ${COLS}, s.name, cu.name AS customer_name FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
       LEFT JOIN customers cu ON cu.erp_customer_id = a.erp_customer_id WHERE a.id = $1 FOR UPDATE OF a`,
    [id]
  );
  const a = rows[0];
  if (!a) return { error: "not_found" };
  const kind = kindOf(a);
  const before = { ...logged(a), from_date: a.from_date, to_date: a.to_date };
  if (remove) {
    await db.query("DELETE FROM staff_assignments WHERE id = $1", [id]);
    await logStaffChange(db, { staffId: a.staff_id, staffName: a.name, action: `${kind}_ended`, before, after: null, actor });
    return { ok: true, staff_id: a.staff_id };
  }
  if (to !== null && (!isDay(to) || to < a.from_date)) return { error: "bad_date" };
  // a longer row must not run into the person's own later row of the same direction / client
  const { rows: same } = await db.query(
    `SELECT a.id, a.staff_id, s.name, a.from_date::text AS from_date, a.to_date::text AS to_date, s.active, s.end_date::text AS end_date
       FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id WHERE ${SAME[kind]} AND a.id <> $2`,
    [keyOf(a), id]
  );
  if (same.some((o) => o.staff_id === a.staff_id && overlaps(o.from_date, o.to_date, a.from_date, to))) return { error: "already" };
  if (to === a.to_date) return { ok: true, staff_id: a.staff_id };
  if (a.to_date && (to === null || to > a.to_date)) {
    // the days added (after the old last day, up to the new one) that somebody else has
    const others = same.filter((o) => o.staff_id !== a.staff_id && (!o.to_date || o.to_date > a.to_date) && (to === null || o.from_date <= to));
    // a channel: never for both (one rep per channel); a client: asked first, "share" counts it for both
    if (others.length && kind === "channel" && mode === "share") return { error: "one_rep_per_channel", taken: others.map((o) => blocker(o, a.from_date)) };
    if (others.length && mode !== "share") return { taken: others.map(({ active: _a, end_date: _e, ...o }) => o) };
  }
  await db.query("UPDATE staff_assignments SET to_date = $2 WHERE id = $1", [id, to]);
  await logStaffChange(db, { staffId: a.staff_id, staffName: a.name, action: `${kind}_ended`, before, after: { ...before, to_date: to }, actor });
  return { ok: true, staff_id: a.staff_id };
}
