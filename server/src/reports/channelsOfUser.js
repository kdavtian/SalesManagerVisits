// The directions (sales channel codes) a sales manager's own numbers are made of: Team performance's My performance, its drill-downs and,
// once the Excel stopped, the rep's "my progress" (/api/sales-performance/me, plan X5a). Moved here from routes/teamPerformance.js.
import { pool } from "../db/pool.js";
import { channelFromPosition } from "../customers/salesChannelAutofill.js";

// A Sales Manager can own more than one channel -- sales_channels.
// manager_user_id (see migration 055) is the canonical channel<->manager
// mapping and is not one-channel-per-manager (e.g. Artak owns both
// "SM Davtashen" and "SM B2B"), so this resolves every channel a manager
// owns there, not just one. Falls back to the legacy `position` free-text
// heuristic (same one salesChannelAutofill.js uses) only for a manager not
// yet wired up in sales_channels, so someone mid-migration still sees
// their one inferred channel instead of nothing. A Sales Director has no
// channel of their own here -- they see every channel they own via the
// full plan endpoints of routes/teamPerformance.js, gated by canEditChannelPlan.
export async function channelCodesForUser(user) {
  if (user.role !== "sales_manager") return [];
  const { rows } = await pool.query(
    "SELECT code FROM sales_channels WHERE manager_user_id = $1 AND active = true ORDER BY display_order",
    [user.id]
  );
  if (rows.length) return rows.map((r) => r.code);
  // a position that IS a direction's code ("SM Gyumri") before the old word guesses (which read "Gyumri" as SM Shirak)
  // never a direction another manager owns (second review of X5a: a position naming someone else's direction showed his numbers)
  const { rows: exact } = await pool.query(
    "SELECT code FROM sales_channels WHERE active = true AND lower(code) = lower($1) AND (manager_user_id IS NULL OR manager_user_id = $2)",
    [String(user.position ?? "").trim(), user.id]
  );
  if (exact[0]) return [exact[0].code];
  const fallback = channelFromPosition(user.position);
  if (!fallback) return [];
  const { rows: owned } = await pool.query(
    "SELECT 1 FROM sales_channels WHERE lower(trim(code)) = lower(trim($1)) AND manager_user_id IS NOT NULL AND manager_user_id <> $2",
    [fallback, user.id]
  );
  return owned.length ? [] : [fallback];
}
