// Which cash-ledger categories make each overhead item, and which items are frozen (plan step B5, migration 256 cost_overhead_rules).
// Kept apart from overheadFromLedger.js so the one writer of the cost model (costModelStore.js) can freeze a hand-edited item inside its
// own transaction without importing the monthly job.
//
// The hand-edit rule (owner's question 4, decided 2026-12-19): a value typed by hand for an item the ledger measures freezes that item at
// once, in the same transaction as the edit. Otherwise the next monthly run would silently put the measured value back over the person's
// number. The screen says so ("Frozen: edited by hand"); unfreezing hands the item back to the ledger. Items with no categories are simply
// manual and are never frozen. Every freeze and unfreeze is one cost_model_log row (key "freeze.<id>", old / new true or false).
import { pool } from "../db/pool.js";

/** Sources of a cost-model change that come from the ledger measurement itself (never an edit by hand). */
export const LEDGER_SOURCES = Object.freeze(["ledger", "ledger_confirmed"]);

/** The mapping and freeze state of every item that has a rule row: Map item_id -> { categories, subtract_commission, frozen, ... }. */
export async function overheadRules(db = pool, { forUpdate = false } = {}) {
  const { rows } = await db.query(
    `SELECT r.item_id, r.categories, r.subtract_commission, r.frozen, r.frozen_reason, r.frozen_at, u.name AS frozen_by_name
       FROM cost_overhead_rules r LEFT JOIN users u ON u.id = r.frozen_by
      ORDER BY r.item_id${forUpdate ? " FOR UPDATE OF r" : ""}`
  );
  return new Map(rows.map((r) => [r.item_id, { ...r, categories: r.categories ?? [] }]));
}

/**
 * THE lock order of everything that touches the cost model, its overhead rules or their proposals (a confirm, a freeze, a reject, a run, a
 * save): 1. the app_settings row (as setCostModel takes it), 2. cost_overhead_rules, 3. cost_overhead_proposals. Two writers that took
 * them in another order deadlocked (a confirm and a freeze of the same item, review 2026-12-19). A writer outside setCostModel calls this
 * first, inside its transaction.
 */
export async function lockCostModelRow(client) {
  await client.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  await client.query("SELECT 1 FROM app_settings WHERE id = 1 FOR UPDATE");
}

export const isMapped = (rule) => !!rule && Array.isArray(rule.categories) && rule.categories.length > 0;

// one history row per freeze / unfreeze, at the model's current version (a freeze is not a change of the values)
async function logFreeze(client, ids, frozen, { userId, source }) {
  if (!ids.length) return;
  await client.query(
    `INSERT INTO cost_model_log (key, old_value, new_value, changed_by, source, version)
     SELECT 'freeze.' || t.id, to_jsonb(NOT $2::boolean), to_jsonb($2::boolean), $3, $4, (SELECT cost_model_version FROM app_settings WHERE id = 1)
       FROM unnest($1::text[]) AS t(id)`,
    [ids, frozen, userId, source]
  );
}

// a pending proposal for an item that a person has now decided by hand (an edit, a freeze) is closed: it would be out of date
async function supersedePending(client, ids, userId) {
  if (!ids.length) return;
  await client.query(
    "UPDATE cost_overhead_proposals SET status = 'superseded', decided_by = $2, decided_at = now() WHERE status = 'pending' AND item_id = ANY($1::text[])",
    [ids, userId]
  );
}

/**
 * Called by setCostModel inside its transaction, for an edit that is NOT the ledger's: every measured item whose VALUE changed by hand is
 * frozen (switching an item on or off is not a new value). Returns the ids that were frozen now.
 */
export async function freezeHandEdited(client, changes, { userId = null } = {}) {
  const ids = changes
    .filter((c) => c.key.startsWith("items.") && c.old && c.new && Number(c.old.value) !== Number(c.new.value))
    .map((c) => c.key.slice(6));
  if (!ids.length) return [];
  const { rows } = await client.query(
    `UPDATE cost_overhead_rules SET frozen = true, frozen_reason = 'hand_edit', frozen_by = $2, frozen_at = now(), updated_at = now()
      WHERE item_id = ANY($1::text[]) AND cardinality(categories) > 0 AND NOT frozen RETURNING item_id`,
    [ids, userId]
  );
  const frozen = rows.map((r) => r.item_id).sort();
  await logFreeze(client, frozen, true, { userId, source: "hand_edit" });
  // a pending proposal of an edited item is out of date even when the item was frozen already
  await supersedePending(client, ids, userId);
  return frozen;
}

export class OverheadError extends Error {
  constructor(message, status = 400, code = "bad_overhead") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Freeze or unfreeze one measured item (admin, CEO, accountant). Logged; a freeze closes the item's pending proposal. */
export async function setItemFrozen(itemId, frozen, { userId = null } = {}) {
  if (typeof frozen !== "boolean") throw new OverheadError("frozen must be true or false");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockCostModelRow(client); // 1. app_settings, 2. the rule, 3. its proposals (lockCostModelRow)
    const { rows } = await client.query("SELECT item_id, categories, frozen FROM cost_overhead_rules WHERE item_id = $1 FOR UPDATE", [String(itemId)]);
    const rule = rows[0];
    if (!rule) throw new OverheadError("This cost item is not measured from the cash ledger", 404, "not_measured");
    if (!isMapped(rule)) throw new OverheadError("This cost item is not measured from the cash ledger: it is always typed by hand", 400, "not_measured");
    if (rule.frozen !== frozen) {
      await client.query(
        `UPDATE cost_overhead_rules SET frozen = $2, frozen_reason = CASE WHEN $2 THEN 'manual' END, frozen_by = CASE WHEN $2 THEN $3::int END,
                frozen_at = CASE WHEN $2 THEN now() END, updated_at = now() WHERE item_id = $1`,
        [rule.item_id, frozen, userId]
      );
      await logFreeze(client, [rule.item_id], frozen, { userId, source: "freeze" });
      if (frozen) await supersedePending(client, [rule.item_id], userId);
    }
    await client.query("COMMIT");
    return { item_id: rule.item_id, frozen, changed: rule.frozen !== frozen };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
