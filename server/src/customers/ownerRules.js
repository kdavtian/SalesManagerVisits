// Whose customer is this (plan D1c, docs/data-simplification-plan.md Phase D; owner decisions 2026-12-24): the pure rules.
// The rep of a customer on a day = the person holding the customer's channel that day (SQL: customer_rep_on / channel_holders_on,
// migration 281). No channel, an unknown or closed channel, or a channel without a rep = NO owner: reps do not see the customer, everyone
// who sees all activity still does; the offices (checkin_for_all) stay open to every rep. The queries are owner.js.
//
// A "scope" is what one request may reach, worked out once per request (owner.js accessScope):
//   { all: true }                                   -- a role that sees all activity
//   { all: false, live: false, userId }             -- a sales manager, switch off: customers.assigned_manager_id (as before D1c)
//   { all: false, live: true, userId, keys: Set }   -- a sales manager, switch on: the channel keys he holds today
import { sameChannelKey } from "./channelHistoryRules.js";

// May the switch be turned ON yet? Not before D1c2-D1c4 ship (orchestrator's owner decision, 2026-12-24): until tasks, notifications and
// payments follow the channel rule too, turning it on would split who-sees-what from who-gets-what. POST /api/channels/owner-live
// { on: true } answers 409 owner_live_not_ready while this is false; { on: false } always works. D1c4 flips it.
export const OWNER_LIVE_READY = false;

/** The customer is the user's OWN (not the office exception). row: { assigned_manager_id, sales_channel }. */
export function ownsRow(scope, row) {
  if (!row) return false;
  if (scope.all) return true;
  if (!scope.live) return row.assigned_manager_id != null && Number(row.assigned_manager_id) === scope.userId;
  const key = sameChannelKey(row.sales_channel);
  return key !== "" && scope.keys.has(key);
}

/** The user reaches the customer: his own, or an office every rep checks in at. row: { assigned_manager_id, sales_channel, checkin_for_all }. */
export function reachesRow(scope, row) {
  if (scope.all) return true;
  return Boolean(row && (row.checkin_for_all || ownsRow(scope, row)));
}

// Why a customer's rep changes when the switch goes on (the preview of the Channels & reps screen).
export const CHANGE_REASONS = ["no_channel", "channel_without_rep", "management_channel", "other_rep"];

// Whose customer list a person's "own" customers limit: only an active sales rep's (everyone else sees all activity, and a paused login
// sees nothing). A customer assigned to a director, or whose channel a director holds, changes nothing for anybody on that side.
const limitedRep = (id, role, status) => (id != null && role === "sales_manager" && (status == null || status === "active") ? id : null);

/**
 * row: { sales_channel, checkin_for_all?, now_id, now_role?, now_status?, channel_rep_id, channel_rep_role? } -> null when no rep's list
 * changes, else one of CHANGE_REASONS. Offices are open to every rep either way: never a change. Roles absent = both ids are reps.
 */
export function changeReason(row) {
  if (row.checkin_for_all) return null;
  const now = limitedRep(row.now_id ?? null, row.now_role ?? "sales_manager", row.now_status);
  const next = limitedRep(row.channel_rep_id ?? null, row.channel_rep_role ?? "sales_manager", null);
  if (now === next) return null;
  if (sameChannelKey(row.sales_channel) === "") return "no_channel";
  if (next === null) return row.channel_rep_id == null ? "channel_without_rep" : "management_channel";
  return "other_rep";
}

/**
 * The preview: rows { id, name, sales_channel, checkin_for_all, now_id, now_name, now_role, now_status, channel_rep_id, channel_rep_name,
 * channel_rep_role } (only customers whose rep changes, or all of them: unchanged ones are dropped here) -> { total, customers: [...with
 * reason, now_limited_id, next_limited_id], reps: [{ id, name, loses, gains }] }. Counted only where a sales rep's list really changes: a rep loses a customer that leaves
 * his list and gains one that joins it; id null = "nobody" (the customer is then seen by management only).
 */
export function buildPreview(rows) {
  const customers = [];
  const reps = new Map();
  const rep = (id, name) => {
    const k = id ?? 0;
    if (!reps.has(k)) reps.set(k, { id: id ?? null, name: id == null ? null : name ?? null, loses: 0, gains: 0 });
    return reps.get(k);
  };
  for (const r of rows) {
    const reason = changeReason(r);
    if (!reason) continue;
    const nowId = limitedRep(r.now_id ?? null, r.now_role ?? "sales_manager", r.now_status);
    const nextId = limitedRep(r.channel_rep_id ?? null, r.channel_rep_role ?? "sales_manager", null);
    customers.push({ id: r.id, name: r.name, sales_channel: r.sales_channel ?? null, now_id: r.now_id ?? null, now_name: r.now_name ?? null,
      channel_rep_id: r.channel_rep_id ?? null, channel_rep_name: r.channel_rep_name ?? null, reason,
      // whose list it leaves / joins as counted below (a director or a paused login = null, "nobody"): the screen groups by these, so a
      // group lists exactly the customers its loses / gains count (review of D1c1, 7)
      now_limited_id: nowId, next_limited_id: nextId });
    rep(nowId, r.now_name).loses += 1;
    rep(nextId, r.channel_rep_name).gains += 1;
  }
  const list = [...reps.values()].sort((a, b) => b.loses + b.gains - (a.loses + a.gains) || (a.id === null) - (b.id === null) || String(a.name).localeCompare(String(b.name)));
  return { total: customers.length, customers, reps: list };
}
