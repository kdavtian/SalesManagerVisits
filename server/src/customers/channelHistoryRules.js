// A customer's sales channel by date (plan D1a, docs/data-simplification-plan.md Phase D; owner decisions 2026-12-22): the pure rules.
// No SQL here: the store is channelHistory.js, the database side is migration 263 (customer_channel_set / customer_channel_on).
import { isDay } from "../team/staffAssignments.js";

// A customer's FIRST channel covers its whole past: every document older than the customer's card still finds a channel (the backfill
// of migration 263 used the same day for every customer that had a channel on 2026-12-22).
export const OPENING_DAY = "2000-01-01";

// The channel's text compared the way a person reads it: case, outer spaces and double spaces ignored ("sm  yvn " = "SM YVN").
// Excel's "Assigned sales rep" and the app's channel are compared like this; the stored value is never rewritten. The database has the
// same rule as channel_key(text) (migrations 263, 279): the triggers, the To sort out list and repOn use it. Both name the whitespace
// they collapse (space, tab, CR, LF) and trim only spaces: \s means different things in JavaScript and in a Postgres locale, so a no-break
// space stays a character in both.
export function sameChannelKey(v) {
  return String(v ?? "").replace(/[ \t\r\n]+/g, " ").replace(/^ | $/g, "").toLowerCase();
}

/**
 * May a change start on this day? -> null (yes) | "bad_date" | "future_date".
 * A day in the future is refused: customers.sales_channel is the channel of TODAY and nothing would switch it when that day comes.
 * Who may go back before today (admin, CEO, sales director, with a reason) is the caller's check (D1b); here any past day is taken.
 */
export function fromDateProblem(fromDate, today) {
  if (!isDay(fromDate)) return "bad_date";
  if (fromDate > today) return "future_date";
  return null;
}
