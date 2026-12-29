import { Router } from "express";
import bcrypt from "bcryptjs";
import { pool } from "../../db/pool.js";
import { requireAuth, requireAdmin } from "../../middleware/auth.js";
import { PICKABLE_ROLES, resolveRole, canPlanForOthers, canReassignCustomers, rolesWhere, ownsCustomers } from "../../shared/roles.js";
import { passwordChangeLimiter } from "../../system/routes/auth.js";
import { normalizePhoneForStorage } from "../../shared/phoneFormat.js";
import { isTestUser, previewPurge, purgeUser } from "../userPurge.js";
import { handOverTasks } from "../taskHandover.js";
import { ensureRepDesk } from "../../money/payments2/desks.js";
import { CASH_IN_HAND_SQL } from "../../money/cashCustody.js";
import { staffForLogin, loginStatusToStaff, loginNameToStaff, dropEmptyStaffOf } from "../staffLink.js";
import { inTransaction } from "../staffAudit.js";
import { keepHandedTasks } from "../autoTaskHandover.js";
import { ownerLive } from "../../customers/owner.js";
import { staffLeads, syncChannelOwners, afterSync } from "../channelOwners.js";

// Every sales rep has a cash desk of his own (owner, 2026-11-02): made when he is created or becomes a rep. A failure here must not undo
// the account itself -- the desk can still be made from Bank & cash desks.
async function giveRepDesk(userId) {
  try {
    await ensureRepDesk(pool, userId);
  } catch (err) {
    console.error("[users] cash desk for a new rep", err.message);
  }
}

// A sales rep's login brings its Staff record (team/staffLink.js). Like the desk: a failure here must not undo the account -- the person
// can still be added in Staff by hand.
async function giveStaffRecord(user, actor) {
  try {
    return await inTransaction((db) => staffForLogin(db, user, actor));
  } catch (err) {
    console.error("[users] staff record for a new rep", err.message);
    return null;
  }
}

export const usersRouter = Router();

usersRouter.use(requireAuth);

// Just enough to populate the "plan for" rep picker -- no email/other PII,
// open to any canPlanForOthers role (not admin-only like the rest of this
// router), since a Sales Director planning their team's routes has no
// other reason to need the full admin user-management list.
usersRouter.get(
  "/plannable",
  (req, res, next) => {
    if (!canPlanForOthers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
    next();
  },
  async (req, res) => {
    const { rows } = await pool.query(
      "SELECT id, name, position, map_color FROM users WHERE role = 'sales_manager' AND status = 'active' ORDER BY name"
    );
    res.json(rows);
  }
);

// The customer card's "Assigned manager" picker -- deliberately a
// different (wider) role set than /plannable above. /plannable backs
// field-visit contexts (route/plan pickers, map filters) where a sales
// director has no business appearing since they don't do field visits
// themselves; this backs office-owned channels like OEM/CVO/PCO, which
// are assigned to the sales director, not an individual field rep.
usersRouter.get(
  "/assignable-managers",
  (req, res, next) => {
    if (!canReassignCustomers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
    next();
  },
  async (req, res) => {
    const { rows } = await pool.query(
      "SELECT id, name, position, role FROM users WHERE role IN ('sales_manager', 'sales_director') AND status = 'active' ORDER BY role, name"
    );
    res.json(rows);
  }
);

usersRouter.use(requireAdmin);

usersRouter.get("/", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, email, name, role, role_title, position, phone, name_hy, created_at,
            last_seen_at, last_seen_app_version, last_seen_user_agent,
            status, status_changed_at, status_note, map_color,
            -- the sign-in lock (auth.js: 5 wrong passwords = 15 minutes): the Team page shows it and can lift it
            (locked_until IS NOT NULL AND locked_until > now()) AS login_locked, locked_until, failed_login_attempts
     FROM users WHERE role <> 'customer' ORDER BY (status = 'active') DESC, created_at DESC`
  );
  res.json(rows);
});

// Editable profile fields for an existing staff member -- deliberately not
// role (a role change has broader implications, e.g. re-checking whatever
// that user was assigned/plans/approves elsewhere, so it's out of scope
// for a quick "fix a typo in their phone number" edit) and not password
// (its own endpoint below, with its own rate limit and session-invalidation
// behavior).
const EDITABLE_PROFILE_FIELDS = ["name", "name_hy", "email", "position", "phone"];

usersRouter.patch("/:id", async (req, res) => {
  if (req.body?.email !== undefined && !req.body.email) {
    return res.status(400).json({ error: "Email cannot be empty" });
  }
  if (req.body?.name !== undefined && !req.body.name) {
    return res.status(400).json({ error: "Name cannot be empty" });
  }

  const updates = [];
  const params = [];
  // a sales rep's "Sales channel" follows the Staff list once it leads (channelOwners.js): an older app still sends it with every save
  const skipPosition = req.body?.position !== undefined && (await staffLeads()) && (await pool.query("SELECT role FROM users WHERE id = $1", [req.params.id])).rows[0]?.role === "sales_manager";
  for (const field of EDITABLE_PROFILE_FIELDS) {
    if (req.body?.[field] === undefined) continue;
    if (field === "position" && skipPosition) continue;
    const value = field === "email" ? String(req.body.email).toLowerCase() : field === "phone" ? normalizePhoneForStorage(req.body.phone) : req.body[field] || null;
    params.push(value);
    updates.push(`${field} = $${params.length}`);
  }
  // The rep's colour on the map ("Colour by Rep"): #rrggbb, or null/"" to go back to the automatic colour.
  if (req.body?.map_color !== undefined) {
    const color = req.body.map_color ? String(req.body.map_color).toLowerCase() : null;
    if (color !== null && !/^#[0-9a-f]{6}$/.test(color)) return res.status(400).json({ error: "map_color must look like #1a2b3c" });
    params.push(color);
    updates.push(`map_color = $${params.length}`);
  }
  if (!updates.length) return res.status(400).json({ error: "No editable fields provided" });

  params.push(req.params.id);
  try {
    // the name before the save: only a real rename is carried over to the linked Staff person
    const nameWas = req.body?.name === undefined ? undefined : (await pool.query("SELECT name FROM users WHERE id = $1", [req.params.id])).rows[0]?.name;
    const { rows } = await pool.query(
      `UPDATE users SET ${updates.join(", ")} WHERE id = $${params.length}
       RETURNING id, email, name, role, role_title, position, phone, name_hy, created_at,
                 last_seen_at, last_seen_app_version, last_seen_user_agent, map_color`,
      params
    );
    if (!rows[0]) return res.status(404).json({ error: "User not found" });
    // the name is typed once: renamed here, the linked Staff person follows (a failure there must not undo the profile save)
    if (nameWas !== undefined && nameWas !== rows[0].name) {
      await inTransaction((db) => loginNameToStaff(db, rows[0].id, nameWas, rows[0].name, req.user)).catch((err) => console.error("[users] staff name", err.message));
    }
    res.json(rows[0]);
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "A user with that email already exists" });
    }
    throw err;
  }
});

usersRouter.post("/", async (req, res) => {
  const { email, password, name, role, position } = req.body ?? {};

  if (!email || !password || !name || !role) {
    return res
      .status(400)
      .json({ error: "email, password, name and role are required" });
  }
  const picked = resolveRole(role);
  if (!picked) {
    return res.status(400).json({ error: `role must be one of: ${PICKABLE_ROLES.join(", ")}` });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: "password must be at least 8 characters" });
  }

  const passwordHash = await bcrypt.hash(password, 10);

  try {
    const { rows } = await pool.query(
      `INSERT INTO users (email, password_hash, name, role, role_title, position)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, email, name, role, role_title, position, created_at`,
      [String(email).toLowerCase(), passwordHash, name, picked.role, picked.role_title, position || null]
    );
    await giveRepDesk(rows[0].id);
    const staffId = await giveStaffRecord(rows[0], req.user);
    res.status(201).json({ ...rows[0], staff_id: staffId });
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "A user with that email already exists" });
    }
    throw err;
  }
});

// ---- Pause / offboard a rep (migration 135) -------------------------------------------------------------------------------
// The account stays (orders, check-ins and payments keep their history); what changes is that it can no longer log in, every open
// session dies, push is switched off, and the person disappears from rep lists, leaderboards, plans and Vaghinak (`status = 'active'`
// filters). Customers and open tasks can be handed over in the same step, region by region.
const STATUSES = ["active", "paused", "offboarded"];
const OPEN_ORDER_STATUSES = ["submitted", "confirmed", "packed_stock_out"];
const TAKES_CUSTOMERS = rolesWhere(ownsCustomers);

// What this person still holds, so the admin sees the checklist before pressing the button.
usersRouter.get("/:id/offboarding", async (req, res) => {
  const userId = Number(req.params.id);
  if (!userId) return res.status(400).json({ error: "Invalid user id" });
  const { rows: found } = await pool.query("SELECT id, name, role, position, status FROM users WHERE id = $1", [userId]);
  if (!found[0]) return res.status(404).json({ error: "User not found" });
  const [regions, tasks, cash, orders, rules, candidates] = await Promise.all([
    pool.query(
      `SELECT COALESCE(region, '') AS region, count(*)::int AS n FROM customers WHERE assigned_manager_id = $1
       GROUP BY COALESCE(region, '') ORDER BY (COALESCE(region, '') = ''), COALESCE(region, '')`,
      [userId]
    ),
    pool.query("SELECT count(*)::int AS n FROM tasks WHERE assignee_id = $1 AND status = 'open'", [userId]),
    pool.query(
      `SELECT COALESCE(SUM(p.amount_amd), 0)::float8 AS amount, count(*)::int AS n FROM payments p WHERE p.current_holder_id = $1 AND ${CASH_IN_HAND_SQL}`,
      [userId]
    ),
    pool.query("SELECT count(*)::int AS n FROM orders WHERE user_id = $1 AND status = ANY($2)", [userId, OPEN_ORDER_STATUSES]),
    pool.query("SELECT count(*)::int AS n FROM visit_plan_rules WHERE user_id = $1", [userId]),
    pool.query(
      `SELECT id, name, position, role FROM users WHERE status = 'active' AND role = ANY($1) AND id <> $2 ORDER BY role, name`,
      [TAKES_CUSTOMERS, userId]
    ),
  ]);
  res.json({
    user: found[0],
    regions: regions.rows,
    customers_total: regions.rows.reduce((sum, r) => sum + r.n, 0),
    open_tasks: tasks.rows[0].n,
    cash_held_amd: cash.rows[0].amount,
    cash_held_count: cash.rows[0].n,
    open_orders: orders.rows[0].n,
    plan_rules: rules.rows[0].n,
    candidates: candidates.rows,
  });
});

// Body: { status: 'paused' | 'offboarded' | 'active', note?, moves?: [{ region, to_user_id }], tasks_to_user_id? }
usersRouter.post("/:id/status", async (req, res) => {
  const userId = Number(req.params.id);
  const { status, note, moves = [], tasks_to_user_id: tasksTo } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: "Invalid user id" });
  if (!STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of: ${STATUSES.join(", ")}` });
  if (userId === req.user.id) return res.status(400).json({ error: "You can't switch off your own account" });
  if (!Array.isArray(moves)) return res.status(400).json({ error: "moves must be a list" });
  const cleanNote = String(note ?? "").trim().slice(0, 300) || null;

  const { rows: target } = await pool.query("SELECT id, role, status FROM users WHERE id = $1", [userId]);
  if (!target[0]) return res.status(404).json({ error: "User not found" });

  // Everyone who receives customers or tasks must be a real, active colleague.
  const receiverIds = [...new Set([...moves.map((m) => Number(m?.to_user_id)), ...(tasksTo ? [Number(tasksTo)] : [])])];
  if (status === "active" && receiverIds.length) return res.status(400).json({ error: "Nothing is handed over when an account is switched back on" });
  if (receiverIds.length) {
    const { rows: ok } = await pool.query("SELECT id FROM users WHERE id = ANY($1) AND status = 'active' AND role = ANY($2) AND id <> $3", [receiverIds, TAKES_CUSTOMERS, userId]);
    if (ok.length !== receiverIds.length) return res.status(400).json({ error: "Customers and tasks can only go to another active sales rep or director" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let movedCustomers = 0;
    let movedTasks = 0;
    const handedCustomers = [];
    if (status !== "active") {
      for (const m of moves) {
        const { rowCount, rows: handed } = await client.query(
          "UPDATE customers SET assigned_manager_id = $1 WHERE assigned_manager_id = $2 AND COALESCE(region, '') = $3 RETURNING id",
          [Number(m.to_user_id), userId, String(m.region ?? "")]
        );
        movedCustomers += rowCount;
        handedCustomers.push(...handed.map((c) => c.id));
      }
      // An open task about a customer follows the customer; the rest goes to the person chosen for tasks (if any).
      const followed = await client.query(
        `UPDATE tasks t SET assignee_id = c.assigned_manager_id, deadline_reminder_sent_on = NULL, updated_at = now()
         FROM customers c, users nu
         WHERE t.assignee_id = $1 AND t.status = 'open' AND c.id = t.customer_id
           AND c.assigned_manager_id <> $1 AND nu.id = c.assigned_manager_id AND nu.status = 'active'
           AND ($2::int[] IS NULL OR c.id = ANY($2))
         RETURNING t.id`,
        // owner by channel on: assigned_manager_id is not the customer's rep any more, so only the customers handed over right here
        [userId, (await ownerLive(client)) ? handedCustomers : null]
      );
      const handedTasks = followed.rows.map((r) => r.id);
      movedTasks += followed.rowCount;
      if (tasksTo) {
        const rest = await client.query("UPDATE tasks SET assignee_id = $2, deadline_reminder_sent_on = NULL, updated_at = now() WHERE assignee_id = $1 AND status = 'open' RETURNING id", [userId, Number(tasksTo)]);
        movedTasks += rest.rowCount;
        handedTasks.push(...rest.rows.map((r) => r.id));
      }
      // handed to a person on purpose: they do not follow the customer's rep away from him (autoTaskHandover.js)
      await keepHandedTasks(client, handedTasks);
    }
    const { rows } = await client.query(
      `UPDATE users SET status = $2, status_note = $3, status_changed_at = now(), status_changed_by = $4,
              token_version = CASE WHEN $2 = 'active' THEN token_version ELSE token_version + 1 END
       WHERE id = $1
       RETURNING id, email, name, role, role_title, position, phone, name_hy, created_at, last_seen_at, last_seen_app_version, last_seen_user_agent, status, status_changed_at, status_note`,
      [userId, status, status === "active" ? null : cleanNote, req.user.id]
    );
    if (status !== "active") await client.query("DELETE FROM push_subscriptions WHERE user_id = $1", [userId]);
    // left: the linked Staff person's last working day; back after leaving: works again (team/staffLink.js). Saved with the status.
    const staff = await loginStatusToStaff(client, userId, target[0].status, status, req.user);
    // a login switched off no longer owns a channel; switched back on it can again (channelOwners.js)
    const synced = await syncChannelOwners(client);
    await client.query("COMMIT");
    await afterSync(synced);
    res.json({ user: rows[0], moved_customers: movedCustomers, moved_tasks: movedTasks, staff });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
});

// A role change is deliberately its own endpoint, not folded into the
// quick profile-edit PATCH /:id above (see EDITABLE_PROFILE_FIELDS'
// comment) -- broader implications (what that user is assigned/plans/
// approves elsewhere) mean it should be a distinct, considered admin
// action, not a side effect of fixing a typo in someone's phone number.
usersRouter.patch("/:id/role", async (req, res) => {
  const picked = resolveRole(req.body?.role);
  if (!picked) {
    return res.status(400).json({ error: `role must be one of: ${PICKABLE_ROLES.join(", ")}` });
  }
  // Same self-lockout guard as DELETE /:id below -- an admin demoting
  // their own account out of admin would need another admin to undo it.
  if (Number(req.params.id) === req.user.id) {
    return res.status(400).json({ error: "You can't change your own role" });
  }
  const { rows } = await pool.query(
    `UPDATE users SET role = $1, role_title = $3 WHERE id = $2
     RETURNING id, email, name, role, role_title, position, phone, name_hy, created_at,
               last_seen_at, last_seen_app_version, last_seen_user_agent, status`,
    [picked.role, req.params.id, picked.role_title]
  );
  if (!rows[0]) return res.status(404).json({ error: "User not found" });
  await giveRepDesk(rows[0].id);
  await giveStaffRecord(rows[0], req.user);
  // the owner of a shared channel is the highest role: a new role can change it (channelOwners.js)
  await afterSync(await syncChannelOwners(pool));
  res.json(rows[0]);
});

usersRouter.patch("/:id/password", passwordChangeLimiter, async (req, res) => {
  const password = req.body?.password;
  if (!password || password.length < 8) {
    return res.status(400).json({ error: "password must be at least 8 characters" });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  // Bumping token_version invalidates any session cookie already issued to
  // this user, so a reset password (e.g. after a suspected compromise)
  // actually logs them out everywhere instead of just changing the hash.
  // A new password also lifts the sign-in lock: the admin resets it precisely because the person cannot get in.
  const { rowCount } = await pool.query(
    "UPDATE users SET password_hash = $1, token_version = token_version + 1, failed_login_attempts = 0, locked_until = NULL WHERE id = $2",
    [passwordHash, req.params.id]
  );
  if (!rowCount) return res.status(404).json({ error: "User not found" });
  res.status(204).end();
});

// Lift the sign-in lock now (owner, 2026-10-28: "Admin should also be able to manage these kind of issues by admin panel")
// instead of waiting the 15 minutes or running SQL on the droplet. The password stays.
usersRouter.post("/:id/unlock", async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: "Invalid user id" });
  const { rowCount } = await pool.query("UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1", [userId]);
  if (!rowCount) return res.status(404).json({ error: "User not found" });
  res.json({ ok: true });
});

// The DELETE /:id 23503 case below ("they have activity records") is real
// -- most tables referencing users(id) aren't ON DELETE CASCADE/SET NULL on
// purpose, so the audit trail survives a rep leaving. But it also means a
// throwaway test account that did a couple of check-ins can never be
// removed at all. These three groups back a narrow admin escape hatch for
// exactly that case: "show me everything connected to this account, let me
// clear the safe stuff, then delete the user."
//
// AUTO_CLEAR: rows that are this user's *own* activity (or a stale
// reviewer/approver pointer on someone else's row that's safe to null out)
// -- clearing these never touches another person's business record.
const AUTO_CLEAR = [
  { table: "checkins", column: "user_id", mode: "delete", label: "checkins" },
  { table: "cash_expenses", column: "user_id", mode: "delete", label: "cash_expenses" },
  { table: "customer_edit_requests", column: "requested_by", mode: "delete", label: "edit_requests_made" },
  { table: "customer_edit_requests", column: "reviewed_by", mode: "null", label: "edit_requests_reviewed" },
  { table: "visit_plans", column: "reviewed_by", mode: "null", label: "visit_plans_reviewed" },
  { table: "perf_plans", column: "submitted_by", mode: "null", label: "perf_plans_submitted" },
  { table: "perf_plans", column: "approved_by", mode: "null", label: "perf_plans_approved" },
  { table: "perf_plans", column: "closed_by", mode: "null", label: "perf_plans_closed" },
];

// MUST_RESOLVE: rows that are someone *else's* real record (a customer, a
// payment, a cash handoff, a delivery/warehouse assignment, a plan this
// user authored for someone else) -- auto-deleting or renumbering these
// would silently destroy business data or an audit trail, so the admin has
// to resolve each by hand (reassign the customer, wait out the handoff
// history, etc.) first. The delete-records action below refuses outright
// while any of these is non-zero.
const MUST_RESOLVE = [
  { table: "customers", column: "created_by", label: "customers_created" },
  { table: "customers", column: "assigned_manager_id", label: "customers_assigned" },
  { table: "visit_plans", column: "created_by", label: "visit_plans_authored_for_others", extra: "user_id != $1" },
  { table: "visit_plan_rules", column: "created_by", label: "visit_plan_rules_authored_for_others", extra: "user_id != $1" },
  { table: "perf_plans", column: "created_by", label: "perf_plans_authored" },
  { table: "perf_plan_audit", column: "actor_id", label: "perf_plan_audit_entries" },
  { table: "perf_plan_comments", column: "author_id", label: "perf_plan_comments" },
  { table: "payments", column: "sales_manager_id", label: "payments_as_sales_manager" },
  { table: "payments", column: "created_by", label: "payments_created" },
  { table: "pod_records", column: "driver_id", label: "deliveries_as_driver" },
  { table: "delivery_routes", column: "driver_id", label: "delivery_routes_as_driver" },
  { table: "delivery_routes", column: "created_by", label: "delivery_routes_created" },
  // recorded in Cashflow: taken out there first, or the money stays there with nothing behind it (money/expenseRecording.js)
  { table: "cash_expenses", column: "user_id", label: "cash_expenses_in_cashflow", extra: "cash_entry_id IS NOT NULL" },
  { table: "cash_handoffs", column: "from_user_id", label: "cash_handoffs_sent" },
  { table: "cash_handoffs", column: "to_user_id", label: "cash_handoffs_received" },
  { table: "cash_handoffs", column: "submitted_by", label: "cash_handoffs_submitted" },
  { table: "cash_handoffs", column: "confirmed_by", label: "cash_handoffs_confirmed" },
  { table: "cash_handoffs", column: "rejected_by", label: "cash_handoffs_rejected" },
];

// WILL_CASCADE: already ON DELETE CASCADE, so deleting the user row itself
// takes care of these with no action needed here -- never blocking. Purely
// informational, so an admin sees "this also deletes N orders" up front
// instead of discovering it after the fact.
const WILL_CASCADE = [
  { table: "orders", column: "user_id", label: "orders" },
  { table: "visit_plans", column: "user_id", label: "visit_plans" },
  { table: "visit_plan_rules", column: "user_id", label: "visit_plan_rules" },
  { table: "push_subscriptions", column: "user_id", label: "push_subscriptions" },
  { table: "notifications", column: "user_id", label: "notifications" },
];

async function countRows(pool, list, userId) {
  const out = {};
  for (const { table, column, label, extra } of list) {
    const where = extra ? `${column} = $1 AND ${extra}` : `${column} = $1`;
    // table/column/extra all come from the fixed arrays above, never from
    // request input, so this interpolation carries no injection risk.
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, [userId]);
    out[label || `${table}.${column}`] = rows[0].n;
  }
  return out;
}

// What's connected to this account -- backs the admin's "records connected
// to this user" sheet before they attempt DELETE /:id/records.
usersRouter.get("/:id/deletion-report", async (req, res) => {
  const userId = Number(req.params.id);
  if (!userId) return res.status(400).json({ error: "Invalid user id" });
  const { rows } = await pool.query("SELECT id, name, email FROM users WHERE id = $1", [userId]);
  if (!rows[0]) return res.status(404).json({ error: "User not found" });

  // Test accounts (name says "test") can be wiped completely -- see userPurge.js; the preview is shown first.
  const purgeAllowed = isTestUser(rows[0]) && userId !== req.user.id;
  const purge = purgeAllowed ? await previewPurge(pool, userId) : null;

  const mustResolve = await countRows(pool, MUST_RESOLVE, userId);
  const willClear = await countRows(pool, AUTO_CLEAR, userId);
  const willCascade = await countRows(pool, WILL_CASCADE, userId);

  res.json({
    user: rows[0],
    mustResolve,
    willClear,
    willCascade,
    canDeleteRecords: Object.values(mustResolve).every((n) => n === 0),
    purgeAllowed,
    purge,
  });
});

// Deletes a TEST user and everything connected to them (see userPurge.js) in one transaction.
usersRouter.post("/:id/purge", async (req, res) => {
  const userId = Number(req.params.id);
  if (!userId) return res.status(400).json({ error: "Invalid user id" });
  if (userId === req.user.id) return res.status(400).json({ error: "You can't delete your own account" });
  if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirmation required" });
  const { rows } = await pool.query("SELECT id, name, email FROM users WHERE id = $1", [userId]);
  if (!rows[0]) return res.status(404).json({ error: "User not found" });
  if (!isTestUser(rows[0])) return res.status(403).json({ error: "Only test users (the name contains \"test\") can be deleted with all their data" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const preview = await previewPurge(client, userId);
    await purgeUser(client, userId, req.user.id);
    await client.query("COMMIT");
    console.info(`[purge] admin ${req.user.id} deleted test user ${userId} (${rows[0].email}) with`, JSON.stringify(preview.willDelete));
    res.json({ deleted: preview.willDelete, kept: preview.willKeep });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23503") {
      console.error("[purge] blocked by", err.constraint, err.detail);
      return res.status(409).json({ error: "Something still references this user, so nothing was deleted. Ask the developer to look at it.", constraint: err.constraint });
    }
    throw err;
  } finally {
    client.release();
  }
});

// Clears every AUTO_CLEAR row for this user, so a subsequent DELETE /:id no
// longer 23503s on them -- refuses if anything in MUST_RESOLVE is still
// non-zero (re-checked here, inside the transaction, in case the admin's
// last report is stale).
usersRouter.delete("/:id/records", async (req, res) => {
  const userId = Number(req.params.id);
  if (!userId) return res.status(400).json({ error: "Invalid user id" });
  if (userId === req.user.id) {
    return res.status(400).json({ error: "You can't delete your own records" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const mustResolve = await countRows(client, MUST_RESOLVE, userId);
    if (Object.values(mustResolve).some((n) => n > 0)) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "This user still has records that must be resolved manually (customers, payments, cash handoffs, or delivery/warehouse assignments) before their records can be cleared.",
        mustResolve,
      });
    }
    for (const { table, column, mode } of AUTO_CLEAR) {
      const sql = mode === "delete" ? `DELETE FROM ${table} WHERE ${column} = $1` : `UPDATE ${table} SET ${column} = NULL WHERE ${column} = $1`;
      await client.query(sql, [userId]);
    }
    await client.query("COMMIT");
    res.status(204).end();
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

usersRouter.delete("/:id", async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: "Invalid user id" });
  if (userId === req.user.id) {
    return res.status(400).json({ error: "You can't delete your own account" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // their tasks pass to the next manager instead of being deleted with them (taskHandover.js)
    await handOverTasks(client, userId);
    // a Staff record that was only this login's empty shell goes with it; a person with any pay history stays (team/staffLink.js)
    await dropEmptyStaffOf(client, userId);
    const { rowCount } = await client.query("DELETE FROM users WHERE id = $1", [userId]);
    if (!rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User not found" });
    }
    await client.query("COMMIT");
    res.status(204).end();
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // Many tables reference users(id) without ON DELETE CASCADE (checkins,
    // customers.created_by, cash expenses, visit plans, cash handoffs,
    // performance records, ...) -- any account that ever actually did
    // something in the app hits this, and the admin UI had no handling for
    // it at all (a raw 500 the delete button's click handler silently
    // swallowed, so tapping "delete" looked like it did nothing).
    if (err.code === "23503") {
      return res.status(409).json({
        error:
          "Can't delete this user: they have activity records (check-ins, orders, payments, etc.) that must be kept for the audit trail. Reset their password instead if you just want to disable access.",
      });
    }
    throw err;
  } finally {
    client.release();
  }
});
