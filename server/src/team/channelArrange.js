// The "Channels & reps" screen (plan D1b, docs/data-simplification-plan.md Phase D; owner decisions 2026-12-23): the store. Every write
// runs in its own transaction and is logged in sales_channel_changes (migration 265). The rules are channelArrangeRules.js; who may call
// these is checked by the routes (routes/channels.js: canArrangeChannels, and canBackdateChannelMove for a customer move before today).
//
//   rename   the code changes too (owner's choice, knowing Excel must be renamed by hand): every copy of the code the APP keeps is
//            rewritten in one transaction (customers keep their periods: same days, new text). The Excel-fed tables are replaced by
//            every sync and are never rewritten here: the screen warns "Excel still uses OLD: N lines" until Excel is renamed.
//   merge    A into B from a day: A's customers move to B from that day (customer_channel_set), A's rep periods end the day before,
//            A is closed. Excel is renamed by the owner (the same warning).
//            A move or a merge from TOMORROW (the default while somebody holds the channel today) is only planned here
//            (channelMovePlans.js); the job applies it on the day (channelMovesDue.js).
//   give     a channel to a rep from a day: the Staff "move" (staffAssignments.giveAssignment): the holder on that day ends the day before.
//   move     some customers of a channel to another one from a day, all or none.
//   remove   only a channel nothing ever used; otherwise close (history kept).
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { setCustomerChannel } from "../customers/channelHistory.js";
import { sameChannelKey } from "../customers/channelHistoryRules.js";
import { supersedePending } from "../customers/pendingEdits.js";
import { giveAssignment, liveChannelRows, endRowsFrom, channelBlockers, isDay } from "./staffAssignments.js";
import { syncChannelOwners, afterSync } from "./channelOwners.js";
import { refreshChannelRules } from "../shared/salesChannelRules.js";
import { planMove, planMerge, redirectPlans, listPlans, plansPerChannel } from "./channelMovePlans.js";
import { normalizeCode, codeProblem, cleanName, isUnused, excelWarnings, laterDay, dayBefore, USAGE_KEYS } from "./channelArrangeRules.js";

// A refusal inside a transaction: thrown to roll everything back, answered as { error, ...extra }.
class Refused extends Error {
  constructor(error, extra = {}) {
    super(error);
    this.error = error;
    this.extra = extra;
  }
}
const refuse = (error, extra) => {
  throw new Refused(error, extra);
};
const ONE_REP_SQLSTATE = "KD001"; // migration 263, trigger staff_assignments_one_rep

// One transaction; a refusal or the database's one-rep refusal comes back as { error }. synced (from syncChannelOwners) re-reads the
// in-memory channel rules after the commit, as the Staff routes do.
export async function tx(fn) {
  const client = await pool.connect();
  let out;
  try {
    await client.query("BEGIN");
    out = await fn(client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err instanceof Refused) return { error: err.error, ...err.extra };
    if (err?.code === ONE_REP_SQLSTATE) return { error: "one_rep_per_channel" };
    // two people giving two channels the same code at once: the unique index of sales_channels answers
    if (err?.code === "23505" && err.table === "sales_channels") return { error: "code_exists" };
    throw err;
  } finally {
    client.release();
  }
  await afterSync(out?.synced);
  await refreshChannelRules().catch((err) => console.error("Sales direction rules could not be re-read:", err.message));
  return out;
}

export const setActor = (db, actor) => db.query("SELECT set_config('app.actor_id', $1, true)", [actor?.id ? String(actor.id) : ""]);

export async function logChannelChange(db, { kind, channelId = null, oldCode = null, newCode = null, from = null, reason = null, counts = {}, actor }) {
  await db.query(
    `INSERT INTO sales_channel_changes (kind, channel_id, old_code, new_code, from_date, reason, counts, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [kind, channelId, oldCode, newCode, from, reason ? String(reason).trim().slice(0, 500) : null, JSON.stringify(counts), actor?.id ?? null]
  );
}

// ---- reading ---------------------------------------------------------------------------------------------------------------------

// Map(channel key -> rows) of a "SELECT <text> AS v, count(*) AS n ... GROUP BY 1": grouped by the stored text first (cheap), then by
// the key as a person reads it (case, outer and double spaces ignored).
async function textCounts(db, sql, params = []) {
  const { rows } = await db.query(sql, params);
  const out = new Map();
  for (const r of rows) {
    const k = sameChannelKey(r.v);
    if (k) out.set(k, (out.get(k) ?? 0) + Number(r.n));
  }
  return out;
}

const EXCEL_SQL = [
  "SELECT sales_rep AS v, count(*) AS n FROM erp_order_lines WHERE sales_rep IS NOT NULL GROUP BY 1",
  "SELECT sales_rep AS v, count(*) AS n FROM cash_entries WHERE sales_rep IS NOT NULL GROUP BY 1",
  "SELECT assigned_sales_rep AS v, count(*) AS n FROM erp_customer_data WHERE assigned_sales_rep IS NOT NULL GROUP BY 1",
  "SELECT rep_name AS v, count(*) AS n FROM sales_performance WHERE rep_name IS NOT NULL GROUP BY 1",
  "SELECT channel_code AS v, count(*) AS n FROM perf_actuals_brand_monthly WHERE channel_code IS NOT NULL GROUP BY 1",
];
const sumMaps = (maps) => {
  const out = new Map();
  for (const m of maps) for (const [k, n] of m) out.set(k, (out.get(k) ?? 0) + n);
  return out;
};

// Everything that ever used each channel: { byKey: { customers, history, reps, payments, routes, excel } maps, plans: Map(id -> n) }
async function usageMaps(db) {
  // one after another: db can be a transaction client
  const customers = await textCounts(db, "SELECT sales_channel AS v, count(*) AS n FROM customers WHERE sales_channel IS NOT NULL GROUP BY 1");
  const history = await textCounts(db, "SELECT channel_code AS v, count(*) AS n FROM customer_channel_history GROUP BY 1");
  const reps = await textCounts(db, "SELECT channel_code AS v, count(*) AS n FROM staff_assignments WHERE channel_code IS NOT NULL GROUP BY 1");
  const payments = await textCounts(db, "SELECT sales_channel AS v, count(*) AS n FROM payments WHERE sales_channel IS NOT NULL GROUP BY 1");
  const routes = await textCounts(db, "SELECT sales_channel AS v, count(*) AS n FROM route_distribution WHERE sales_channel IS NOT NULL GROUP BY 1");
  const staff = await textCounts(
    db,
    `SELECT v, count(*) AS n FROM (
       SELECT channel AS v FROM staff_members WHERE channel IS NOT NULL
       UNION ALL SELECT unnest(COALESCE(commission_channels, '{}')) FROM staff_members
       UNION ALL SELECT unnest(commission_excluded) FROM staff_members) x GROUP BY 1`
  );
  const logins = await textCounts(db, "SELECT position AS v, count(*) AS n FROM users WHERE role = 'sales_manager' AND position IS NOT NULL GROUP BY 1");
  const editRequests = await textCounts(
    db,
    `SELECT changes->>'sales_channel' AS v, count(*) AS n FROM customer_edit_requests
      WHERE status = 'pending' AND jsonb_typeof(changes->'sales_channel') = 'string' GROUP BY 1`
  );
  const excelParts = [];
  for (const sql of EXCEL_SQL) excelParts.push(await textCounts(db, sql));
  const { rows: planRows } = await db.query(
    `SELECT channel_id, count(*)::int AS n FROM (
       SELECT channel_id FROM perf_plan_targets UNION ALL SELECT channel_id FROM perf_plan_brand_targets
       UNION ALL SELECT channel_id FROM perf_plan_comments UNION ALL SELECT channel_id FROM perf_plan_closed_snapshot) p
      WHERE channel_id IS NOT NULL GROUP BY 1`
  );
  return { customers, history, reps, payments, routes, staff, logins, edit_requests: editRequests, excel: sumMaps(excelParts), plans: new Map(planRows.map((r) => [r.channel_id, r.n])), moves: await plansPerChannel(db) };
}
const usageOf = (maps, channel) => {
  const k = sameChannelKey(channel.code);
  const u = {};
  for (const name of USAGE_KEYS) u[name] = maps[name].get(name === "plans" || name === "moves" ? channel.id : k) ?? 0; // those two by its id
  return u;
};

/** The screen: every channel as a card, the Excel warnings, the planned moves, the people a channel can be given to. */
export async function channelCards(db = pool, today = yerevanToday()) {
  const { rows: channels } = await db.query("SELECT id, code, name, active, display_order FROM sales_channels ORDER BY display_order, code");
  const { rows: periods } = await db.query(
    `SELECT a.id, a.staff_id, s.name, a.channel_code, a.from_date::text AS from_date, a.to_date::text AS to_date, s.active
       FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
      WHERE a.channel_code IS NOT NULL ORDER BY a.from_date, a.id`
  );
  const maps = await usageMaps(db);
  const byKey = new Map();
  for (const p of periods) {
    const k = sameChannelKey(p.channel_code);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push({ id: p.id, staff_id: p.staff_id, name: p.name, from_date: p.from_date, to_date: p.to_date, left: p.active === false });
  }
  const cards = channels.map((c) => {
    const list = byKey.get(sameChannelKey(c.code)) ?? [];
    const covering = list.filter((p) => p.from_date <= today && (!p.to_date || p.to_date >= today));
    const repNow = covering.at(-1) ?? null; // two on one day exist only from before the one-rep rule: the later-started one, as repOn
    const next = list.find((p) => p.from_date > today) ?? null;
    const previous = list.filter((p) => p.to_date && p.to_date < today).at(-1) ?? null;
    const usage = usageOf(maps, c);
    return {
      id: c.id, code: c.code, name: c.name, active: c.active, display_order: c.display_order,
      rep_now: repNow, next, previous, periods: list.slice(-6),
      customer_count: usage.customers, excel_lines: usage.excel, deletable: isUnused(usage), usage,
    };
  });
  const { rows: changes } = await db.query(
    "SELECT kind, old_code, new_code, created_at FROM sales_channel_changes WHERE kind IN ('rename', 'merge') AND old_code IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 200"
  );
  const activeKeys = new Set(channels.filter((c) => c.active).map((c) => sameChannelKey(c.code)));
  const { rows: people } = await db.query(
    `SELECT id, name, position, kind FROM staff_members
      WHERE active AND (end_date IS NULL OR end_date >= $1) ORDER BY (kind = 'rep') DESC, name, id`,
    [today]
  );
  return { today, channels: cards, excel_old: excelWarnings(changes, maps.excel, activeKeys), moves: await listPlans(db), people };
}

export const CUSTOMER_LIST_LIMIT = 3000;
/**
 * The customers in a channel today (the Move customers list), with the day their period in it started and a move already planned: at most CUSTOMER_LIST_LIMIT,
 * and how many there are in all (moving "all of them" is { all: true }, done by the server, never limited by this list).
 * -> { customers, total, limit } | null
 */
export async function channelCustomers(db, id) {
  const { rows: ch } = await db.query("SELECT code FROM sales_channels WHERE id = $1", [id]);
  if (!ch[0]) return null;
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.erp_customer_id, c.closed_at IS NOT NULL AS closed, h.from_date::text AS since, count(*) OVER ()::int AS total,
            p.to_code AS moves_to, p.from_date::text AS moves_from
       FROM customers c LEFT JOIN customer_channel_history h ON h.customer_id = c.id AND h.to_date IS NULL
       LEFT JOIN channel_move_customers i ON i.customer_id = c.id AND i.state = 'pending' LEFT JOIN channel_moves p ON p.id = i.move_id
      WHERE c.sales_channel IS NOT NULL AND channel_key(c.sales_channel) = channel_key($1)
      ORDER BY c.closed_at IS NOT NULL, c.name, c.id LIMIT $2`,
    [ch[0].code, CUSTOMER_LIST_LIMIT]
  );
  return { customers: rows.map(({ total: _t, ...r }) => r), total: rows[0]?.total ?? 0, limit: CUSTOMER_LIST_LIMIT };
}

const lockChannel = async (db, id, mode = "UPDATE") => (await db.query(`SELECT id, code, name, active FROM sales_channels WHERE id = $1 FOR ${mode === "SHARE" ? "SHARE" : "UPDATE"}`, [id])).rows[0] ?? null;
// two channels locked in id order (two writers of the same pair the other way round wait instead of deadlocking) -> [rowOfA, rowOfB]
async function lockPair(db, a, b, mode) {
  const [lo, hi] = Number(a) < Number(b) ? [a, b] : [b, a];
  const first = await lockChannel(db, lo, mode);
  const second = await lockChannel(db, hi, mode);
  return Number(a) < Number(b) ? [first, second] : [second, first];
}

// ---- rename ----------------------------------------------------------------------------------------------------------------------

// Every app-owned copy of a channel's code (text compared by channel_key). Excel-fed tables (erp_customer_data, erp_order_lines,
// cash_entries, sales_performance, perf_actuals_brand_monthly) are replaced by each sync and are not here; perf_plan_* use the channel's
// id; perf_plan_closed_snapshot and customer_channel_log keep what they recorded; sales_channels.cash_source is Excel's Cashflow text.
const RENAME_SQL = [
  // the periods first, then the customers: the customers trigger then finds today's period already says the new code (no move)
  ["history", "UPDATE customer_channel_history SET channel_code = $2 WHERE channel_key(channel_code) = $1"],
  ["customers", "UPDATE customers SET sales_channel = $2 WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = $1"],
  ["reps", "UPDATE staff_assignments SET channel_code = $2 WHERE channel_code IS NOT NULL AND channel_key(channel_code) = $1"],
  ["payments", "UPDATE payments SET sales_channel = $2 WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = $1"],
  ["routes", "UPDATE route_distribution SET sales_channel = $2 WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = $1"],
  ["staff_channel", "UPDATE staff_members SET channel = $2 WHERE channel IS NOT NULL AND channel_key(channel) = $1"],
  [
    "staff_lists",
    `UPDATE staff_members SET
        commission_excluded = ARRAY(SELECT CASE WHEN channel_key(x) = $1 THEN $2 ELSE x END FROM unnest(commission_excluded) WITH ORDINALITY u(x, i) ORDER BY i),
        commission_channels = CASE WHEN commission_channels IS NULL THEN NULL
          ELSE ARRAY(SELECT CASE WHEN channel_key(x) = $1 THEN $2 ELSE x END FROM unnest(commission_channels) WITH ORDINALITY u(x, i) ORDER BY i) END
      WHERE EXISTS (SELECT 1 FROM unnest(commission_excluded || COALESCE(commission_channels, '{}')) x WHERE channel_key(x) = $1)`,
  ],
  // a sales rep's "Sales channel" (users.position: the new-customer autofill, the rep's own reports)
  ["logins", "UPDATE users SET position = $2 WHERE role = 'sales_manager' AND position IS NOT NULL AND channel_key(position) = $1"],
  // an edit request still waiting that proposes the old code would put it back when approved
  [
    "edit_requests",
    `UPDATE customer_edit_requests SET changes = jsonb_set(changes, '{sales_channel}', to_jsonb($2::text))
      WHERE status = 'pending' AND changes ? 'sales_channel' AND jsonb_typeof(changes->'sales_channel') = 'string' AND channel_key(changes->>'sales_channel') = $1`,
  ],
];

/**
 * Renames a channel: its code (and name; a name that was the old code follows the code). -> { id, old_code, code, name, counts } |
 * { error: "not_found" | "code_invalid" | "code_reserved" | "name_required" | "nothing" | "code_exists" | "code_in_use", in_use? }
 */
export async function renameChannel({ id, code, name, actor }) {
  return tx(async (db) => {
    const ch = await lockChannel(db, id);
    if (!ch) refuse("not_found");
    const newCode = normalizeCode(code ?? ch.code);
    const problem = codeProblem(newCode);
    if (problem) refuse(problem);
    let newName = ch.name === ch.code ? newCode : ch.name;
    if (name !== undefined && name !== null) {
      newName = cleanName(name);
      if (!newName) refuse("name_required");
    }
    if (newCode === ch.code && newName === ch.name) refuse("nothing");
    const oldKey = sameChannelKey(ch.code);
    const newKey = sameChannelKey(newCode);
    const { rows: dup } = await db.query("SELECT code FROM sales_channels WHERE id <> $1 AND channel_key(code) = $2", [id, newKey]);
    if (dup[0]) refuse("code_exists", { existing: dup[0].code });
    if (newKey !== oldKey) {
      // the new text already stands somewhere for something else (free text of a customer, a rep's period of a channel that is gone):
      // renaming onto it would silently join those rows to this channel
      const { rows } = await db.query(
        `SELECT (SELECT count(*) FROM customers WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = $1)::int AS customers,
                (SELECT count(*) FROM customer_channel_history WHERE channel_key(channel_code) = $1)::int AS history,
                (SELECT count(*) FROM staff_assignments WHERE channel_code IS NOT NULL AND channel_key(channel_code) = $1)::int AS reps,
                (SELECT count(*) FROM payments WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = $1)::int AS payments,
                (SELECT count(*) FROM route_distribution WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = $1)::int AS routes`,
        [newKey]
      );
      if (Object.values(rows[0]).some(Boolean)) refuse("code_in_use", { in_use: rows[0] });
    }
    await setActor(db, actor);
    await db.query("SELECT set_config('app.channel_rename', $1, true)", [`${oldKey}>${newKey}`]);
    // the channel itself first: the customers' visit-frequency default (migration 204) reads the channel's rules by the new code
    await db.query("UPDATE sales_channels SET code = $2, name = $3, updated_at = now() WHERE id = $1", [id, newCode, newName]);
    const counts = {};
    if (newCode !== ch.code) {
      for (const [k, sql] of RENAME_SQL) counts[k] = (await db.query(sql, [oldKey, newCode])).rowCount;
    }
    await db.query("SELECT set_config('app.channel_rename', '', true)");
    await logChannelChange(db, { kind: "rename", channelId: id, oldCode: ch.code, newCode, counts: { ...counts, old_name: ch.name, name: newName }, actor });
    const synced = await syncChannelOwners(db);
    return { id, old_code: ch.code, code: newCode, name: newName, counts, synced };
  });
}

// ---- merge -----------------------------------------------------------------------------------------------------------------------

// One customer's periods of channel `aCode` from `from` on become `bCode` (a period running over `from` is split there); the periods of
// any other channel keep their days, and two periods of B that now touch become one. The customer row is locked by the caller.
// Logged per stretch in customer_channel_log; customers.sales_channel follows today's period. -> true when something changed
async function rewritePeriods(db, customerId, aCode, bCode, from, reason, actor, today) {
  const { rows } = await db.query(
    `SELECT id, channel_code, from_date::text AS from_date, to_date::text AS to_date FROM customer_channel_history
      WHERE customer_id = $1 AND channel_key(channel_code) = channel_key($2) AND (to_date IS NULL OR to_date >= $3::date) ORDER BY from_date`,
    [customerId, aCode, from]
  );
  if (!rows.length) return false;
  for (const r of rows) {
    if (r.from_date < from) {
      // the part before the day stays A, the rest becomes B (shorten first: periods never overlap, the trigger checks)
      await db.query("UPDATE customer_channel_history SET to_date = $2 WHERE id = $1", [r.id, dayBefore(from)]);
      await db.query("INSERT INTO customer_channel_history (customer_id, channel_code, from_date, to_date, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6)", [
        customerId, bCode, from, r.to_date, reason, actor?.id ?? null,
      ]);
    } else {
      await db.query("UPDATE customer_channel_history SET channel_code = $2, reason = $3, created_by = COALESCE($4, created_by) WHERE id = $1", [r.id, bCode, reason, actor?.id ?? null]);
    }
    await db.query("INSERT INTO customer_channel_log (customer_id, old_channel, new_channel, from_date, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6)", [
      customerId, r.channel_code, bCode, laterDay(from, r.from_date), reason, actor?.id ?? null,
    ]);
  }
  // B's periods that now follow each other without a gap become one (the later one goes first, then the earlier one grows)
  const { rows: all } = await db.query(
    "SELECT id, channel_code, from_date::text AS from_date, to_date::text AS to_date FROM customer_channel_history WHERE customer_id = $1 ORDER BY from_date",
    [customerId]
  );
  for (let i = all.length - 1; i > 0; i -= 1) {
    const prev = all[i - 1];
    const cur = all[i];
    if (prev.channel_code === cur.channel_code && prev.to_date && dayBefore(cur.from_date) === prev.to_date) {
      await db.query("DELETE FROM customer_channel_history WHERE id = $1", [cur.id]);
      await db.query("UPDATE customer_channel_history SET to_date = $2 WHERE id = $1", [prev.id, cur.to_date]);
      prev.to_date = cur.to_date;
    }
  }
  const { rows: now } = await db.query("SELECT customer_channel_on($1, $2::date) AS ch, (SELECT sales_channel FROM customers WHERE id = $1) AS stored", [customerId, today]);
  // the history already says it for today, so the customers trigger finds nothing to do
  if (now[0].ch !== now[0].stored) await db.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [customerId, now[0].ch]);
  return true;
}

/**
 * Merges channel A into B (rows { id, code, name, active }, locked by the caller) from a day: every day of A from that day on becomes B's --
 * for the customers in A today and for those that were in A then and left (or left and came back); A's rep periods end the day before; A is
 * closed. A single customer's planned move stays planned; what was planned to go into A goes to B (redirectPlans). Runs in the caller's
 * transaction: a merge made now, and the job on the day of a planned one. -> { customers, rep_rows: { ended, removed }, synced }
 */
export async function mergeInto(db, { a, b, from, reason, actor, today }) {
  await setActor(db, actor);
  await db.query("SELECT set_config('app.keep_channel_moves', 'on', true)");
  const why = `merged ${a.code} into ${b.code}${reason && String(reason).trim() ? `: ${String(reason).trim()}` : ""}`.slice(0, 500);
  // every customer with a day of A from `from` on (or in A today), each locked before its periods are read again
  const { rows: customers } = await db.query(
    `SELECT DISTINCT customer_id AS id FROM customer_channel_history
      WHERE channel_key(channel_code) = channel_key($1) AND (to_date IS NULL OR to_date >= $2::date)
     UNION SELECT id FROM customers WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = channel_key($1)
     ORDER BY 1`,
    [a.code, from]
  );
  let moved = 0;
  for (const c of customers) {
    const { rows: locked } = await db.query("SELECT id FROM customers WHERE id = $1 FOR NO KEY UPDATE", [c.id]);
    if (!locked[0]) continue;
    if (await rewritePeriods(db, c.id, a.code, b.code, from, why, actor, today)) {
      moved += 1;
      await supersedePending(db, c.id, 0, ["sales_channel"], actor?.id ?? null, "Auto-rejected: superseded by a direct edit");
    }
  }
  await redirectPlans(db, a, b, actor);
  await db.query("SELECT set_config('app.keep_channel_moves', '', true)");
  const repRows = await endRowsFrom(db, await liveChannelRows(db, a.code, from), from, { name: a.name, movedTo: b.code, actor });
  await db.query("UPDATE sales_channels SET active = false, updated_at = now() WHERE id = $1", [a.id]);
  await logChannelChange(db, { kind: "merge", channelId: a.id, oldCode: a.code, newCode: b.code, from, reason, counts: { customers: moved, rep_rows_ended: repRows.ended, rep_rows_removed: repRows.removed }, actor });
  return { customers: moved, rep_rows: repRows, synced: await syncChannelOwners(db) };
}

/** The two channels of a merge, locked and checked: refuses (inside tx) what cannot be merged. -> [a, b] */
export async function lockForMerge(db, id, intoId) {
  if (Number(id) === Number(intoId)) refuse("merge_self");
  const [a, b] = await lockPair(db, id, intoId, "UPDATE");
  if (!a) refuse("not_found");
  if (!b) refuse("target_not_found");
  if (!b.active) refuse("target_inactive");
  return [a, b];
}

/**
 * Merges channel `id` (A) into `intoId` (B) from a day (the caller checked who may go back before today, and the reason); from tomorrow it
 * is planned. -> { id, into_id, customers, rep_rows: { ended, removed } } | { id, into_id, planned: { id, from_date } } |
 * { error: "not_found" | "target_not_found" | "merge_self" | "target_inactive" }
 */
export async function mergeChannel({ id, intoId, from, reason, actor }) {
  const today = yerevanToday();
  return tx(async (db) => {
    const [a, b] = await lockForMerge(db, id, intoId);
    if (from > today) return { id: a.id, into_id: b.id, planned: { id: await planMerge(db, { from: a, to: b, day: from, reason, actor }), from_date: from } };
    return { id: a.id, into_id: b.id, ...(await mergeInto(db, { a, b, from, reason, actor, today })) };
  });
}

// ---- give a channel to a rep -----------------------------------------------------------------------------------------------------

/**
 * Gives the channel to a Staff person from a day: the person holding it on that day ends the day before (the Staff "move"). Anybody
 * else's period that would still share a day (one planned later) is not ended silently: 409 one_rep_per_channel lists it.
 * -> { id } | { error: "not_found" | "staff_not_found" | "staff_inactive" | "channel_inactive" | "already" | "bad_date" | "one_rep_per_channel", taken? }
 */
export async function giveChannel({ id, staffId, from, reason, actor }) {
  if (!isDay(from)) return { error: "bad_date" };
  let code = null;
  const out = await tx(async (db) => {
    const { rows: ch } = await db.query("SELECT id, code, active FROM sales_channels WHERE id = $1", [id]);
    if (!ch[0]) refuse("not_found");
    code = ch[0].code;
    if (!ch[0].active) refuse("channel_inactive");
    const { rows: st } = await db.query("SELECT id, name, active FROM staff_members WHERE id = $1 FOR UPDATE", [staffId]);
    if (!st[0]) refuse("staff_not_found");
    if (!st[0].active) refuse("staff_inactive");
    // the holder on the day (the later-started one if two, as repOn); nobody -> 0 (nobody's rows end)
    const { rows: holder } = await db.query(
      `SELECT staff_id FROM staff_assignments WHERE channel_code IS NOT NULL AND channel_key(channel_code) = channel_key($1)
          AND from_date <= $2::date AND (to_date IS NULL OR to_date >= $2::date) ORDER BY from_date DESC, id DESC LIMIT 1`,
      [code, from]
    );
    const given = await giveAssignment(db, { staff: st[0], channel: code, from, mode: "move", replace: holder[0]?.staff_id ?? 0, actor });
    if (given.error) refuse(given.error, given.taken ? { taken: given.taken } : {});
    await logChannelChange(db, { kind: "give", channelId: id, oldCode: code, newCode: code, from, reason, counts: { staff_id: st[0].id, staff_name: st[0].name }, actor });
    return { id: given.id, synced: await syncChannelOwners(db) };
  });
  // refused by the database itself: the rows in the way are read again, so the screen can show them
  if (out.error === "one_rep_per_channel" && !out.taken && code) out.taken = await channelBlockers(pool, { channel: code, from, exceptStaff: staffId });
  return out;
}

// ---- move customers --------------------------------------------------------------------------------------------------------------

/**
 * Moves customers of channel `id` to channel `toId` from a day, all in one transaction (one refused customer = nobody moved). all: true =
 * every customer in the channel now (read inside the transaction, never limited by the screen's list). A customer that came into the
 * channel after the day moves from the day it came (its earlier channel keeps its days). The caller checked who may go back before
 * today, and the reason. From tomorrow the move is planned: these customers (all: those in the channel now) move on that day.
 * -> { moved, unchanged } | { moved: 0, planned: { id, from_date, customers } } | { error: "not_found" | "target_not_found" | "target_inactive" | "same_channel" | "no_customers" | "not_in_channel" | <setCustomerChannel error>, customer_id? }
 */
export async function moveCustomers({ id, customerIds = [], all = false, toId, from, reason, actor }) {
  return tx(async (db) => {
    if (Number(id) === Number(toId)) refuse("same_channel");
    // both channels held (FOR SHARE) until the end: a rename, merge or close of either waits for this move
    const [src, dst] = await lockPair(db, id, toId, "SHARE");
    if (!src) refuse("not_found");
    if (!dst) refuse("target_not_found");
    if (!dst.active) refuse("target_inactive");
    const ahead = from > yerevanToday();
    let ids = [...new Set(customerIds)].sort((x, y) => x - y); // locked in one order: two moves at once wait for each other
    if (all) {
      const { rows } = await db.query("SELECT id FROM customers WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = channel_key($1) ORDER BY id", [src.code]);
      ids = rows.map((r) => r.id);
    }
    if (!ids.length) refuse("no_customers");
    await setActor(db, actor);
    const why = (String(reason ?? "").trim() || `moved from ${src.code} to ${dst.code}`).slice(0, 500);
    let moved = 0;
    for (const customerId of ids) {
      const { rows } = await db.query(
        `SELECT c.id, c.sales_channel, h.from_date::text AS since FROM customers c
           LEFT JOIN customer_channel_history h ON h.customer_id = c.id AND h.to_date IS NULL
          WHERE c.id = $1 FOR NO KEY UPDATE OF c`,
        [customerId]
      );
      if (!rows[0]) refuse("customer_not_found", { customer_id: customerId });
      if (sameChannelKey(rows[0].sales_channel) !== sameChannelKey(src.code)) refuse("not_in_channel", { customer_id: customerId });
      if (ahead) continue;
      const out = await setCustomerChannel(db, { customerId, channelCode: dst.code, fromDate: laterDay(from, rows[0].since), reason: why, actor });
      if (out.error) refuse(out.error, { customer_id: customerId });
      if (out.changed) {
        moved += 1;
        await supersedePending(db, customerId, 0, ["sales_channel"], actor?.id ?? null, "Auto-rejected: superseded by a direct edit");
      }
    }
    if (ahead) {
      const planId = await planMove(db, { source: "channels", customerIds: ids, from: src, to: dst, day: from, reason, actor });
      return { moved: 0, planned: { id: planId, from_date: from, customers: ids.length } };
    }
    await logChannelChange(db, { kind: "move_customers", channelId: src.id, oldCode: src.code, newCode: dst.code, from, reason, counts: { customers: moved, asked: ids.length, all }, actor });
    return { moved, unchanged: ids.length - moved };
  });
}

// ---- remove / close / reopen -----------------------------------------------------------------------------------------------------

/** Removes a channel nothing ever used. -> { ok } | { error: "not_found" | "in_use", usage } */
export async function removeChannel({ id, actor }) {
  return tx(async (db) => {
    const ch = await lockChannel(db, id);
    if (!ch) refuse("not_found");
    const usage = usageOf(await usageMaps(db), ch);
    if (!isUnused(usage)) refuse("in_use", { usage });
    await db.query("DELETE FROM sales_channels WHERE id = $1", [id]);
    await logChannelChange(db, { kind: "delete", channelId: id, oldCode: ch.code, counts: { name: ch.name }, actor });
    return { ok: true };
  });
}

/**
 * Closes (active false) or reopens a channel. Closing one that still has customers asks first (confirm: true): they keep it, and the "To
 * sort out" list shows them. -> { ok, active } | { error: "not_found" | "has_customers", customers }
 */
export async function setChannelActive({ id, active, confirm = false, actor }) {
  return tx(async (db) => {
    const ch = await lockChannel(db, id);
    if (!ch) refuse("not_found");
    if (ch.active === active) return { ok: true, active };
    if (!active) {
      const { rows } = await db.query("SELECT count(*)::int AS n FROM customers WHERE sales_channel IS NOT NULL AND channel_key(sales_channel) = channel_key($1)", [ch.code]);
      if (rows[0].n > 0 && !confirm) refuse("has_customers", { customers: rows[0].n });
    }
    await db.query("UPDATE sales_channels SET active = $2, updated_at = now() WHERE id = $1", [id, active]);
    await logChannelChange(db, { kind: active ? "reopen" : "close", channelId: id, oldCode: ch.code, newCode: ch.code, actor });
    return { ok: true, active, synced: await syncChannelOwners(db) };
  });
}
