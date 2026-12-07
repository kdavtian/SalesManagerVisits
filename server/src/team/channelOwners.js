// Whose a sales channel is, said in ONE place (docs/staff-roadmap.md, point 5; owner, 2026-12-06: "Admin records sales channel in separate
// field, then user can record elsewhere. Maybe they can conflict"). The Staff "Channels & clients" list (staff_assignments) is that place.
// Two older fields are kept, because many screens read them: the channel's owner (sales_channels.manager_user_id: route suggestions, the
// new-customer autofill, the cash hand-over owner, Team performance) and a sales rep's admin "Sales channel" (users.position). Once an admin
// has finished the one-time check (app_settings.staff_channels_lead), both are written from the Staff list here and typed nowhere else.
//
// The owner of a channel TODAY = among the people whose row covers today, who work here today and have an app login that can own a
// channel: a sales rep first, then the sales director, then the accountant (a manager above a rep can count the same channel); the latest
// "from" day wins a tie. Nobody in Staff -> nobody.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { refreshChannelRules } from "../shared/salesChannelRules.js";

const RANK = { sales_manager: 1, sales_director: 2, accountant: 3 };
export const STAFF_LEADS = "Whose a channel is, is set in Staff: the person's \"Channels & clients\"";

export async function staffLeads(db = pool) {
  const { rows } = await db.query("SELECT staff_channels_lead FROM app_settings WHERE id = 1");
  return rows[0]?.staff_channels_lead === true;
}

// Map(lower(code) -> { user_id, name, staff_id }) for every channel somebody in Staff has today.
export async function ownersToday(db = pool, today = yerevanToday()) {
  const { rows } = await db.query(
    `SELECT lower(a.channel_code) AS code, u.id AS user_id, u.name, u.role, s.id AS staff_id, a.from_date::text AS from_date
       FROM staff_assignments a
       JOIN staff_members s ON s.id = a.staff_id
       JOIN users u ON u.id = s.user_id
      WHERE a.channel_code IS NOT NULL AND a.from_date <= $1 AND (a.to_date IS NULL OR a.to_date >= $1)
        AND s.active AND (s.start_date IS NULL OR s.start_date <= $1) AND (s.end_date IS NULL OR s.end_date >= $1)
        AND u.status = 'active' AND u.role = ANY($2)`,
    [today, Object.keys(RANK)]
  );
  const out = new Map();
  for (const r of rows) {
    const cur = out.get(r.code);
    const better = !cur || RANK[r.role] < RANK[cur.role] || (RANK[r.role] === RANK[cur.role] && (r.from_date > cur.from_date || (r.from_date === cur.from_date && r.staff_id < cur.staff_id)));
    if (better) out.set(r.code, r);
  }
  return out;
}

// The channels each active sales rep login has in Staff today: Map(user id -> [codes in the channels' own order]).
async function repChannelsToday(db, today) {
  const { rows } = await db.query(
    `SELECT DISTINCT s.user_id, c.code, c.display_order
       FROM staff_assignments a
       JOIN staff_members s ON s.id = a.staff_id
       JOIN users u ON u.id = s.user_id AND u.role = 'sales_manager' AND u.status = 'active'
       JOIN sales_channels c ON lower(c.code) = lower(a.channel_code) AND c.active
      WHERE a.from_date <= $1 AND (a.to_date IS NULL OR a.to_date >= $1)
        AND s.active AND (s.start_date IS NULL OR s.start_date <= $1) AND (s.end_date IS NULL OR s.end_date >= $1)
      ORDER BY s.user_id, c.display_order, c.code`,
    [today]
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.user_id)) out.set(r.user_id, []);
    out.get(r.user_id).push(r.code);
  }
  return out;
}

/**
 * What the Admin fields say against what the Staff list says, today.
 * -> { lead, channels: [{ id, code, name, admin: { id, name } | null, staff: { id, name, staff_id } | null, admin_staff_id }],
 *      logins: [{ user_id, name, position, becomes }] }  (only the places that differ)
 */
export async function channelCheck(db = pool, today = yerevanToday()) {
  // one after another: db can be a transaction client, which runs one query at a time
  const lead = await staffLeads(db);
  const owners = await ownersToday(db, today);
  const held = await repChannelsToday(db, today);
  const { rows: holding } = await db.query(
    `SELECT DISTINCT a.staff_id, lower(a.channel_code) AS code FROM staff_assignments a
      WHERE a.channel_code IS NOT NULL AND a.from_date <= $1 AND (a.to_date IS NULL OR a.to_date >= $1)`,
    [today]
  );
  const holds = new Set(holding.map((h) => `${h.staff_id}|${h.code}`));
  const { rows: channels } = await db.query(
    `SELECT c.id, c.code, c.name, c.manager_user_id, u.name AS manager_name, s.id AS manager_staff_id
       FROM sales_channels c LEFT JOIN users u ON u.id = c.manager_user_id LEFT JOIN staff_members s ON s.user_id = c.manager_user_id
      WHERE c.active ORDER BY c.display_order, c.code`
  );
  const out = [];
  for (const c of channels) {
    const staff = owners.get(c.code.toLowerCase()) ?? null;
    if ((staff?.user_id ?? null) === (c.manager_user_id ?? null)) continue;
    out.push({
      id: c.id, code: c.code, name: c.name,
      admin: c.manager_user_id ? { id: c.manager_user_id, name: c.manager_name } : null,
      staff: staff ? { id: staff.user_id, name: staff.name, staff_id: staff.staff_id } : null,
      admin_staff_id: c.manager_staff_id ?? null,
      // the Admin person has it in Staff too, but somebody ranked higher (role) also has it: Staff names that person
      admin_holds: c.manager_staff_id != null && holds.has(`${c.manager_staff_id}|${c.code.toLowerCase()}`),
    });
  }
  const { rows: reps } = await db.query("SELECT id, name, position FROM users WHERE role = 'sales_manager' AND status = 'active' ORDER BY name");
  const logins = [];
  for (const u of reps) {
    const becomes = positionFor(u.position, held.get(u.id));
    if (becomes !== undefined && becomes !== (u.position ?? null)) logins.push({ user_id: u.id, name: u.name, position: u.position ?? null, becomes });
  }
  return { lead, channels: out, logins };
}

// A rep's admin "Sales channel" from their Staff channels today: kept when it is one of them, else the first; undefined = Staff has none
// for them (the field is left as it is: it is still the autofill's last guess).
function positionFor(position, codes) {
  if (!codes?.length) return undefined;
  const cur = String(position ?? "").trim().toLowerCase();
  return codes.find((c) => c.toLowerCase() === cur) ?? codes[0];
}

/** Writes the channel owners and the reps' "Sales channel" from the Staff list (only when Staff leads). Run in the caller's transaction or alone. */
export async function syncChannelOwners(db = pool, today = yerevanToday(), { force = false } = {}) {
  if (!force && !(await staffLeads(db))) return { channels: 0, logins: 0 };
  // one sync at a time (a save and the hourly job): the second waits, then reads what the first committed, so the last write is right.
  // Held until the caller's transaction ends; alone (pool), only for this statement, which is why the job runs in a transaction.
  await db.query("SELECT pg_advisory_xact_lock(7240501)");
  const check = await channelCheck(db, today);
  for (const c of check.channels) {
    await db.query("UPDATE sales_channels SET manager_user_id = $2, updated_at = now() WHERE id = $1", [c.id, c.staff?.id ?? null]);
  }
  for (const u of check.logins) await db.query("UPDATE users SET position = $2 WHERE id = $1", [u.user_id, u.becomes]);
  return { channels: check.channels.length, logins: check.logins.length };
}

/** After the transaction that synced: the in-memory channel rules (they carry the owner) are read again when an owner changed. */
export async function afterSync(done) {
  if (done?.channels) await refreshChannelRules().catch((err) => console.error("[channel owners] rules could not be re-read:", err.message));
}

/** The hourly job: a row that starts or ends today changes the owner without anybody saving anything. */
export async function syncChannelOwnersJob() {
  const client = await pool.connect();
  let done;
  try {
    await client.query("BEGIN");
    done = await syncChannelOwners(client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await afterSync(done);
  return done;
}

/** The admin finished the check: the Staff list leads from now on (the Admin fields are written from it at once). */
export async function startStaffLead(db, actor, today = yerevanToday()) {
  const done = await syncChannelOwners(db, today, { force: true });
  await db.query("UPDATE app_settings SET staff_channels_lead = true, staff_channels_lead_at = now(), staff_channels_lead_by = $1 WHERE id = 1", [actor?.id ?? null]);
  return done;
}
