// Sales directions (owner, 2026-11-12: "let me add a new sales direction on the admin panel"). One place to create a direction and set its
// rules (migration 204); every screen and rule reads them from here (GET), so a new direction needs no code change.
//   GET    /api/sales-channels        every signed-in user (the dropdowns, the map, the cost model)
//   POST   /api/sales-channels        admin, CEO, sales director, accountant (canArrangeChannels, plan D1b): a new direction
//   PATCH  /api/sales-channels/:id    admin: name, order, active, manager, owner, rules (the code never changes: the Excel and every customer
//                                     carry it; a rename goes through POST /api/channels/:id/rename, plan D1b, which rewrites every copy)
import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth, requireAdmin } from "../../middleware/auth.js";
import { ownsSalesChannels, canArrangeChannels } from "../../shared/roles.js";
import { staffLeads, STAFF_LEADS } from "../channelOwners.js";
import { refreshChannelRules, RULE_COLUMNS, VISIT_MODES, DEBT_MODES, COMMISSION_KINDS, VISIT_TYPE_KEYS } from "../../shared/salesChannelRules.js";
import { normalizeCode, codeProblem } from "../channelArrangeRules.js";
import { logChannelChange } from "../channelArrange.js";

export const salesChannelsRouter = Router();
salesChannelsRouter.use(requireAuth);

const COLUMNS = `c.id, c.code, c.name, c.active, c.manager_user_id, u.name AS manager_name, u.status AS manager_status, c.owner_role, c.display_order,
  ${RULE_COLUMNS.map((k) => `c.${k}`).join(", ")}`;

// counts = how many customers each direction has (the admin screen only: every phone reads this list at start)
// held=1 adds held_today: somebody's channel row (staff_assignments) covers today -- the Staff "Channels & clients" then starts a give
// tomorrow (plan D1c3 (a)), as the Channels & reps sheet does
async function listChannels(db = pool, { counts = false, held = false } = {}) {
  const count = counts ? ", (SELECT count(*)::int FROM customers cu WHERE cu.sales_channel = c.code) AS customer_count" : "";
  const heldSql = held
    ? `, EXISTS (SELECT 1 FROM staff_assignments a WHERE a.channel_code IS NOT NULL AND channel_key(a.channel_code) = channel_key(c.code)
         AND a.from_date <= (now() AT TIME ZONE 'Asia/Yerevan')::date AND (a.to_date IS NULL OR a.to_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date)) AS held_today`
    : "";
  const { rows } = await db.query(`SELECT ${COLUMNS}${count}${heldSql} FROM sales_channels c LEFT JOIN users u ON u.id = c.manager_user_id ORDER BY c.display_order, c.code`);
  return rows;
}

// the write is committed: a failed re-read of the rules is logged, never answered as an error (the lazy refresh catches up)
async function refreshQuietly() {
  await refreshChannelRules().catch((err) => console.error("Sales direction rules could not be re-read:", err.message));
}

salesChannelsRouter.get("/", async (req, res) => {
  res.json(await listChannels(pool, { counts: req.query.counts === "1", held: req.query.held === "1" }));
});

class Invalid extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// The editable fields of a body, checked; `partial` = only those present (PATCH). Throws Invalid.
async function readFields(body, { partial, currentManagerId = undefined }) {
  const out = {};
  const has = (k) => body[k] !== undefined;
  if (!partial || has("name")) {
    const name = String(body.name ?? "").trim();
    if (!name || name.length > 60) throw new Invalid("A name of 1-60 characters is required", "name_required");
    out.name = name;
  }
  if (has("active")) {
    if (typeof body.active !== "boolean") throw new Invalid("active must be true or false");
    out.active = body.active;
  }
  if (has("display_order")) {
    const n = Number(body.display_order);
    if (!Number.isInteger(n) || n < 0 || n > 100000) throw new Invalid("display_order must be a whole number");
    out.display_order = n;
  }
  if (has("owner_role")) {
    if (!["sales_director", "accountant"].includes(body.owner_role)) throw new Invalid("owner_role must be sales_director or accountant");
    out.owner_role = body.owner_role;
  }
  // once the Staff list leads, the owner is set there (channelOwners.js): the same value sent back with another change is left out, a
  // different one is refused; a new direction just gets none (an older app sends one)
  const staffSetsOwner = has("manager_user_id") && (await staffLeads());
  if (staffSetsOwner && currentManagerId !== undefined && (body.manager_user_id ?? null) !== (currentManagerId ?? null)) throw new Invalid(STAFF_LEADS, "staff_leads");
  if (has("manager_user_id") && !staffSetsOwner) {
    if (body.manager_user_id === null) out.manager_user_id = null;
    // the manager the direction already has is kept as it is, even when that person was paused / left meanwhile (renaming or changing a rule
    // must not need a new manager first -- review 2026-11-12)
    else if (currentManagerId !== undefined && Number(body.manager_user_id) === currentManagerId) out.manager_user_id = currentManagerId;
    else {
      const id = Number(body.manager_user_id);
      if (!Number.isInteger(id)) throw new Invalid("manager_user_id must be a user id or null");
      // only an active person who can own a direction (a rep, the sales director, the accountant)
      const { rows } = await pool.query("SELECT role, status FROM users WHERE id = $1", [id]);
      if (!rows[0] || rows[0].status !== "active" || !ownsSalesChannels(rows[0].role)) throw new Invalid("The manager must be an active sales manager, sales director or accountant", "manager_invalid");
      out.manager_user_id = id;
    }
  }
  const enums = { visit_mode: VISIT_MODES, debt_mode: DEBT_MODES, commission_kind: COMMISSION_KINDS, visit_type_key: VISIT_TYPE_KEYS };
  for (const [k, allowed] of Object.entries(enums)) {
    if (has(k)) {
      if (!allowed.includes(body[k])) throw new Invalid(`${k} must be one of ${allowed.join(", ")}`);
      out[k] = body[k];
    }
  }
  for (const k of ["separate_plan", "route_autofill", "director_report_excluded"]) {
    if (has(k)) {
      if (typeof body[k] !== "boolean") throw new Invalid(`${k} must be true or false`);
      out[k] = body[k];
    }
  }
  if (has("cash_source")) {
    const v = body.cash_source === null ? "" : String(body.cash_source).trim();
    if (v.length > 40) throw new Invalid("cash_source is at most 40 characters");
    out.cash_source = v || null;
  }
  return out;
}

const sendInvalid = (res, err) => res.status(err.code === "staff_leads" ? 409 : 400).json({ error: err.message, code: err.code });

// admin, CEO, sales director, accountant (the "Channels & reps" screen, plan D1b); the rules of a direction stay admin-only (PATCH)
function requireArranger(req, res, next) {
  if (!canArrangeChannels(req.user?.role)) return res.status(403).json({ error: "Not allowed" });
  next();
}

salesChannelsRouter.post("/", requireArranger, async (req, res) => {
  // the rules and the manager of a new direction are the admin's (Settings > Admin > Sales directions); the others give code, name, order
  const raw = req.body ?? {};
  const body = req.user.role === "admin" ? raw : Object.fromEntries(["code", "name", "display_order"].filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]]));
  const code = normalizeCode(body.code);
  // the code is how the Excel writes the direction ("Sales Rep" / "Assigned To"); letters, digits, spaces, - and _ only
  const problem = codeProblem(code);
  if (problem === "code_invalid") {
    return res.status(400).json({ error: "The code must be 1-40 letters, digits, spaces, - or _, exactly as in the Excel", code: "code_invalid" });
  }
  if (problem === "code_reserved") return res.status(400).json({ error: "This code is reserved", code: "code_reserved" });
  let fields;
  try {
    fields = await readFields({ name: code, ...body }, { partial: true });
  } catch (err) {
    if (err instanceof Invalid) return sendInvalid(res, err);
    throw err;
  }
  const { rows: dup } = await pool.query("SELECT code FROM sales_channels WHERE lower(code) = lower($1)", [code]);
  if (dup[0]) return res.status(409).json({ error: `The direction "${dup[0].code}" already exists`, code: "code_exists" });
  if (fields.display_order === undefined) {
    const { rows } = await pool.query("SELECT COALESCE(max(display_order), 0) + 10 AS n FROM sales_channels");
    fields.display_order = rows[0].n;
  }
  const cols = ["code", ...Object.keys(fields)];
  const vals = [code, ...Object.values(fields)];
  let rows;
  try {
    ({ rows } = await pool.query(
      `INSERT INTO sales_channels (${cols.join(", ")}, updated_at) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}, now()) RETURNING id`,
      vals
    ));
  } catch (err) {
    // two admins creating the same code at once: the unique index answers
    if (err.code === "23505") return res.status(409).json({ error: `The direction "${code}" already exists`, code: "code_exists" });
    throw err;
  }
  await logChannelChange(pool, { kind: "create", channelId: rows[0].id, newCode: code, counts: { name: fields.name }, actor: req.user }).catch((err) =>
    console.error("Sales direction change could not be logged:", err.message)
  );
  await refreshQuietly();
  const created = (await listChannels(pool, { counts: true })).find((c) => c.id === rows[0].id);
  res.status(201).json(created);
});

salesChannelsRouter.patch("/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return res.status(404).json({ error: "Not found" });
  if (req.body?.code !== undefined) return res.status(400).json({ error: "The code of a direction cannot be changed", code: "code_locked" });
  const { rows: cur } = await pool.query("SELECT manager_user_id FROM sales_channels WHERE id = $1", [id]);
  if (!cur[0]) return res.status(404).json({ error: "Not found" });
  let fields;
  try {
    fields = await readFields(req.body ?? {}, { partial: true, currentManagerId: cur[0].manager_user_id });
  } catch (err) {
    if (err instanceof Invalid) return sendInvalid(res, err);
    throw err;
  }
  if (!Object.keys(fields).length) return res.status(400).json({ error: "Nothing to change" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const sets = Object.keys(fields).map((k, i) => `${k} = $${i + 2}`);
    const { rows } = await client.query(`UPDATE sales_channels SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING code`, [id, ...Object.values(fields)]);
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Not found" });
    }
    // a new "visit frequency type": the customers that follow the defaults get the new default at once (the trigger of migration 162)
    if (fields.visit_type_key !== undefined) {
      await client.query(
        `UPDATE customers SET visit_frequency_days = visit_frequency_days WHERE sales_channel = $1 AND NOT visit_frequency_manual`,
        [rows[0].code]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  await refreshQuietly();
  res.json((await listChannels(pool, { counts: true })).find((c) => c.id === id));
});
