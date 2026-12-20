// The extra costs of a purchase (plan step C1, owner 2026-12-20): freight, customs, excise, import VAT, broker ... typed on the purchase,
// each with its currency, rate and distribution rule (migration 258 purchase_costs), and the landed cost per unit they give
// (shared/purchaseCostAllocation.js). The preview is for reading; an arrived purchase is posted to the cost ledger (costLayers.js, plan
// step C2), so a cost added, changed or removed later replays its products' averages in the same transaction.
// Every add / edit / delete is written in the purchase's history (purchase_log cost_add / cost_edit / cost_delete) with who and when.
// The only SQL of these tables; the route (routes/purchaseCosts.js) reads the request and calls these.
import { pool } from "../db/pool.js";
import { allocatePurchaseCosts, cleanPurchaseCost, lineWeight } from "./purchaseCostAllocation.js";
import { productLiters } from "../../../client/public/js/shared/liters.js";
import { invoiceFacts, logPurchase } from "./purchases.js";
import { postPurchase } from "./costLayers.js";
import { withTxRetry } from "../db/txRetry.js";

export class PurchaseCostError extends Error {
  constructor(message, { status = 400, field = null, code = null } = {}) {
    super(message);
    this.status = status;
    this.field = field;
    this.code = code;
  }
}
const refUsed = () => new PurchaseCostError("This cost was already saved on another purchase", { status: 409, code: "client_ref_used" });

// The messages a person reads when the server refuses a cost (the screen checks the same rule first and shows its own text)
const MESSAGES = {
  pcost_err_kind: "Choose what the cost is for",
  pcost_err_amount: "The amount must be a positive number",
  pcost_err_currency: "The currency must be AMD, USD or EUR",
  pcost_err_rate: "A cost in USD or EUR needs its rate (AMD per 1)",
  pcost_err_distribution: "The distribution must be by weight, value, quantity or litres",
  pcost_err_amd: "The amount in AMD must be from 1 to 10 trillion",
};
const clean = (body, base) => {
  const { cost, error, field } = cleanPurchaseCost(body, { base });
  if (error) throw new PurchaseCostError(MESSAGES[error] ?? error, { field });
  return cost;
};
const COST_COLUMNS = `c.id, c.invoice_id, c.kind, c.amount::float8 AS amount, c.currency, c.rate::float8 AS rate, c.distribution, c.note,
  c.created_at, c.updated_at, uc.name AS created_by_name, uu.name AS updated_by_name, c.client_ref`;
const logged = (c) => ({ kind: c.kind, amount: c.amount, currency: c.currency, rate: c.rate, distribution: c.distribution, note: c.note });

async function oneCost(db, id) {
  const { rows: [c] } = await db.query(
    `SELECT ${COST_COLUMNS} FROM purchase_costs c LEFT JOIN users uc ON uc.id = c.created_by LEFT JOIN users uu ON uu.id = c.updated_by WHERE c.id = $1`,
    [id]
  );
  return c ?? null;
}

export async function purchaseExists(invoiceId, db = pool) {
  const { rowCount } = await db.query("SELECT 1 FROM purchase_invoices WHERE id = $1", [invoiceId]);
  return rowCount > 0;
}

/** The costs of one purchase, oldest first, with who typed and who last changed each. */
export async function listPurchaseCosts(invoiceId, db = pool) {
  const { rows } = await db.query(
    `SELECT ${COST_COLUMNS} FROM purchase_costs c LEFT JOIN users uc ON uc.id = c.created_by LEFT JOIN users uu ON uu.id = c.updated_by
      WHERE c.invoice_id = $1 ORDER BY c.id`,
    [invoiceId]
  );
  return rows;
}

// Runs fn(client) in a transaction with the purchase locked; 404 when it does not exist. A transaction that lost a deadlock to another
// writer of the same products (the cost ledger replays them) runs once more, whole (txRetry.js; review of plan step C2).
async function onInvoice(invoiceId, fn, db = pool) {
  return withTxRetry(async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const { rows: [inv] } = await client.query("SELECT id FROM purchase_invoices WHERE id = $1 FOR UPDATE", [invoiceId]);
      if (!inv) throw new PurchaseCostError("Purchase not found", { status: 404 });
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

/**
 * Adds a cost. A repeated client_ref returns the cost it already made ({ created: false }); a client_ref of another purchase's cost is a 409.
 * Returns { cost, created }.
 */
export async function addPurchaseCost(invoiceId, body, user, db = pool) {
  const cost = clean(body, null);
  const ref = body?.client_ref === undefined || body?.client_ref === null || body.client_ref === "" ? null : String(body.client_ref).slice(0, 100);
  return onInvoice(invoiceId, async (client) => {
    if (ref) {
      const { rows: [had] } = await client.query("SELECT id, invoice_id FROM purchase_costs WHERE client_ref = $1", [ref]);
      if (had && had.invoice_id !== invoiceId) throw refUsed();
      if (had) return { cost: await oneCost(client, had.id), created: false };
    }
    let row;
    try {
      ({ rows: [row] } = await client.query(
        `INSERT INTO purchase_costs (invoice_id, kind, amount, currency, rate, distribution, note, created_by, updated_by, client_ref)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9) RETURNING id`,
        [invoiceId, cost.kind, cost.amount, cost.currency, cost.rate, cost.distribution, cost.note, user.id, ref]
      ));
    } catch (err) {
      // the same client_ref sent for two purchases at the same moment (each holds its own purchase's lock): the second is the coded 409
      if (err?.code === "23505" && String(err.constraint ?? "").includes("client_ref")) throw refUsed();
      throw err;
    }
    await logPurchase(client, { invoiceId, action: "cost_add", userId: user.id, facts: await invoiceFacts(client, invoiceId), details: { cost: cost } });
    // a cost typed after the purchase arrived replays it and every later average (decision C-6; plan step C2)
    await postPurchase(client, invoiceId, { userId: user.id, reason: "cost_added" });
    return { cost: await oneCost(client, row.id), created: true };
  }, db);
}

/** Changes a cost (only the fields sent change). 404 when the cost is not on this purchase. */
export async function updatePurchaseCost(invoiceId, costId, body, user, db = pool) {
  return onInvoice(invoiceId, async (client) => {
    const { rows: [old] } = await client.query(
      "SELECT kind, amount::float8 AS amount, currency, rate::float8 AS rate, distribution, note FROM purchase_costs WHERE id = $1 AND invoice_id = $2 FOR UPDATE",
      [costId, invoiceId]
    );
    if (!old) throw new PurchaseCostError("Cost not found", { status: 404 });
    // a currency changed to AMD drops the rate; to USD / EUR it needs one (cleanPurchaseCost says so)
    const sent = { ...(body ?? {}) };
    delete sent.client_ref;
    const cost = clean(sent, old);
    await client.query(
      `UPDATE purchase_costs SET kind = $3, amount = $4, currency = $5, rate = $6, distribution = $7, note = $8, updated_by = $9, updated_at = now()
        WHERE id = $1 AND invoice_id = $2`,
      [costId, invoiceId, cost.kind, cost.amount, cost.currency, cost.rate, cost.distribution, cost.note, user.id]
    );
    const before = logged(old);
    const after = logged(cost);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await logPurchase(client, { invoiceId, action: "cost_edit", userId: user.id, facts: await invoiceFacts(client, invoiceId), details: { before, after } });
      await postPurchase(client, invoiceId, { userId: user.id, reason: "cost_edited" });
    }
    return oneCost(client, costId);
  }, db);
}

/** Removes a cost (the history keeps what it was). 404 when the cost is not on this purchase. */
export async function deletePurchaseCost(invoiceId, costId, user, db = pool) {
  return onInvoice(invoiceId, async (client) => {
    const { rows: [old] } = await client.query(
      "DELETE FROM purchase_costs WHERE id = $1 AND invoice_id = $2 RETURNING kind, amount::float8 AS amount, currency, rate::float8 AS rate, distribution, note",
      [costId, invoiceId]
    );
    if (!old) throw new PurchaseCostError("Cost not found", { status: 404 });
    await logPurchase(client, { invoiceId, action: "cost_delete", userId: user.id, facts: await invoiceFacts(client, invoiceId), details: { cost: logged(old) } });
    await postPurchase(client, invoiceId, { userId: user.id, reason: "cost_removed" });
  }, db);
}

/** The company switch "import VAT is part of the landed cost" (migration 258; owner 2026-12-20: on). */
export async function landingIncludesImportVat(db = pool) {
  const { rows: [s] } = await db.query("SELECT landing_includes_import_vat FROM app_settings WHERE id = 1");
  return s?.landing_includes_import_vat ?? true;
}

/**
 * The landed cost per unit of one purchase as it would be with its costs today: every line (its product, qty, supplier price in AMD, each
 * cost's share, landed per unit, the weight and where it came from), every cost with its AMD total and the rule used, and the totals.
 * Reading only: no product's cost changes (C1). null when the purchase does not exist.
 */
export async function landedPreview(invoiceId, db = pool) {
  const { rows: [inv] } = await db.query("SELECT id, usd_rate::float8 AS usd_rate, status FROM purchase_invoices WHERE id = $1", [invoiceId]);
  if (!inv) return null;
  // one after the other: `db` can be a transaction's client (the cost ledger posts inside the purchase's transaction, costLayers.js)
  const { rows: lines } = await db.query(
    `SELECT l.id, l.product_id, l.product_name, l.brand, l.size_l::float8 AS size_l, l.qty::float8 AS qty, l.cost_usd::float8 AS cost_usd,
            l.weight_kg::float8 AS weight_kg, p.pack_netto_kg::float8 AS pack_netto_kg, p.items_per_pack::float8 AS items_per_pack,
            p.size_l::float8 AS product_size_l, p.unit
       FROM purchase_lines l LEFT JOIN products p ON p.id = l.product_id WHERE l.invoice_id = $1 ORDER BY l.id`,
    [invoiceId]
  );
  const costs = await listPurchaseCosts(invoiceId, db);
  const includeImportVat = await landingIncludesImportVat(db);
  const input = lines.map((l) => {
    const product = l.product_id ? { pack_netto_kg: l.pack_netto_kg, items_per_pack: l.items_per_pack, size_l: l.product_size_l, unit: l.unit } : null;
    const weight = lineWeight(l, product);
    // the line keeps the litres of a piece it was bought with (purchases.js savePurchase); the product's when the line has none
    const perPiece = Number(l.size_l) > 0 ? Number(l.size_l) : product ? productLiters(product) : 0;
    return { id: l.id, qty: l.qty, cost_usd: l.cost_usd, weight_kg: weight.kg, weight_source: weight.source, liters: perPiece * l.qty };
  });
  const allocation = allocatePurchaseCosts({ lines: input, usdRate: inv.usd_rate, costs, includeImportVat });
  const names = new Map(lines.map((l) => [l.id, { product_id: l.product_id, product_name: l.product_name, brand: l.brand, size_l: l.size_l, cost_usd: l.cost_usd }]));
  return {
    invoice_id: inv.id,
    status: inv.status,
    usd_rate: inv.usd_rate,
    include_import_vat: includeImportVat,
    ...allocation,
    // each typed cost with its AMD total and the rule its shares were made by (used; fallback = the rule asked for when it had no basis)
    costs: costs.map((c, i) => ({ ...c, ...allocation.costs[i], distribution: c.distribution })),
    lines: allocation.lines.map((l) => ({ ...names.get(l.id), ...l })),
  };
}
