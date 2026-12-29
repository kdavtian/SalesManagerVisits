// What a request that changes a customer's channel or assigned rep asks for (plan D1c4 "moves"): when the channel starts, and whether the
// named rep is somebody. Used by the customer card (routes/customers.js) and the edit requests (routes/editRequests.js).
import { compareVersions, parseVersion } from "../middleware/appVersion.js";

// The first app version that shows a waiting channel change (the version that ships it: keep it equal to APP_VERSION of that release).
export const SHOWS_CHANNEL_MOVES_SINCE = [1, 733, 0];

/**
 * sales_channel_when: "today" | "tomorrow" as asked. Not said: an older phone keeps what it always did, at once -- it shows nothing about a
 * waiting change, so it would look failed there, and saving the old channel again would not undo it. Everybody else gets the default
 * (undefined = tomorrow while somebody holds the channel): a newer phone, and a signed-in caller without X-App-Version -- never a phone
 * (every app version sends it) but a script or a tool, which reads channel_move in the answer.
 * -> { when } | { error }
 */
export function channelStartAsked(req) {
  const when = req.body?.sales_channel_when;
  if (when !== undefined) return ["today", "tomorrow"].includes(when) ? { when } : { error: "sales_channel_when must be 'today' or 'tomorrow'" };
  const sent = req.get("X-App-Version");
  if (!sent) return { when: undefined };
  const phone = parseVersion(sent);
  return { when: phone && compareVersions(phone, SHOWS_CHANNEL_MOVES_SINCE) >= 0 ? undefined : "today" };
}

/** The assigned rep of a change: null (nobody), the customer's present one (a card saves it back), or an active user. -> null | error text */
export async function assignedRepProblem(db, value, current) {
  if (value === undefined || value === null) return null;
  const id = typeof value === "number" || /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (Number.isInteger(id) && id > 0 && id <= 2147483647) {
    if (id === current) return null;
    const { rows } = await db.query("SELECT 1 FROM users WHERE id = $1 AND status = 'active'", [id]);
    if (rows[0]) return null;
  }
  return "assigned_manager_id must be an active user, or null";
}
