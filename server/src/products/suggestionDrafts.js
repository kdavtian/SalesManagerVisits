// Drafts of Smart purchase suggestions (owner, 2026-11-27, migration 227): the quantities chosen for one supplier, saved to open later.
// One draft per supplier (case and spaces ignored). Purchasing roles only (the purchases router checks).
//
// SHARED, LIVE (owner, 2026-12-10, migration 248): several people work on the same draft. A change is saved line by line (changeLines):
// two people changing different products never undo each other; on the same product the later change stays and both are in the history.
// Every change of a quantity or a price is written to purchase_draft_changes (who, when, old -> new), the line keeps who changed it last
// (by, by_name, at, prev), and `version` goes up by one so an open screen can ask "anything new since version N?" (getDraft { since }).
// Saving the whole draft (saveDraft: the first save, and the app versions before 1.648) goes through the same comparison.
import { pool } from "../db/pool.js";

export class DraftError extends Error {}
/** The save was made against another state of the draft than the server holds (somebody else saved meanwhile): nothing is written. */
export class DraftConflict extends Error {}

const MAX_LINES = 500;
const supplierOf = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
const round2 = (n) => Math.round(n * 100) / 100;

function cleanLine(l) {
  const productId = Number(l?.product_id);
  if (!Number.isInteger(productId) || productId <= 0 || productId > 2147483647) throw new DraftError("product_id must be a product id");
  const out = { product_id: productId };
  if (l.qty !== undefined) {
    const qty = Number(l.qty);
    if (l.qty === null || l.qty === "" || !Number.isFinite(qty) || qty < 0 || qty > 1e7) throw new DraftError("qty must be a number from 0");
    out.qty = qty;
  }
  // the price of a piece chosen for this order (USD); null = back to the last price paid
  if (l.cost_usd !== undefined) {
    if (l.cost_usd === null || l.cost_usd === "") out.cost_usd = null;
    else {
      const cost = Number(l.cost_usd);
      if (!Number.isFinite(cost) || cost < 0 || cost > 1e7) throw new DraftError("cost_usd must be a number from 0");
      out.cost_usd = Math.round(cost * 10000) / 10000;
    }
  }
  return out;
}

function cleanLines(raw, { needQty }) {
  if (!Array.isArray(raw)) throw new DraftError("lines must be a list");
  if (raw.length > MAX_LINES) throw new DraftError("Too many products");
  const seen = new Set();
  const lines = [];
  for (const l of raw) {
    const line = cleanLine(l);
    if (needQty && line.qty === undefined) throw new DraftError("qty must be a number from 0");
    if (seen.has(line.product_id)) continue;
    seen.add(line.product_id);
    lines.push(line);
  }
  return lines;
}

const totalOf = (v) => {
  const total = Number(v);
  return v !== undefined && v !== null && v !== "" && Number.isFinite(total) && total >= 0 && total < 1e11 ? round2(total) : null;
};

/** Checks a whole-draft body; returns clean values or throws DraftError. */
export function cleanDraft(body) {
  const days = (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 365 ? Number(v) : null);
  return {
    supplier: supplierOf(body?.supplier),
    lines: cleanLines(body?.lines, { needQty: true }),
    leadDays: days(body?.lead_days),
    coverDays: days(body?.cover_days),
    totalUsd: totalOf(body?.total_usd),
    // the version the screen saved over (0 = "this supplier has no draft"); absent from an older app, which saves as before
    baseVersion: Number.isInteger(body?.base_version) && body.base_version >= 0 ? body.base_version : null,
  };
}

/** Checks a line-changes body ({ changes: [{ product_id, qty?, cost_usd? }], total_usd? }). */
export function cleanChanges(body) {
  const changes = cleanLines(body?.changes, { needQty: false }).filter((c) => c.qty !== undefined || c.cost_usd !== undefined);
  if (!changes.length) throw new DraftError("changes must hold at least one line");
  return { changes, totalUsd: totalOf(body?.total_usd) };
}

const COLUMNS = `d.id, d.supplier, d.lines, d.lead_days, d.cover_days, d.products, d.pieces::float8 AS pieces, d.total_usd::float8 AS total_usd,
  d.created_at, d.updated_at, d.version, d.updated_by, COALESCE(u.name, '') AS saved_by, COALESCE(e.name, u.name, '') AS updated_by_name,
  (SELECT count(DISTINCT c.user_id)::int FROM purchase_draft_changes c WHERE c.draft_id = d.id AND c.user_id IS NOT NULL) AS editors`;
const FROM = "purchase_suggestion_drafts d LEFT JOIN users u ON u.id = d.created_by LEFT JOIN users e ON e.id = d.updated_by";

export async function listDrafts(db = pool) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM ${FROM} ORDER BY d.updated_at DESC`);
  return rows;
}

/** One draft; with `since` = the version the screen holds, an unchanged draft answers { id, version, unchanged: true }. null = gone. */
export async function getDraft(id, { since = null } = {}, db = pool) {
  if (since != null) {
    const { rows } = await db.query("SELECT id, version FROM purchase_suggestion_drafts WHERE id = $1", [id]);
    if (!rows[0]) return null;
    if (rows[0].version === Number(since)) return { id: rows[0].id, version: rows[0].version, unchanged: true };
  }
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM ${FROM} WHERE d.id = $1`, [id]);
  return rows[0] ?? null;
}

const sameNumber = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(Number(a) - Number(b)) < 1e-9);

// The new lines from the old ones and the lines asked for. `replace`: the lines asked for are the whole draft (a product left out is taken
// off); otherwise only the lines asked for change. Returns { lines, log }: log = [{ product_id, field, old, new }] of what really changed.
function mergeLines(oldLines, asked, { replace, user, at }) {
  const byId = new Map((oldLines ?? []).map((l) => [Number(l.product_id), l]));
  const log = [];
  const stamp = (prev) => ({ by: user.id, by_name: user.name ?? "", at, prev });
  const next = replace ? new Map() : new Map(byId);
  for (const a of asked) {
    const old = byId.get(a.product_id);
    const line = { ...(old ?? { product_id: a.product_id, qty: 0 }) };
    if (a.qty !== undefined && !sameNumber(old?.qty ?? 0, a.qty)) {
      log.push({ product_id: a.product_id, field: "qty", old: old?.qty ?? 0, new: a.qty });
      Object.assign(line, { qty: a.qty }, stamp(old?.qty ?? 0));
    }
    if (a.cost_usd !== undefined && !sameNumber(old?.cost_usd ?? null, a.cost_usd)) {
      // the first price a line carries is the price the screen used anyway (the last price paid): not a change somebody made
      if (old && old.cost_usd != null) {
        log.push({ product_id: a.product_id, field: "price", old: old.cost_usd, new: a.cost_usd });
        Object.assign(line, stamp(line.prev ?? null), { price_by_name: user.name ?? "", price_prev: old.cost_usd });
      }
      if (a.cost_usd == null) delete line.cost_usd;
      else line.cost_usd = a.cost_usd;
    }
    next.set(a.product_id, line);
  }
  if (replace) {
    for (const [id, old] of byId) {
      if (next.has(id) || !(Number(old.qty) > 0)) continue;
      log.push({ product_id: id, field: "qty", old: old.qty, new: 0 });
    }
  }
  return { lines: [...next.values()], log };
}

// the head's totals from the lines; the dollars from the prices the lines carry, unless the screen sent its own total
function totalsOf(lines, totalUsd) {
  const ordered = lines.filter((l) => Number(l.qty) > 0);
  const priced = ordered.filter((l) => l.cost_usd != null);
  const sumUsd = round2(priced.reduce((a, l) => a + Number(l.qty) * Number(l.cost_usd), 0));
  return {
    products: ordered.length,
    pieces: ordered.reduce((a, l) => a + Number(l.qty), 0),
    // from the merged lines whenever every ordered line has its price: the total one editor's screen sends was counted before the other
    // person's lines were merged in (Codex review 2026-12-10). The screen's own total only fills in for lines without a price.
    totalUsd: (priced.length && priced.length === ordered.length ? sumUsd : null) ?? totalUsd ?? (priced.length ? sumUsd : null),
  };
}

async function writeLog(client, draftId, log, user) {
  if (!log.length) return;
  await client.query(
    `INSERT INTO purchase_draft_changes (draft_id, product_id, field, old_value, new_value, user_id, user_name)
     SELECT $1, t.product_id, t.field, t.old_value, t.new_value, $2, $3
       FROM unnest($4::int[], $5::text[], $6::numeric[], $7::numeric[]) AS t(product_id, field, old_value, new_value)
      WHERE t.product_id IS NULL OR EXISTS (SELECT 1 FROM products p WHERE p.id = t.product_id)`,
    [draftId, user.id, user.name ?? "", log.map((x) => x.product_id ?? null), log.map((x) => x.field), log.map((x) => x.old ?? null), log.map((x) => x.new ?? null)]
  );
}

async function inTransaction(db, work) {
  if (db !== pool) return work(db); // the caller's own transaction (tests)
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await work(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

const userOf = async (client, userId) => (await client.query("SELECT id, name FROM users WHERE id = $1", [userId])).rows[0] ?? { id: userId ?? null, name: "" };

/** Saves the whole draft of a supplier (the first save, or an older app version): compared with what is there, the differences logged. */
export async function saveDraft(draft, userId, db = pool) {
  const id = await inTransaction(db, async (client) => {
    const user = await userOf(client, userId);
    const at = new Date().toISOString();
    // the supplier's draft, locked; created empty first so two first saves at once do not both insert
    // (a draft deleted between the two statements is simply made again: review 2026-12-10)
    let row;
    for (let tries = 0; !row && tries < 3; tries += 1) {
      await client.query(
        `INSERT INTO purchase_suggestion_drafts (supplier, lines, created_by, updated_by, version) VALUES ($1, '[]'::jsonb, $2, $2, 0)
         ON CONFLICT (lower(btrim(supplier))) DO NOTHING`,
        [draft.supplier, userId]
      );
      ({ rows: [row] } = await client.query("SELECT id, lines, version FROM purchase_suggestion_drafts WHERE lower(btrim(supplier)) = lower(btrim($1)) FOR UPDATE", [draft.supplier]));
    }
    if (!row) throw new DraftError("The draft could not be saved, try again");
    const isNew = row.version === 0;
    // a whole save replaces every line: refused when the screen it comes from did not hold this version (the other person's lines would
    // be undone without anybody choosing to; review 2026-12-10). The transaction rolls back, so an empty row made above is not kept.
    if (draft.baseVersion != null && draft.baseVersion !== row.version) throw new DraftConflict("This supplier already has a shared draft");
    const { lines, log } = mergeLines(isNew ? [] : row.lines, await knownLines(client, draft.lines), { replace: true, user, at });
    const tot = totalsOf(lines, draft.totalUsd);
    // a new draft: one "created" line in the history, not one per product
    await writeLog(client, row.id, isNew ? [{ product_id: null, field: "created", old: null, new: tot.products }] : log, user);
    // an unchanged save (the same quantities again) keeps its version: nothing new for the other screens
    const changed = isNew || log.length > 0;
    await client.query(
      `UPDATE purchase_suggestion_drafts SET supplier = $2, lines = $3::jsonb, lead_days = $4, cover_days = $5, products = $6, pieces = $7, total_usd = $8,
              version = version + $9, updated_by = CASE WHEN $9 = 1 THEN $10 ELSE updated_by END, updated_at = CASE WHEN $9 = 1 THEN now() ELSE updated_at END
        WHERE id = $1`,
      // a first save's lines carry no "changed by": everything in it is the first version
      [row.id, draft.supplier, JSON.stringify(isNew ? lines.map(({ by, by_name, at: _at, prev, ...l }) => l) : lines), draft.leadDays, draft.coverDays, tot.products, tot.pieces, tot.totalUsd, changed ? 1 : 0, userId]
    );
    return row.id;
  });
  return getDraft(id, {}, db);
}

// Only products that exist are kept (a deleted product, or a made-up id, would sit in the draft and its counts with no history line).
async function knownLines(client, list) {
  if (!list.length) return list;
  const { rows } = await client.query("SELECT id FROM products WHERE id = ANY($1::int[])", [list.map((l) => l.product_id)]);
  const ids = new Set(rows.map((r) => r.id));
  return list.filter((l) => ids.has(l.product_id));
}

/** Changes some lines of a draft (the live, shared way). Returns the draft, or null when it is gone (deleted, or turned into a purchase). */
export async function changeLines(id, { changes, totalUsd }, userId, db = pool) {
  const found = await inTransaction(db, async (client) => {
    const { rows } = await client.query("SELECT id, lines FROM purchase_suggestion_drafts WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return false;
    const user = await userOf(client, userId);
    const { lines, log } = mergeLines(rows[0].lines, await knownLines(client, changes), { replace: false, user, at: new Date().toISOString() });
    if (lines.length > MAX_LINES) throw new DraftError("Too many products");
    const tot = totalsOf(lines, totalUsd);
    await writeLog(client, id, log, user);
    if (log.length) {
      await client.query(
        "UPDATE purchase_suggestion_drafts SET lines = $2::jsonb, products = $3, pieces = $4, total_usd = $5, version = version + 1, updated_by = $6, updated_at = now() WHERE id = $1",
        [id, JSON.stringify(lines), tot.products, tot.pieces, tot.totalUsd, userId]
      );
    } else {
      // only first prices (not a change somebody made): kept, without a new version
      await client.query("UPDATE purchase_suggestion_drafts SET lines = $2::jsonb, total_usd = COALESCE($3, total_usd) WHERE id = $1", [id, JSON.stringify(lines), tot.totalUsd]);
    }
    return true;
  });
  return found ? getDraft(id, {}, db) : null;
}

/** The history of a draft, newest first: [{ id, product_id, product_name, unit, field, old_value, new_value, user_id, user_name, created_at }]. */
/** A person's name as the drafts show it (who has a draft open now: products/draftPresence.js). */
export async function userName(userId, db = pool) {
  return (await db.query("SELECT name FROM users WHERE id = $1", [userId])).rows[0]?.name ?? "";
}

export async function listChanges(id, { limit = 200 } = {}, db = pool) {
  const { rows } = await db.query(
    `SELECT c.id, c.product_id, p.name AS product_name, p.unit, c.field, c.old_value::float8 AS old_value, c.new_value::float8 AS new_value,
            c.user_id, COALESCE(NULLIF(c.user_name, ''), u.name, '') AS user_name, c.created_at
       FROM purchase_draft_changes c LEFT JOIN products p ON p.id = c.product_id LEFT JOIN users u ON u.id = c.user_id
      WHERE c.draft_id = $1 ORDER BY c.id DESC LIMIT $2`,
    [id, Math.min(500, Math.max(1, Number(limit) || 200))]
  );
  return rows;
}

// version: delete only that version of the draft (the purchase made from it holds exactly those lines); "changed" when somebody changed
// it since -- their lines are in no purchase yet, so the draft stays (Codex review 2026-12-10).
export async function deleteDraft(id, db = pool, { version = null } = {}) {
  if (version == null) {
    const { rowCount } = await db.query("DELETE FROM purchase_suggestion_drafts WHERE id = $1", [id]);
    return rowCount > 0;
  }
  const { rowCount } = await db.query("DELETE FROM purchase_suggestion_drafts WHERE id = $1 AND version = $2", [id, version]);
  if (rowCount > 0) return true;
  const { rowCount: there } = await db.query("SELECT 1 FROM purchase_suggestion_drafts WHERE id = $1", [id]);
  return there > 0 ? "changed" : false;
}
