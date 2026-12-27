// Writing the audit log (migration 277, owner 2026-12-28). Most of the app already keeps a history of its own (payments, orders, Cashflow,
// staff pay ...); this holds what nothing did: sign-ins, people and roles, settings, deletions, downloads and cash expenses.
//   writeAudit   one line, inside the caller's transaction when it has one (the change and its line are saved together)
//   auditTrail   the middleware for the rest: it looks at a few kinds of requests only (rulesFor), notes what was there before, and writes the
//                line after a successful answer. It never slows or fails the request itself.
import { pool } from "../db/pool.js";

export async function writeAudit(db, { user = null, area, action, entity = null, entityId = null, label = null, amount = null, before = null, after = null, reason = null, ip = null }) {
  await db.query(
    `INSERT INTO audit_log (user_id, user_name, area, action, entity, entity_id, label, amount_amd, before, after, reason, ip) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [user?.id ?? null, user?.name ?? null, area, action, entity, entityId === null ? null : String(entityId), label, amount, before && JSON.stringify(before), after && JSON.stringify(after), reason, ip]
  );
}
const quietly = (line) => writeAudit(pool, line).catch((err) => console.error("Audit line not written:", err.message));
export { quietly as writeAuditQuietly };

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** Only what changed: { before, after } or null. `hidden`: said as changed, never shown (a PIN). */
export function changesOf(before, after, { skip = new Set(), hidden = new Set() } = {}) {
  const out = { before: {}, after: {} };
  for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (skip.has(k) || same(before?.[k], after?.[k])) continue;
    out.before[k] = hidden.has(k) ? "•••" : (before?.[k] ?? null);
    out.after[k] = hidden.has(k) ? "••••" : (after?.[k] ?? null);
  }
  return Object.keys(out.after).length ? out : null;
}

// ---- what a request is, by its address ----
const SETTINGS_PATH = /([/-]settings(\/|$)|^\/api\/(excel-stopped|lockdown|company-profile)(\/|$)|\/excel-balance\/mode$|\/erp-sync\/(pause|accept-drop)$)/;
const SETTINGS_SKIP = new Set(["id", "updated_at", "erp_sync_refusals", "erp_sync_accept_used"]);
const SETTINGS_HIDDEN = new Set(["calculator_pin_hash"]);
const USER_FIELDS = "id, name, name_hy, email, phone, role, role_title, position, status, status_note, map_color";
// personal or passing things, not records of the company
const NOT_RECORDS = /^\/api\/(me|auth|push|table-prefs|notifications|notification-settings\/mine|usage|perf|client-errors)(\/|$)/;
// these write their own history (auditLibrary.js reads it)
const OWN_HISTORY = /^\/api\/(payments|payments2|orders|cash-handoffs|cash-expenses|cashflow\/entries|purchases)(\/|$)/;

const settingsRow = async () => (await pool.query("SELECT to_jsonb(s) AS row FROM app_settings s WHERE id = 1")).rows[0]?.row ?? {};
const userRow = async (where, value) => (await pool.query(`SELECT ${USER_FIELDS} FROM users WHERE ${where} = $1`, [value])).rows[0] ?? null;

/** -> { prepare?, write } for the requests that are written down, else null. */
export function rulesFor(method, path) {
  if (method === "GET" || method === "HEAD") {
    return /^\/api\/exports(\/|$)|\/xlsx$/.test(path) && !path.startsWith("/api/audit") ? { write: ({ user }) => ({ user, area: "files", action: "export", entity: "download", label: path.slice(5) }) } : null;
  }
  const person = path.match(/^\/api\/users(?:\/(\d+)(?:\/([a-z-]+))?)?\/?$/);
  if (person) {
    const [, id, what] = person;
    if (what === "password" || what === "unlock") return { prepare: () => userRow("id", id), write: ({ user, was }) => ({ user, area: "security", action: what, entity: "user", entityId: id, label: was?.name }) };
    if (method === "DELETE" || what === "purge") return { prepare: () => userRow("id", id), write: ({ user, was }) => ({ user, area: "team", action: what === "records" ? "delete_records" : what === "purge" ? "purge" : "delete", entity: "user", entityId: id, label: was?.name, before: was }) };
    if (!id) return { write: async ({ user, body }) => { const now = await userRow("email", String(body?.email ?? "").toLowerCase()); return now && { user, area: "team", action: "create", entity: "user", entityId: now.id, label: now.name, after: now }; } };
    return {
      prepare: () => userRow("id", id),
      write: async ({ user, was }) => { const now = await userRow("id", id); const c = changesOf(was, now); return c && { user, area: "team", action: "update", entity: "user", entityId: id, label: now?.name, ...c, reason: c.after.status_note ?? null }; },
    };
  }
  if (path === "/api/me/password") return { write: ({ user }) => ({ user, area: "security", action: "password", entity: "user", entityId: user?.id, label: user?.name }) };
  if (SETTINGS_PATH.test(path) && !NOT_RECORDS.test(path)) {
    return {
      prepare: settingsRow,
      write: async ({ user, was, body }) => {
        const c = changesOf(was, await settingsRow(), { skip: SETTINGS_SKIP, hidden: SETTINGS_HIDDEN });
        // a setting kept in a table of its own: what was sent stands for it
        if (!c && !path.startsWith("/api/settings") && body && Object.keys(body).length) return { user, area: "settings", action: "update", entity: "settings", label: path.slice(5), after: body };
        return c && { user, area: "settings", action: "update", entity: "settings", label: path.slice(5), ...c };
      },
    };
  }
  if (/\/xlsx$/.test(path)) return { write: ({ user, body }) => ({ user, area: "files", action: "export", entity: "download", label: String(body?.filename || body?.sheet || path.slice(5)).slice(0, 120), after: Array.isArray(body?.rows) ? { rows: body.rows.length } : null }) };
  if (/^\/api\/integration-tokens(\/|$)/.test(path)) return { write: ({ user, body }) => ({ user, area: "security", action: method === "DELETE" ? "delete" : "create", entity: "token", entityId: path.split("/")[3] ?? null, label: body?.name ?? null }) };
  if (method === "DELETE" && !NOT_RECORDS.test(path) && !OWN_HISTORY.test(path)) {
    const parts = path.slice(5).split("/").filter(Boolean);
    const area = /^customer/.test(parts[0]) ? "customers" : /^(products|special-prices|price)/.test(parts[0]) ? "products" : /^(staff|tasks|channels|sales-channels)/.test(parts[0]) ? "team" : "other";
    return { write: ({ user, body }) => ({ user, area, action: "delete", entity: parts[0], entityId: parts.find((x) => /^\d+$/.test(x)) ?? null, label: parts.join("/"), reason: typeof body?.reason === "string" ? body.reason.slice(0, 300) : null }) };
  }
  return null;
}

export async function auditTrail(req, res, next) {
  const rule = rulesFor(req.method, req.path.replace(/\/+$/, "") || "/");
  if (!rule) return next();
  let was = null;
  try {
    was = (await rule.prepare?.()) ?? null;
  } catch (err) {
    console.error("Audit: the state before could not be read:", err.message);
  }
  res.on("finish", async () => {
    if (res.statusCode < 200 || res.statusCode >= 300 || !req.user) return;
    try {
      const line = await rule.write({ user: req.user, was, body: req.body });
      if (line) await writeAudit(pool, line);
    } catch (err) {
      console.error("Audit line not written:", req.method, req.path, err.message);
    }
  });
  next();
}
