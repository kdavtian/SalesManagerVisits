// The company cost model (owner, 2026-12-17; docs/data-simplification-plan.md step B1, migration 253): ONE place for the numbers behind
// every landing cost, net cost and margin -- the USD rate, duties, freight per brand, commissions, overhead items, taxes and the VAT
// method. The calculator, the product card, the discount check and the special-price checks all read it from here; before this step the
// same numbers lived in three places (the code's built-in values, app_settings.landing_cost_rates / landing_usd_rate, and each phone).
//
// Stored in app_settings.cost_model: only what differs from the built-in values (client/public/js/costModel.js COST_RATES_DEFAULT and
// DEFAULT_COST_ITEMS, the one definition the phone shares), so a rate nobody touched keeps its exact built-in value. Every change is one
// row per changed value in cost_model_log (who, when, old, new) and, when it moves the landing cost, recalculates the stored
// products.landing_cost_amd in the same transaction (landingCalc.js applyLandingCosts). Net cost is never stored: it is computed on read.
//
// The older keys app_settings.landing_usd_rate and landing_cost_rates are NOT read any more. setCostModel still writes the same values
// into them, only so that a rollback to the previous release finds current numbers; to remove in Phase E (plan step E2).
import { pool } from "../db/pool.js";
import {
  COST_MODEL_FIELDS,
  COST_ITEM_KINDS,
  COST_ITEM_LABEL_MAX,
  COST_ITEM_MAX,
  COST_ITEMS_MAX_COUNT,
  COST_RATES_DEFAULT,
  DEFAULT_COST_ITEMS,
  LANDING_RATE_KEYS,
  VAT_MODES,
  costModelChanges,
  defaultCostModel,
  normalizeCostModel,
} from "../../../client/public/js/costModel.js";
import { applyLandingCosts } from "./landingCalc.js";
import { LEDGER_SOURCES, freezeHandEdited } from "./overheadState.js";

const BUILT_IN_ITEMS = new Map(DEFAULT_COST_ITEMS.map((i) => [i.id, i]));

/** A refusal the route answers with its status: 400 = a bad value, 409 = somebody else changed the model first. */
export class CostModelError extends Error {
  constructor(message, status = 400, code = "bad_cost_model") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const round4 = (n) => Math.round(n * 1e4) / 1e4;
// a number, or a number written as text; never true / "" / null (which Number() would read as 1 / 0)
const asNumber = (raw) => (typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : NaN);

function validItems(list) {
  if (!Array.isArray(list)) throw new CostModelError("items must be a list");
  if (list.length > COST_ITEMS_MAX_COUNT) throw new CostModelError(`items: at most ${COST_ITEMS_MAX_COUNT} cost items`);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CostModelError("items: every cost item must be an object");
    const unknown = Object.keys(raw).filter((k) => !["id", "label", "labelKey", "kind", "value", "on", "custom"].includes(k));
    if (unknown.length) throw new CostModelError(`items: unknown field ${unknown[0]}`);
    const id = typeof raw.id === "string" || typeof raw.id === "number" ? String(raw.id) : "";
    // (a name every object already has -- constructor, __proto__, toString... -- is never an id: it must not be mistaken for a stored value)
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || id in Object.prototype || id === "prototype") throw new CostModelError("items: every cost item needs an id (letters, digits, _ or -)");
    if (seen.has(id)) throw new CostModelError(`items: ${id} is listed twice`);
    seen.add(id);
    const builtIn = BUILT_IN_ITEMS.get(id);
    const kind = builtIn ? builtIn.kind : raw.kind;
    if (builtIn && raw.kind !== undefined && raw.kind !== builtIn.kind) throw new CostModelError(`items: ${id} is measured per ${builtIn.kind}`);
    if (!COST_ITEM_KINDS.includes(kind)) throw new CostModelError(`items: ${id} needs a unit (${COST_ITEM_KINDS.join(", ")})`);
    const value = asNumber(raw.value);
    if (!Number.isFinite(value) || value < 0 || value > COST_ITEM_MAX[kind]) throw new CostModelError(`items: ${id} must be between 0 and ${COST_ITEM_MAX[kind]}`);
    if (raw.on !== undefined && typeof raw.on !== "boolean") throw new CostModelError(`items: ${id} on must be true or false`);
    const item = { id, kind, value: round4(value), on: raw.on !== false };
    if (!builtIn) {
      const label = typeof raw.label === "string" ? raw.label.trim() : "";
      if (!label || label.length > COST_ITEM_LABEL_MAX) throw new CostModelError(`items: ${id} needs a name of 1 to ${COST_ITEM_LABEL_MAX} characters`);
      item.label = label;
      item.custom = true;
    }
    out.push(item);
  }
  // the built-in items are always part of the model: one that the list leaves out keeps its built-in value
  return normalizeCostModel({ items: out }).items;
}

/**
 * A patch checked strictly: known keys only, every number finite and inside its range. Returns { key: value } with numbers rounded and
 * null kept (null = back to the built-in value). Throws CostModelError (400) naming the first bad entry; nothing is saved then.
 */
export function validateCostModelPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new CostModelError("The cost model change must be an object");
  const out = Object.create(null); // (own keys only: a patch key such as "constructor" or "__proto__" is an unknown value, never a field)
  for (const [key, raw] of Object.entries(patch)) {
    if (key === "vatMode") {
      if (raw !== null && !VAT_MODES.includes(raw)) throw new CostModelError(`vatMode must be one of ${VAT_MODES.join(", ")}`);
      out.vatMode = raw;
    } else if (key === "items") {
      out.items = raw === null ? null : validItems(raw);
    } else if (Object.hasOwn(COST_MODEL_FIELDS, key)) {
      if (raw === null) {
        out[key] = null;
        continue;
      }
      const [min, max] = COST_MODEL_FIELDS[key];
      const value = asNumber(raw);
      if (!Number.isFinite(value) || value < min || value > max) throw new CostModelError(`${key} must be between ${min} and ${max}`);
      out[key] = key === "rate" ? Math.round(value * 100) / 100 : round6(value);
    } else {
      throw new CostModelError(`Unknown cost model value: ${String(key).slice(0, 40)}`);
    }
  }
  return out;
}

// What is stored after a patch: a value equal to the built-in one is not stored (it keeps following the exact built-in value).
function applyPatch(stored, patch) {
  const next = Object.assign(Object.create(null), stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {});
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else if (key === "items") {
      if (costModelChanges({ items: value }, {}).length) next.items = value.map(({ labelKey: _labelKey, ...i }) => i);
      else delete next.items;
    } else if (key === "vatMode") {
      if (value === COST_RATES_DEFAULT.vatMode) delete next.vatMode;
      else next.vatMode = value;
    } else if (round6(value) === round6(COST_RATES_DEFAULT[key])) delete next[key];
    else next[key] = value;
  }
  return next;
}

// ---- reading: one short-lived copy per process, dropped on every write ----------------------------------------------------------------
// A read through the pool answers from the copy for CACHE_MS; a read inside a transaction (a client) always asks the database, so a
// writer sees its own change. setCostModel drops the copy before it answers.
const CACHE_MS = 30_000;
let cached = null; // { at, model }
// Counts the writes. A read whose SELECT started before a write must not put the OLD model into the copy after the write dropped it:
// it keeps its answer for itself and the next read asks the database.
let generation = 0;
export function invalidateCostModelCache() {
  cached = null;
  generation += 1;
}

const freeze = (model) => Object.freeze({ ...model, items: Object.freeze(model.items.map((i) => Object.freeze({ ...i }))) });

/** The complete company cost model: the stored values over the built-in ones. Frozen: copy it before changing anything. */
export async function getCostModel(db = pool, { query = (sql) => db.query(sql) } = {}) {
  if (db === pool && cached && Date.now() - cached.at < CACHE_MS) return cached.model;
  const startedAt = generation;
  // (`query` is only ever given by the test of the refill race, to hold this read's answer back while a save commits)
  const { rows } = await query("SELECT cost_model FROM app_settings WHERE id = 1");
  const model = freeze(normalizeCostModel(rows[0]?.cost_model));
  if (db === pool && startedAt === generation) cached = { at: Date.now(), model };
  return model;
}

/** The model with its version and who changed a value last (for the screens; a freeze is not a change of a value). */
export async function getCostModelInfo(db = pool) {
  const [{ rows: settings }, { rows: last }] = await Promise.all([
    db.query("SELECT cost_model, cost_model_version FROM app_settings WHERE id = 1"),
    db.query(
      `SELECT l.changed_at, u.name AS changed_by_name, l.source FROM cost_model_log l LEFT JOIN users u ON u.id = l.changed_by
        WHERE l.key NOT LIKE 'freeze.%' ORDER BY l.changed_at DESC, l.id DESC LIMIT 1`
    ),
  ]);
  return {
    model: normalizeCostModel(settings[0]?.cost_model),
    defaults: defaultCostModel(),
    version: settings[0]?.cost_model_version ?? 0,
    changed_at: last[0]?.changed_at ?? null,
    changed_by_name: last[0]?.changed_by_name ?? null,
    changed_source: last[0]?.source ?? null, // "ledger" with no name: the monthly measurement from the cash ledger
  };
}

/** The change history, newest first: one row per changed value. */
export async function listCostModelHistory({ limit = 200, db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT l.id, l.changed_at, u.name AS changed_by_name, l.key, l.old_value, l.new_value, l.source, l.note
       FROM cost_model_log l LEFT JOIN users u ON u.id = l.changed_by
      ORDER BY l.changed_at DESC, l.id DESC LIMIT $1`,
    [Math.min(Math.max(Number(limit) || 200, 1), 500)]
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

/**
 * THE one writer of the company cost model (the new screen, the two older settings endpoints and the monthly overhead measurement from
 * the cash ledger, overheadFromLedger.js, all end here).
 * patch: { key: value | null } for any rate of COST_MODEL_FIELDS, vatMode, items (the whole list); null = back to the built-in value.
 *   Or a function (before, client) => patch, called with the row locked: for a writer that changes a few items and must build the whole
 *   list from the CURRENT values (the ledger job), so a save made meanwhile is never undone.
 * expectedVersion (optional): the version the person was looking at; another version in the database = 409, nothing saved.
 * note (optional): a sentence written on every log row (the ledger job: the months it measured).
 * inTransaction (optional): async (client, { before, model, changes, version }) => extra, run before COMMIT (the ledger job records its run
 *   and proposals in the same transaction); its answer is returned as `extra`.
 * An edit that is not the ledger's (source not in LEDGER_SOURCES) freezes every measured overhead item whose value it changed
 * (overheadState.js freezeHandEdited), so the next monthly run does not overwrite a number typed by hand.
 * One transaction with the app_settings row locked: the model, one log row per changed value, the two older keys (rollback only) and,
 * when a landing rate or the USD rate moved, every product's stored landing cost. A failure leaves all of it as it was.
 * Returns { model, version, changes, recalculated, frozen, extra }.
 */
export async function setCostModel(patch, { userId = null, source = "cost_model", expectedVersion = null, note = null, inTransaction = null } = {}) {
  let clean = typeof patch === "function" ? null : validateCostModelPatch(patch);
  if (expectedVersion !== null && expectedVersion !== undefined && !Number.isInteger(expectedVersion)) throw new CostModelError("version must be a whole number");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    const { rows } = await client.query("SELECT cost_model, cost_model_version FROM app_settings WHERE id = 1 FOR UPDATE");
    const version = rows[0].cost_model_version;
    if (expectedVersion !== null && expectedVersion !== undefined && expectedVersion !== version) {
      throw new CostModelError("The company cost values were changed by somebody else in the meantime. Reload and try again.", 409, "cost_model_changed");
    }
    const before = normalizeCostModel(rows[0].cost_model);
    if (clean === null) clean = validateCostModelPatch(await patch(before, client));
    const stored = applyPatch(rows[0].cost_model, clean);
    const model = normalizeCostModel(stored);
    const changes = costModelChanges(before, model);
    let recalculated = false;
    let nextVersion = version;
    if (changes.length) {
      nextVersion = version + 1;
      await client.query(
        `UPDATE app_settings SET cost_model = $1::jsonb, cost_model_version = $2, landing_usd_rate = $3, landing_cost_rates = $4::jsonb WHERE id = 1`,
        [JSON.stringify(stored), nextVersion, model.rate, JSON.stringify(Object.fromEntries(LANDING_RATE_KEYS.filter((k) => stored[k] !== undefined).map((k) => [k, stored[k]])))]
      );
      await client.query(
        `INSERT INTO cost_model_log (key, old_value, new_value, changed_by, source, version, note)
         SELECT t.key, t.old_value, t.new_value, $4, $5, $6, $7 FROM unnest($1::text[], $2::jsonb[], $3::jsonb[]) AS t(key, old_value, new_value)`,
        [changes.map((c) => c.key), changes.map((c) => JSON.stringify(c.old)), changes.map((c) => JSON.stringify(c.new)), userId, source, nextVersion, note]
      );
      // every stored landing cost follows the new rates at once, no new workbook needed (as a new USD rate always did)
      if (changes.some((c) => c.key === "rate" || LANDING_RATE_KEYS.includes(c.key))) {
        await applyLandingCosts(client, null, { source: "cost_model", userId });
        recalculated = true;
      }
    }
    // a number typed by hand for an item the ledger measures: frozen, so next month's run keeps it (plan step B5)
    const frozen = LEDGER_SOURCES.includes(source) ? [] : await freezeHandEdited(client, changes, { userId });
    const extra = inTransaction ? await inTransaction(client, { before, model, changes, version: nextVersion }) : undefined;
    await client.query("COMMIT");
    invalidateCostModelCache();
    return { model, version: nextVersion, changes, recalculated, frozen, extra };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
