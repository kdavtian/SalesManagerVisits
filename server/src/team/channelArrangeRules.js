// The "Channels & reps" screen (plan D1b, docs/data-simplification-plan.md Phase D; owner decisions 2026-12-23): the pure rules. No SQL
// here: the store is channelArrange.js, the routes are routes/channels.js.
import { RESERVED_CODES } from "../shared/salesChannelRules.js";
import { canBackdateChannelMove } from "../shared/roles.js";
import { fromDateProblem, sameChannelKey } from "../customers/channelHistoryRules.js";
import { isDay } from "./staffAssignments.js";

/** A typed code as it is stored: outer spaces off, runs of spaces made one ("SM  Gyumri " -> "SM Gyumri"). */
export function normalizeCode(raw) {
  return String(raw ?? "").trim().replace(/\s+/g, " ");
}

/**
 * Is this a code a channel may have? The code is the text the Excel writes ("Sales Rep" / "Assigned To"): 1-40 letters, digits, spaces,
 * - or _, starting with a letter or digit; never a reserved display value. -> null | "code_invalid" | "code_reserved"
 */
export function codeProblem(code) {
  const c = normalizeCode(code);
  if (!c || c.length > 40 || !/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(c)) return "code_invalid";
  if (RESERVED_CODES.includes(c.toUpperCase())) return "code_reserved";
  return null;
}

/** A channel's name: 1-60 characters. -> the trimmed name | null (not valid) */
export function cleanName(raw) {
  const n = String(raw ?? "").trim();
  return n && n.length <= 60 ? n : null;
}

/**
 * May this person move customers to another channel from this day? Moving from today is open to everyone who arranges channels; a day
 * before today only to admin, CEO and sales director, and only with a reason (it is logged with every customer's move). latest: the last
 * day it may start (default today; the routes allow tomorrow: such a move is planned, channelMovePlans.js).
 * -> null | "bad_date" | "future_date" | "backdate_not_allowed" | "reason_required"
 */
export function customerMoveProblem({ from, today, role, reason, latest = today }) {
  const problem = fromDateProblem(from, latest);
  if (problem) return problem;
  if (from < today) {
    if (!canBackdateChannelMove(role)) return "backdate_not_allowed";
    if (!String(reason ?? "").trim()) return "reason_required";
  }
  return null;
}

// What keeps a channel from being removed: anything that ever used it (owner 2026-12-23: "Delete only if never used"). staff = a Staff
// person's channel / commission lists, logins = a sales rep's "Sales channel", edit_requests = a pending card edit proposing it, moves = a planned
// move or merge that names it.
export const USAGE_KEYS = ["customers", "history", "reps", "payments", "routes", "plans", "excel", "staff", "logins", "edit_requests", "moves"];

/** Never used = every count is 0. usage: { customers, history, reps, payments, routes, plans, excel, staff, logins, edit_requests, moves } */
export function isUnused(usage) {
  return USAGE_KEYS.every((k) => !Number(usage?.[k]));
}

/**
 * The code a text stands for today, following the renames and merges after it, in the order they were made (A renamed B, then B renamed
 * C -> C; A renamed B, then B renamed back to A -> A). changes: the rename / merge log rows, newest first ({ old_code, new_code });
 * from: the index of the change to start with (default: the oldest).
 */
export function currentCodeOf(code, changes, from = changes.length - 1) {
  let cur = code;
  for (let i = from; i >= 0; i -= 1) {
    const c = changes[i];
    if (c.old_code && c.new_code && sameChannelKey(c.old_code) === sameChannelKey(cur)) cur = c.new_code;
  }
  return cur;
}

/**
 * The "Excel still uses OLD: N lines" warnings after a rename or a merge. changes: the rename / merge log rows, newest first
 * ({ kind, old_code, new_code, created_at }); excelByKey: Map(channel key -> lines in the Excel tables); activeKeys: Set of the keys of the
 * active channels. One warning per old text (its latest change), naming the code it should become TODAY (later renames / merges
 * followed); none once Excel no longer writes it, or when the old text is an active channel's code again (a rename of case or spaces
 * only, or a channel made again with that code).
 */
export function excelWarnings(changes, excelByKey, activeKeys) {
  const seen = new Set();
  const out = [];
  changes.forEach((c, i) => {
    const key = sameChannelKey(c.old_code);
    if (!key || seen.has(key)) return;
    seen.add(key);
    if (activeKeys.has(key)) return;
    const lines = Number(excelByKey.get(key) ?? 0);
    // from its latest change on (an older change of the same text is not followed again)
    if (lines > 0) out.push({ kind: c.kind, old_code: c.old_code, new_code: currentCodeOf(c.old_code, changes, i), lines });
  });
  return out;
}

/** A day before today needs a reason (it is logged): giving a channel to a rep. -> null | "bad_date" | "reason_required" */
export function pastReasonProblem(from, today, reason) {
  if (!isDay(from)) return "bad_date";
  return from < today && !String(reason ?? "").trim() ? "reason_required" : null;
}

/** The day before a YYYY-MM-DD day. */
export const dayBefore = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** The day after a YYYY-MM-DD day. */
export const dayAfter = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

/** The later of two YYYY-MM-DD days (null counts as earliest). */
export const laterDay = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

/**
 * The day a customer's channel changed on its card (or by an approved edit request) starts: "today" and "tomorrow" as asked, else the
 * default ({ today, day } of channelMovePlans.js defaultCustomerDay).
 */
export function cardChangeDay(when, { today, day }) {
  if (when === "today") return today;
  return when === "tomorrow" ? dayAfter(today) : day;
}
