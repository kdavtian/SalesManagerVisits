// Whose customer is this (plan D1c, docs/data-simplification-plan.md Phase D; owner decisions 2026-12-24): the queries.
// The rule is in SQL once (migration 281: channel_holders_on, customer_rep_on, rep_channel_keys_on); the pure parts are ownerRules.js.
// The switch app_settings.channel_owner_live decides which rule visibility follows: off (default) = customers.assigned_manager_id as
// before D1c, on = the rep by channel. Everything that limits a sales manager to "his" customers goes through accessScope + scopeSql
// (customerAccess.js is the one entry point the routes use).
import { pool } from "../db/pool.js";
import { seesAllActivity } from "../shared/roles.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { buildPreview } from "./ownerRules.js";

// ---- the switch -------------------------------------------------------------------------------------------------------------------
// Read on every sales-manager request, so it is kept in memory; the switch route refreshes it at once, and it is re-read every 30 s
// (another process, or a change made in SQL, is picked up within that).
const LIVE_TTL_MS = 30_000;
let liveCache = null; // { value, at }
// Bumped by every forget: a read that was already on its way when the switch changed must not store the old value afterwards (it would
// be served for up to 30 s). A read stores its answer only if no forget happened while it ran.
let liveVersion = 0;

/** Is "owner by channel" switched on? */
export async function ownerLive(db = pool) {
  if (liveCache && Date.now() - liveCache.at < LIVE_TTL_MS) return liveCache.value;
  const started = liveVersion;
  const { rows } = await db.query("SELECT channel_owner_live FROM app_settings WHERE id = 1");
  const value = Boolean(rows[0]?.channel_owner_live);
  if (started === liveVersion) liveCache = { value, at: Date.now() };
  return value;
}

/** Forget the kept value (after the switch, or in a test that changed it in SQL). */
export function forgetOwnerLive() {
  liveVersion += 1;
  liveCache = null;
}

/**
 * TESTS ONLY: write the switch directly, bypassing the OWNER_LIVE_READY gate of the API (the switch cannot be turned on in the app until
 * D1c2-D1c4 ship; the rule's own tests still run with it on). Refused outside NODE_ENV=test.
 */
export async function setOwnerLiveForTests(on, db = pool) {
  if (process.env.NODE_ENV !== "test") throw new Error("setOwnerLiveForTests is for tests only");
  await db.query("UPDATE app_settings SET channel_owner_live = $1 WHERE id = 1", [Boolean(on)]);
  forgetOwnerLive();
}

/** Switch on / off inside the caller's transaction; logged in sales_channel_changes. -> { live, changed } */
export async function setOwnerLive(client, on, actor) {
  const { rows } = await client.query("SELECT channel_owner_live FROM app_settings WHERE id = 1 FOR UPDATE");
  const was = Boolean(rows[0]?.channel_owner_live);
  if (was === Boolean(on)) return { live: was, changed: false };
  await client.query("UPDATE app_settings SET channel_owner_live = $1 WHERE id = 1", [Boolean(on)]);
  const counts = on ? { changing: (await ownerPreview(client)).total } : {};
  await client.query("INSERT INTO sales_channel_changes (kind, from_date, counts, created_by) VALUES ($1, $2::date, $3, $4)", [
    on ? "owner_live_on" : "owner_live_off",
    yerevanToday(),
    JSON.stringify(counts),
    actor?.id ?? null,
  ]);
  forgetOwnerLive();
  return { live: Boolean(on), changed: true };
}

// ---- the rule ---------------------------------------------------------------------------------------------------------------------
/** The rep (users.id) of a customer on a day, or null (no owner). */
export async function ownerOn(db, customerId, day = yerevanToday()) {
  const { rows } = await (db ?? pool).query("SELECT customer_rep_on($1, $2::date) AS rep", [customerId, day]);
  return rows[0]?.rep ?? null;
}

/** The channel keys (channel_key text) the login holds on a day; [] = none. */
export async function myChannelKeys(db, userId, day = yerevanToday()) {
  const { rows } = await (db ?? pool).query("SELECT rep_channel_keys_on($1, $2::date) AS keys", [userId, day]);
  return rows[0]?.keys ?? [];
}

/** The active channel codes (as written in sales_channels) the login holds today: the new-customer form's choices. */
export async function myChannelCodes(db, userId, day = yerevanToday()) {
  const { rows } = await (db ?? pool).query(
    "SELECT sc.code FROM sales_channels sc WHERE sc.active AND channel_key(sc.code) = ANY(rep_channel_keys_on($1, $2::date)) ORDER BY sc.display_order, sc.code",
    [userId, day]
  );
  return rows.map((r) => r.code);
}

// ---- visibility -------------------------------------------------------------------------------------------------------------------
// One scope per request: req.user is a fresh object per request (middleware/auth.js), so the scope is kept on it (a WeakMap) and the
// small keys query runs at most once however many readers ask.
const scopes = new WeakMap();

/** What this user may reach (ownerRules.js describes the shapes). */
export function accessScope(user, db = pool) {
  if (seesAllActivity(user.role)) return Promise.resolve({ all: true });
  return mineScope(user, db);
}

/**
 * The user's OWN customers whatever his role (never { all }): for "is this mine?" questions a director can ask too (an order's customer
 * shown on a product's holding orders, the potential summary of a rep). Same rule and same per-request keeping as accessScope.
 */
export function mineScope(user, db = pool) {
  if (scopes.has(user)) return scopes.get(user);
  const p = (async () => {
    const userId = Number(user.id);
    if (!(await ownerLive(db))) return { all: false, live: false, userId };
    return { all: false, live: true, userId, keys: new Set(await myChannelKeys(db, userId)) };
  })();
  scopes.set(user, p);
  p.catch(() => scopes.delete(user));
  return p;
}

/**
 * SQL condition: customer alias `alias` is the user's OWN (offices not included); pushes its one parameter onto `params`.
 * "" when unrestricted (scope.all).
 */
export function ownSql(scope, alias, params) {
  if (scope.all) return "";
  if (!scope.live) {
    params.push(scope.userId);
    return `${alias}.assigned_manager_id = $${params.length}`;
  }
  params.push([...scope.keys]);
  return `channel_key(${alias}.sales_channel) = ANY($${params.length}::text[])`;
}

/** SQL condition: the user reaches customer alias `alias` (his own, or an office); pushes onto `params`. "" when unrestricted. */
export function scopeSql(scope, alias, params) {
  if (scope.all) return "";
  // checkin_for_all is NOT NULL: written plainly so the offices' partial index (migration 281) can serve this half of the OR
  return `(${ownSql(scope, alias, params)} OR ${alias}.checkin_for_all)`;
}

/**
 * "Customers whose rep is this user" for a filter picked by someone who sees everyone (the Customers list's rep filter, the map's
 * "by rep"): off = assigned_manager_id, on = the channels the person holds today. Pushes onto `params`.
 */
export async function repFilterSql(repUserId, alias, params, db = pool) {
  const id = Number(repUserId);
  if (!(await ownerLive(db))) {
    params.push(id);
    return `${alias}.assigned_manager_id = $${params.length}`;
  }
  params.push(await myChannelKeys(db, id));
  return `channel_key(${alias}.sales_channel) = ANY($${params.length}::text[])`;
}

/** The same for several reps at once (a report's Reps filter): customers whose rep is any of them. Pushes onto `params`. */
export async function repsFilterSql(repUserIds, alias, params, db = pool) {
  const ids = repUserIds.map(Number).filter(Number.isInteger);
  if (!(await ownerLive(db))) {
    params.push(ids);
    return `${alias}.assigned_manager_id = ANY($${params.length}::int[])`;
  }
  const { rows } = await db.query(
    "SELECT COALESCE(array_agg(DISTINCT h.channel_key), '{}'::text[]) AS keys FROM channel_holders_on($2::date) h WHERE h.owner_user_id = ANY($1::int[])",
    [ids, yerevanToday()]
  );
  params.push(rows[0].keys);
  return `channel_key(${alias}.sales_channel) = ANY($${params.length}::text[])`;
}

/**
 * The rep shown for a customer in a list (the response fields assigned_manager_id / _name / _color keep their names, so older phones
 * keep working): off = customers.assigned_manager_id, on = the rep by channel today. Returns the FROM-clause joins and the id expression;
 * `am` is the users alias the caller selects name / map_color from. Pushes today's date onto `params` when on.
 */
export async function repJoinSql(alias, params, db = pool) {
  const rep = await repExprSql(alias, params, db);
  return { join: `${rep.join}\n     LEFT JOIN users am ON am.id = ${rep.idExpr}`, idExpr: rep.idExpr };
}

/**
 * "The rep of customer alias `alias` today" as SQL, for a query that maps many customers to their reps at once (route plans, plan
 * badges): { join (FROM-clause text, "" when off), idExpr }. Off = assigned_manager_id; on = the rep by channel. Pushes onto `params`.
 */
export async function repExprSql(alias, params, db = pool) {
  return repOfCustomerSql(alias, params, { as: "own_h", db });
}

// ---- the rep who ACTS for a customer (plan D1c2) -----------------------------------------------------------------------------------
// The readers that give a customer's rep something to do or tell him something (debt and reorder tasks, Vaghinak's chasers, the order /
// wish / cancel notifications, the KAD OS contact, a new customer's route plan, market-gap tasks, the "no owner" checks) all ask
// these two. Switch off: customers.assigned_manager_id, exactly as before D1c. Switch on: the person holding the customer's channel on the
// day (migration 281's rule); a customer with no channel, an unknown / closed channel or a channel without an active rep -> NULL (nobody),
// and each reader then does what it always did for a customer without a rep.

/**
 * "The rep of customer alias `alias` on `day`" as SQL: { join (FROM-clause text, "" when off), idExpr (NULL = nobody) }. The switch is read
 * once per call (ownerLive, kept 30 s). When on, the holders of the day are joined ONCE per query (channel_holders_on), never one
 * customer_rep_on call per row (~0.2 ms each: 20,000 customers 3.8 s against 30 ms). `day` "YYYY-MM-DD" (default today in Yerevan):
 * today reads customers.sales_channel (what visibility reads; migration 263's trigger keeps it equal to the history), another day the
 * customer's channel on that day (customer_channel_on). `as` names the join (unique within the query). Pushes the day onto `params` when on.
 * `live`: the switch as the caller read it in its own transaction (while it is being switched the kept value is still the old one).
 */
export async function repOfCustomerSql(alias, params, { day = null, as = "rep_h", db = pool, live = null } = {}) {
  if (!(live ?? (await ownerLive(db)))) return { join: "", idExpr: `${alias}.assigned_manager_id` };
  const today = yerevanToday();
  params.push(day ?? today);
  const n = params.length;
  const channel = day && day !== today ? `customer_channel_on(${alias}.id, $${n}::date)` : `${alias}.sales_channel`;
  return { join: `LEFT JOIN channel_holders_on($${n}::date) ${as} ON ${as}.channel_key = channel_key(${channel})`, idExpr: `${as}.owner_user_id` };
}

/** The rep (users.id) of ONE customer on `day` (default today), or null: off = assigned_manager_id, on = customer_rep_on (the rule). */
export async function repOfCustomer(db, customerId, day = null) {
  const q = db ?? pool;
  if (!(await ownerLive(q))) {
    const { rows } = await q.query("SELECT assigned_manager_id FROM customers WHERE id = $1", [customerId]);
    return rows[0]?.assigned_manager_id ?? null;
  }
  return ownerOn(q, customerId, day ?? yerevanToday());
}

// ---- the preview ------------------------------------------------------------------------------------------------------------------
/**
 * Open customers whose rep would change when the switch goes on (today's assigned rep vs the rep by channel), grouped by rep; offices and
 * changes that move no sales rep's list are left out (ownerRules.js buildPreview).
 */
export async function ownerPreview(db = pool) {
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.sales_channel, c.checkin_for_all, c.assigned_manager_id AS now_id, nu.name AS now_name, nu.role AS now_role,
            nu.status AS now_status, h.owner_user_id AS channel_rep_id, cu.name AS channel_rep_name, cu.role AS channel_rep_role
       FROM customers c
       LEFT JOIN channel_holders_on($1::date) h ON h.channel_key = channel_key(c.sales_channel)
       LEFT JOIN users nu ON nu.id = c.assigned_manager_id
       LEFT JOIN users cu ON cu.id = h.owner_user_id
      WHERE c.closed_at IS NULL AND NOT c.checkin_for_all AND c.assigned_manager_id IS DISTINCT FROM h.owner_user_id
      ORDER BY c.name, c.id`,
    [yerevanToday()]
  );
  return buildPreview(rows);
}
