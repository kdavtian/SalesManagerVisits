// Single entry point for every notification a user receives: ALWAYS records it
// in the `notifications` table (what their in-app Notifications page reads
// from) and, unless they've turned this type's push off in Settings, also
// pushes it to their device via Web Push (owner, 2026-11-29, plan 1.9: a
// switch silences only the push, the inbox always gets it; mandatory kinds
// cannot be switched off -- see isNotificationEnabled). Trigger sites call this one function
// instead of separately checking the preference and calling push.js, so
// there's no way to record an inbox row while forgetting the push (or vice
// versa) at a given call site.
import { pool } from "../db/pool.js";
import { isNotificationEnabled } from "./notificationPreferences.js";
import { notifyUser as sendPush } from "./push.js";

// push (optional): what the phone alert says when it differs from the inbox row (a bundle that holds kinds the person switched off, see
// erp/syncNotifier.js); null = no push at all. Left out = the push says the same as the inbox row.
export async function notifyUser(userId, type, message = {}) {
  const id = await recordNotification(pool, userId, type, message);
  if (id) await pushNotification(userId, type, message, id);
}

// The two halves of it, for a caller whose notice must be saved together with something else (money/lateMoney.js): the inbox row inside its
// transaction, the push after the commit. -> the row's id, or null: the person was deleted meanwhile, nobody left to notify -- not an error
// (callers fire notifyUser() without awaiting it, so a foreign-key failure used to surface as an unhandledRejection after a test's cleanup).
export async function recordNotification(db, userId, type, { title, body, url } = {}) {
  try {
    const { rows } = await db.query("INSERT INTO notifications (user_id, type, title, body, url) SELECT id, $2, $3, $4, $5 FROM users WHERE id = $1 RETURNING id", [userId, type, title, body, url ?? null]);
    return rows[0]?.id ?? null;
  } catch (err) {
    if (err.code === "23503" && db === pool) return null; // deleted between the two
    throw err;
  }
}

export async function pushNotification(userId, type, { title, body, url, push } = {}, id) {
  // Awaited and caught here, not left to run unattached -- most callers
  // (order/payment/plan notification fan-outs) call notifyUser() itself
  // without awaiting it, inside a try/catch that only guards synchronous
  // work in the same tick. An unawaited sendPush() failing later (e.g. a
  // push subscription row whose user was deleted in the meantime) used to
  // surface as an unhandled rejection with no connection to whatever
  // request or test triggered it (see R-07 in the risk register --
  // observed as an intermittent, hard-to-reproduce CI failure in
  // orderLifecycle.test.js). notifyUser() now never rejects because of a
  // push-delivery failure; a real DB outage on the INSERT above still
  // throws normally, since that's a genuine failure the caller should see.
  try {
    if (push === null || !(await isNotificationEnabled(userId, type))) return;
    await sendPush(userId, push ?? { title, body, url }, id);
  } catch (err) {
    console.error(`Push delivery failed for user ${userId}:`, err);
  }
}
