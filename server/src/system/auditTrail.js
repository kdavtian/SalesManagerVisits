// Writing the audit log (migration 277, owner 2026-12-28). Most of the app already keeps a history of its own (payments, orders, Cashflow,
// staff pay ...); this holds what nothing did: sign-ins, people and roles, settings, deletions, downloads and cash expenses.
//   writeAudit   one line, inside the caller's transaction when it has one (the change and its line are saved together)
//   auditTrail   the middleware for the rest: it looks at a few kinds of requests only (rulesFor), notes what was there before, and writes the
//                line once the handler has answered. It never fails the request itself.
// A line is for ever (the database refuses changes), so what is private is never in one: only named columns are read, never a request body,
// and what is hidden (HIDDEN) is said to have changed, not what it is.
import { pool } from "../db/pool.js";
import { hasValidSessionToken } from "../middleware/auth.js";

export async function writeAudit(db, { user = null, area, action, entity = null, entityId = null, label = null, amount = null, before = null, after = null, reason = null, ip = null }) {
  await db.query(
    `INSERT INTO audit_log (user_id, user_name, area, action, entity, entity_id, label, amount_amd, before, after, reason, ip) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [user?.id ?? null, user?.name ?? null, area, action, entity, entityId === null ? null : String(entityId), label, amount, before && JSON.stringify(before), after && JSON.stringify(after), reason, ip]
  );
}
const quietly = (line) => writeAudit(pool, line).catch((err) => console.error("Audit line not written:", err.message));
export { quietly as writeAuditQuietly };

const HIDDEN = /(^home_(address|lat|lng)$|pin_hash|secret|token|password|api_?key)/i;
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** Only what changed: { before, after } or null. Something hidden is said as changed, never shown. */
export function changesOf(before, after, { skip = new Set() } = {}) {
  const out = { before: {}, after: {} };
  for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (skip.has(k) || same(before?.[k], after?.[k])) continue;
    out.before[k] = HIDDEN.test(k) ? "•••" : (before?.[k] ?? null);
    out.after[k] = HIDDEN.test(k) ? "••••" : (after?.[k] ?? null);
  }
  return Object.keys(out.after).length ? out : null;
}

// ---- settings: where each one is kept ----
const one = async (sql, params = []) => (await pool.query(sql, params)).rows[0]?.row ?? {};
const APP_SETTINGS = () => one("SELECT to_jsonb(s) AS row FROM app_settings s WHERE id = 1");
const FUEL_FIELDS = "fuel_l_per_100km, fuel_highway_l_per_100km, home_address, home_lat, home_lng";
const KEPT_APART = [
  [/^\/api\/company-profile$/, () => one("SELECT to_jsonb(c) - 'updated_at' - 'updated_by' AS row FROM company_profile c WHERE id = 1")],
  [/^\/api\/vaghinak\/settings$/, () => one("SELECT jsonb_object_agg(key, value) AS row FROM vaghinak_settings")],
  [/^\/api\/anti-fraud\/settings$/, () => one("SELECT jsonb_object_agg(key, value) AS row FROM fraud_settings")],
  [/^\/api\/notification-settings$/, () => one("SELECT jsonb_object_agg(scope_value || ': ' || notification_type, enabled) AS row FROM notification_settings WHERE scope_type = 'role'")],
  [/^\/api\/reports\/access$/, () => one("SELECT jsonb_object_agg(role || ': ' || report_key, enabled) AS row FROM report_access")],
  [/^\/api\/fuel\/prices\/[\d-]+$/, () => one("SELECT jsonb_object_agg(to_char(month, 'YYYY-MM'), price_amd_per_l) AS row FROM fuel_prices")],
];
const SETTINGS_PATH = /([/-]settings(\/|$)|^\/api\/(excel-stopped|lockdown)(\/|$)|\/excel-balance\/mode$|\/erp-sync\/(pause|accept-drop)$)/;
// columns with a history of their own (auditLibrary.js reads it), and notes the app keeps for itself
const SETTINGS_SKIP = new Set(["id", "updated_at", "erp_sync_refusals", "erp_sync_accept_used", "excel_sync_switches", "cost_model", "cost_model_version", "staff_settings", "app_orders"]);
const settingsSource = (path) => KEPT_APART.find(([re]) => re.test(path))?.[1] ?? (SETTINGS_PATH.test(path) && !/^\/api\/(settings\/cost-model|staff\/settings|app-orders\/settings)/.test(path) ? APP_SETTINGS : null);

// ---- deletions: what the thing was ----
const NAMED = [
  [/^\/api\/customers\/(\d+)$/, "customers", "customer", "customers", "name", "name, erp_customer_id, customer_tier, sales_channel, region, assigned_manager_id, created_at"],
  [/^\/api\/products\/(\d+)$/, "products", "product", "products", "name", "name, erp_product_id, active"],
  [/^\/api\/products\/\d+\/promos\/(\d+)$/, "products", "promo", "product_promos", "product_id::text", "product_id, promo_price_amd, starts_on, ends_on"],
  [/^\/api\/files\/(\d+)$/, "customers", "customer_file", "customer_files", "(SELECT c.name FROM customers c WHERE c.id = t.customer_id)", "customer_id, kind, order_ids, payment_id, note, version, created_by, created_at"],
  [/^\/api\/orders\/documents\/(\d+)$/, "orders", "order_document", "order_documents", "filename", "order_id, hc_doc_number, kind, filename, created_at"],
  [/^\/api\/purchases\/suggestion-drafts\/(\d+)$/, "products", "purchase_draft", "purchase_suggestion_drafts", "supplier", "supplier, products, pieces, total_usd, created_by, created_at"],
  [/^\/api\/tenders\/(\d+)$/, "money", "tender", "tenders", "code", "code, holder, status, due_date, guarantee_amd, note"],
  [/^\/api\/cashflow\/categories\/(\d+)$/, "money", "cash_category", "cash_categories", "name", "name, kind, parent_id"],
  [/^\/api\/route-plan-sets\/(\d+)$/, "other", "route_plan", "route_plan_sets", "name", "name, kind, created_by, created_at"],
  [/^\/api\/pivot\/views\/(\d+)$/, "other", "report_view", "pivot_views", "name", "name, owner_id, shared"],
];
// personal or passing things, not records of the company
const NOT_RECORDS = /^\/api\/(me|auth|push|table-prefs|notifications|notification-settings\/mine|usage|perf|client-errors)(\/|$)/;
// these deletions write their own history, or a line of their own
const OWN_HISTORY = /^\/api\/((payments|orders|cash-handoffs|cash-expenses|purchases|channels)\/\d+|cashflow\/entries\/.+|purchases\/(files\/\d+|\d+\/costs\/\d+)|staff\/.+|app-orders\/.+)$/;

const USER_FIELDS = "id, name, name_hy, email, phone, role, role_title, position, status, status_note, map_color";
const userRow = async (where, value, fields = USER_FIELDS) => (await pool.query(`SELECT ${fields} FROM users WHERE ${where} = $1`, [value])).rows[0] ?? null;

// Settings live in shared rows, so two people saving at once would each see the other's change between "before" and "after". Such requests
// take turns (they are rare); one that hangs lets the next go after TURN_MS.
const TURN_MS = 10000;
let lastTurn = Promise.resolve();
async function takeTurn() {
  const previous = lastTurn;
  let done;
  lastTurn = new Promise((resolve) => (done = resolve));
  await previous;
  const timer = setTimeout(done, TURN_MS);
  timer.unref();
  return () => (clearTimeout(timer), done());
}

/** The address as the routes see it: Express takes any letter case and doubled slashes. */
const plain = (path) => path.toLowerCase().replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";

/** -> { prepare?, write, turns? } for the requests that are written down by their address, else null. (Downloads: by their answer, below.) */
export function rulesFor(method, rawPath) {
  const path = plain(rawPath);
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  const person = path.match(/^\/api\/users(?:\/(\d+)(?:\/([a-z-]+))?)?$/);
  if (person) {
    const [, id, what] = person;
    if (what === "password" || what === "unlock") return { prepare: () => userRow("id", id), write: ({ user, was }) => ({ user, area: "security", action: what, entity: "user", entityId: id, label: was?.name }) };
    if (method === "DELETE" || what === "purge") return { prepare: () => userRow("id", id), write: ({ user, was }) => ({ user, area: "team", action: what === "records" ? "delete_records" : what === "purge" ? "purge" : "delete", entity: "user", entityId: id, label: was?.name, before: was }) };
    if (!id) return { write: async ({ user, body }) => { const now = await userRow("email", String(body?.email ?? "").toLowerCase()); return now && { user, area: "team", action: "create", entity: "user", entityId: now.id, label: now.name, after: now }; } };
    return personChange(id, USER_FIELDS);
  }
  const fuel = path.match(/^\/api\/fuel\/settings\/users\/(\d+)$/);
  if (fuel) return personChange(fuel[1], `name, ${FUEL_FIELDS}`);
  const called = path.match(/^\/api\/vaghinak\/people\/(\d+)\/address$/);
  if (called) return personChange(called[1], "name, vaghinak_address");
  if (path === "/api/me/password") return { write: ({ user }) => ({ user, area: "security", action: "password", entity: "user", entityId: user?.id, label: user?.name }) };
  const source = NOT_RECORDS.test(path) ? null : settingsSource(path);
  if (source) {
    return {
      turns: true,
      prepare: source,
      write: async ({ user, was }) => {
        const c = changesOf(was, await source(), { skip: SETTINGS_SKIP });
        return c && { user, area: path === "/api/reports/access" ? "security" : "settings", action: "update", entity: "settings", label: path.slice(5), ...c };
      },
    };
  }
  if (/^\/api\/integration-tokens(\/|$)/.test(path)) return { write: ({ user, body }) => ({ user, area: "security", action: method === "DELETE" ? "delete" : "create", entity: "token", entityId: path.split("/")[3] ?? null, label: body?.name ?? null }) };
  if (method === "DELETE" && !NOT_RECORDS.test(path) && !OWN_HISTORY.test(path)) {
    const reasonOf = (body) => (typeof body?.reason === "string" ? body.reason.slice(0, 300) : null);
    for (const [re, area, entity, table, label, fields] of NAMED) {
      const id = path.match(re)?.[1];
      if (id) {
        return {
          prepare: async () => (await pool.query(`SELECT ${label} AS audit_label, ${fields} FROM ${table} t WHERE t.id = $1`, [id])).rows[0] ?? null,
          write: ({ user, was, body }) => {
            const { audit_label: name = null, ...before } = was ?? {};
            return { user, area, action: "delete", entity, entityId: id, label: name, before, reason: reasonOf(body) };
          },
        };
      }
    }
    const parts = path.slice(5).split("/").filter(Boolean);
    return { write: ({ user, body }) => ({ user, area: "other", action: "delete", entity: parts[0], entityId: parts.find((x) => /^\d+$/.test(x)) ?? null, label: parts.join("/"), reason: reasonOf(body) }) };
  }
  return null;
}
function personChange(id, fields) {
  return {
    prepare: () => userRow("id", id, fields),
    write: async ({ user, was }) => { const now = await userRow("id", id, fields); const c = changesOf(was, now); return c && { user, area: "team", action: "update", entity: "user", entityId: id, label: now?.name, ...c, reason: c.after.status_note ?? null }; },
  };
}

// Whatever leaves the app as a file (Excel, CSV, PDF papers): known by the answer, so a new download is written down by itself.
function downloadLine(req, res) {
  const header = String(res.getHeader("Content-Disposition") ?? "");
  if (!/^attachment/i.test(header) || /^\/api\/audit(\/|$)/i.test(req.path)) return null; // the audit's own download writes its own line
  const encoded = header.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  let name = header.match(/filename="?([^";]+)"?/i)?.[1] ?? null;
  try {
    if (encoded) name = decodeURIComponent(encoded);
  } catch {
    // the plain name stands
  }
  return { user: req.user, area: "files", action: "export", entity: "download", label: String(req.body?.filename || name || plain(req.path).slice(5)).slice(0, 150), after: Array.isArray(req.body?.rows) ? { rows: req.body.rows.length } : null };
}

export async function auditTrail(req, res, next) {
  if (!/^\/+api\//i.test(req.path)) return next();
  // nobody signed in: nothing is read or waited for (the route refuses it)
  const rule = hasValidSessionToken(req) ? rulesFor(req.method, req.path) : null;
  let was = null;
  const release = rule?.turns ? await takeTurn() : null;
  if (release && res.destroyed) return release(); // gone while it waited
  try {
    was = (await rule?.prepare?.()) ?? null;
  } catch (err) {
    console.error("Audit: the state before could not be read:", err.message);
  }
  // when the handler ends its answer, not when the phone has received it: a change made while the connection broke is written too
  const end = res.end;
  let ended = false;
  res.end = function (...args) {
    const out = end.apply(this, args);
    if (!ended) {
      ended = true;
      write();
    }
    return out;
  };
  async function write() {
    try {
      if (res.statusCode < 200 || res.statusCode >= 300 || !req.user) return;
      const line = (rule && (await rule.write({ user: req.user, was, body: req.body }))) || downloadLine(req, res);
      if (line) await writeAudit(pool, line);
    } catch (err) {
      console.error("Audit line not written:", req.method, req.path, err.message);
    } finally {
      release?.();
    }
  }
  next();
}
