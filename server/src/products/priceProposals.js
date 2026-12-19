// "Propose this price" -> approval -> the product's price list (owner, 2026-12-19; docs/data-simplification-plan.md step B6, migration 257).
// Rules and SQL only here; routes/priceProposals.js is thin, the request card reads loadProposalRequest (system/requests/queries.js).
//  - Who: everybody who can open the cost calculator proposes (roles.js canProposePrices); the CEO and admin approve or reject
//    (canApprovePriceProposals). A proposer who is not one of them cannot approve their own; admin and the CEO may approve their own.
//  - One pending proposal per product: a new one supersedes the waiting one (logged in price_proposal_log, both ways).
//  - The proposal: the base price (unit_price_amd), Bronze / Silver / Gold and the retail price only where they change (a price left out
//    stays as it is); the product's prices when it was made are kept beside it (old_*).
//  - Approving: ONE transaction with the product and the proposal locked, ALWAYS in that order (product, then proposal) in every path --
//    propose, approve, reject -- so two of them for the same product wait for each other instead of deadlocking. Refused (409) when it was
//    already decided, when the product is no longer active, or when the product's prices are no longer the ones the proposal was made
//    against; refused (400) when a changed price is below its net cost and the approver did not tick "I approve a price below net cost".
//    Then the prices are written with their history (productPriceWriter.js, the product edit's writer), the product is taken out of
//    Excel's price sync for what really changed -- products.prices_from_excel when the base, Bronze, Silver or Gold price changes,
//    retail_price_from_excel when the retail price changes (logged in product_price_source_log) -- and the proposal records who approved it.
//  - "Approvers don't ask" (owner, 2026-11-19): a proposal sent by an approver (admin, the CEO) is approved at once, in the SAME
//    transaction that saves it, with the proposer as the decider (the below-net-cost tick then comes with the proposal).
//  - A proposal superseded or decided: its approval notifications are marked read for everybody (nothing is left to decide).
//  - The net cost is the company cost model's at each price, no sales channel (orders/discountPolicy.js netCostAtPrice); the phone shows
//    the same numbers (client/public/js/shared/priceProposal.js).
import { pool } from "../db/pool.js";
import { getCostModel } from "./costModelStore.js";
import { hasNetCost, netCostAtPrice } from "../orders/discountPolicy.js";
import { logPriceChanges } from "./productPriceWriter.js";
import { PROPOSAL_NOTE_MAX, PROPOSAL_PRICE_FIELDS, analyseProposal, changedPrices, cleanProposalPrices } from "../../../client/public/js/shared/priceProposal.js";

export class ProposalError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// The price history types of an approved proposal (product_price_history, migration 103): the base price is the standard price, the tiers
// their own types (as the Excel sync logs them), retail is retail.
export const PROPOSAL_HISTORY_TYPES = { unit_price_amd: "standard", bronze_price_amd: "bronze", silver_price_amd: "silver", gold_price_amd: "gold", retail_price_amd: "retail" };

const num = (v) => (v === null || v === undefined ? null : Number(v));
// "the same price": stored prices can carry the workbook's decimals (6363.6364); the snapshot keeps four
const samePrice = (a, b) => (a === null || a === undefined ? b === null || b === undefined : b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) < 0.005);
const label = (p) => [p.brand, p.name, p.unit].filter((v) => v !== null && v !== undefined && String(v).trim() !== "").join(" ");

/** The prices the product had when the proposal was made, as a product-shaped object ({ unit_price_amd, ... }). */
export const snapshotOf = (proposal) => Object.fromEntries(PROPOSAL_PRICE_FIELDS.map((f) => [f, num(proposal[`old_${f}`])]));
/** The prices the proposal asks for ({ field: price | null }; null = left as it is). */
export const askedOf = (proposal) => Object.fromEntries(PROPOSAL_PRICE_FIELDS.map((f) => [f, num(proposal[f])]));
/** true when the product's prices are no longer the ones the proposal was made against. */
export const pricesChangedSince = (proposal, product) => PROPOSAL_PRICE_FIELDS.some((f) => !samePrice(proposal[`old_${f}`], product[f]));

/** The comparison (shared/priceProposal.js analyseProposal) with the server's net cost: discountPolicy.js netCostAtPrice, no channel. */
export function analyseOnServer(product, prices, asked, rates) {
  const costed = hasNetCost(product);
  return analyseProposal({ ...product, ...prices }, asked, (price) => (costed ? netCostAtPrice(product, price, null, rates) : null));
}

// ---- propose ---------------------------------------------------------------------------------------------------------------------------
// input: { unit_price_amd, bronze_price_amd?, silver_price_amd?, gold_price_amd?, retail_price_amd?, note? }. Returns { id, superseded }.
// applyNow (the proposer is an approver): approved in the same transaction (approve's rules, confirmBelowNetCost = their tick); a refusal
// (below net cost without the tick, ...) then saves nothing. Returns { id, superseded, applied } (applied = approve's result, or null).
export async function createProposal(productId, input, { userId, applyNow = false, confirmBelowNetCost = false }) {
  const { prices, errors } = cleanProposalPrices(input ?? {});
  if (Object.keys(errors).length) throw new ProposalError(400, "bad_prices", `Prices must be whole AMD amounts above 0: ${Object.keys(errors).join(", ")}`, { fields: errors });
  const note = input?.note === undefined || input?.note === null ? null : String(input.note).trim().slice(0, PROPOSAL_NOTE_MAX) || null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [product] } = await client.query("SELECT * FROM products WHERE id = $1 FOR UPDATE", [productId]);
    if (!product) throw new ProposalError(404, "not_found", "Product not found");
    if (!product.active) throw new ProposalError(400, "inactive", "This product is not active");
    const asked = changedPrices(product, prices);
    // only the base price, and it is today's: nothing would change
    if (Object.keys(asked).length === 1 && samePrice(asked.unit_price_amd, Math.round(Number(product.unit_price_amd)))) {
      throw new ProposalError(400, "nothing_changes", "The proposal does not change any price");
    }
    // the waiting one (at most one: the unique index) is superseded first, then the new one takes its place
    const { rows: superseded } = await client.query("UPDATE price_proposals SET status = 'superseded' WHERE product_id = $1 AND status = 'pending' RETURNING id", [productId]);
    const values = PROPOSAL_PRICE_FIELDS.map((f) => asked[f] ?? null);
    const old = PROPOSAL_PRICE_FIELDS.map((f) => num(product[f]));
    const { rows: [created] } = await client.query(
      `INSERT INTO price_proposals (product_id, unit_price_amd, bronze_price_amd, silver_price_amd, gold_price_amd, retail_price_amd,
                                    old_unit_price_amd, old_bronze_price_amd, old_silver_price_amd, old_gold_price_amd, old_retail_price_amd, note, proposed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [productId, ...values, ...old, note, userId]
    );
    await closeProposalNotifications(client, superseded.map((s) => s.id));
    for (const s of superseded) {
      await client.query("UPDATE price_proposals SET superseded_by = $1 WHERE id = $2", [created.id, s.id]);
      await client.query("INSERT INTO price_proposal_log (proposal_id, product_id, action, detail, acted_by) VALUES ($1, $2, 'superseded', $3, $4)", [s.id, productId, JSON.stringify({ by: created.id }), userId]);
    }
    await client.query("INSERT INTO price_proposal_log (proposal_id, product_id, action, detail, acted_by) VALUES ($1, $2, 'proposed', $3, $4)", [
      created.id, productId, JSON.stringify({ prices: asked, old: snapshotOf(Object.fromEntries(PROPOSAL_PRICE_FIELDS.map((f, i) => [`old_${f}`, old[i]]))), note, supersedes: superseded.map((s) => s.id) }), userId,
    ]);
    let applied = null;
    if (applyNow) {
      const { rows: [proposal] } = await client.query("SELECT * FROM price_proposals WHERE id = $1", [created.id]);
      applied = await applyApproval(client, proposal, product, { userId, confirmBelowNetCost });
    }
    await client.query("COMMIT");
    return { id: created.id, superseded: superseded.map((s) => s.id), applied };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // two proposals for the same product at the same moment: the unique index stops the second (the first one won)
    if (err.code === "23505") throw new ProposalError(409, "proposal_conflict", "Another proposal for this product was saved at the same moment; try again");
    throw err;
  } finally {
    client.release();
  }
}

// The approval notifications of these proposals, for everybody (the decider too): a proposal superseded or decided leaves nothing to
// decide. The proposer's own "approved / rejected" notification is written after this (notify.js), with its own type.
async function closeProposalNotifications(db, ids) {
  if (!ids.length) return;
  await db.query("UPDATE notifications SET read_at = now() WHERE url = ANY($1::text[]) AND read_at IS NULL", [ids.map((id) => `/#/requests/price_proposal/${id}`)]);
}

// The lock order of every decision: the PRODUCT first (read the proposal's product without a lock), then the proposal, whose state is
// checked only once it is locked. createProposal locks the product, then the proposals: the same order, so no deadlock.
async function lockForDecision(client, id) {
  const { rows: [head] } = await client.query("SELECT product_id FROM price_proposals WHERE id = $1", [id]);
  if (!head) throw new ProposalError(404, "not_found", "Price proposal not found");
  const { rows: [product] } = await client.query("SELECT * FROM products WHERE id = $1 FOR UPDATE", [head.product_id]);
  const { rows: [proposal] } = await client.query("SELECT * FROM price_proposals WHERE id = $1 FOR UPDATE", [id]);
  if (!proposal) throw new ProposalError(404, "not_found", "Price proposal not found");
  if (proposal.status !== "pending") throw new ProposalError(409, "already_decided", `This price proposal is already ${proposal.status}`, { status: proposal.status });
  return { proposal, product };
}

// The approval itself, with the product and the proposal locked by the caller (approveProposal, or createProposal for an approver's own).
async function applyApproval(client, proposal, before, { userId, confirmBelowNetCost }) {
  if (!before) throw new ProposalError(404, "not_found", "Product not found");
  if (!before.active) throw new ProposalError(409, "inactive", "This product is no longer active");
  if (pricesChangedSince(proposal, before)) throw new ProposalError(409, "prices_changed", "The product's prices changed since the proposal; review again");
  const asked = askedOf(proposal);
  const analysis = analyseOnServer(before, snapshotOf(proposal), asked, await getCostModel(client));
  if (analysis.any_below_net_cost && confirmBelowNetCost !== true) {
    throw new ProposalError(400, "below_net_cost_unconfirmed", "A price is below its net cost: tick \"I approve a price below net cost\" to approve it", {
      fields: analysis.rows.filter((r) => r.below_net_cost && r.changed).map((r) => r.field),
    });
  }
  // which side really changes: only that one leaves Excel's sync (a retail-only proposal leaves the other prices following Excel)
  const changes = (f) => asked[f] !== null && !samePrice(asked[f], before[f]);
  const tiersChange = ["unit_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd"].some(changes);
  const retailChanges = changes("retail_price_amd");
  const { rows: [after] } = await client.query(
    `UPDATE products SET unit_price_amd = $2,
            bronze_price_amd = COALESCE($3, bronze_price_amd), silver_price_amd = COALESCE($4, silver_price_amd),
            gold_price_amd = COALESCE($5, gold_price_amd), retail_price_amd = COALESCE($6, retail_price_amd),
            prices_from_excel = CASE WHEN $7::boolean THEN false ELSE prices_from_excel END,
            retail_price_from_excel = CASE WHEN $8::boolean THEN false ELSE retail_price_from_excel END, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [before.id, asked.unit_price_amd, asked.bronze_price_amd, asked.silver_price_amd, asked.gold_price_amd, asked.retail_price_amd, tiersChange, retailChanges]
  );
  const changed = await logPriceChanges(before, after, userId, `Price proposal #${proposal.id}`, client, PROPOSAL_HISTORY_TYPES);
  if (before.prices_from_excel !== after.prices_from_excel || before.retail_price_from_excel !== after.retail_price_from_excel) {
    await client.query(
      "INSERT INTO product_price_source_log (product_id, prices_from_excel, retail_price_from_excel, reason, proposal_id, changed_by) VALUES ($1, $2, $3, 'proposal_approved', $4, $5)",
      [after.id, after.prices_from_excel, after.retail_price_from_excel, proposal.id, userId]
    );
  }
  const confirmed = analysis.any_below_net_cost && confirmBelowNetCost === true;
  await client.query("UPDATE price_proposals SET status = 'approved', decided_by = $2, decided_at = now(), below_net_cost_confirmed = $3 WHERE id = $1", [proposal.id, userId, confirmed]);
  await closeProposalNotifications(client, [proposal.id]);
  await client.query("INSERT INTO price_proposal_log (proposal_id, product_id, action, detail, acted_by) VALUES ($1, $2, 'approved', $3, $4)", [
    proposal.id, after.id, JSON.stringify({ below_net_cost_confirmed: confirmed, retail_set: retailChanges, prices_set: tiersChange, own: proposal.proposed_by === userId }), userId,
  ]);
  return { id: proposal.id, product_id: after.id, product_label: label(after), changed };
}

// ---- approve ---------------------------------------------------------------------------------------------------------------------------
// Returns { id, product_id, product_label, changed } (changed = price history rows written).
export async function approveProposal(id, { userId, confirmBelowNetCost = false }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { proposal, product } = await lockForDecision(client, id);
    const result = await applyApproval(client, proposal, product, { userId, confirmBelowNetCost });
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---- reject ----------------------------------------------------------------------------------------------------------------------------
export async function rejectProposal(id, { userId, reason }) {
  const why = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  if (!why) throw new ProposalError(400, "reason_required", "A reason is required to reject a price proposal");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { proposal } = await lockForDecision(client, id);
    await client.query("UPDATE price_proposals SET status = 'rejected', decided_by = $2, decided_at = now(), decision_reason = $3 WHERE id = $1", [proposal.id, userId, why]);
    await closeProposalNotifications(client, [proposal.id]);
    await client.query("INSERT INTO price_proposal_log (proposal_id, product_id, action, detail, acted_by) VALUES ($1, $2, 'rejected', $3, $4)", [proposal.id, proposal.product_id, JSON.stringify({ reason: why }), userId]);
    await client.query("COMMIT");
    return { id: proposal.id, product_id: proposal.product_id, decision_reason: why };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---- read ------------------------------------------------------------------------------------------------------------------------------
/** The proposal waiting for this product (the calculator says "sending replaces it"), or null. */
export async function pendingProposalFor(productId, db = pool) {
  const { rows } = await db.query(
    `SELECT pp.id, pp.unit_price_amd::float8 AS unit_price_amd, pp.proposed_at, u.name AS proposed_by_name
       FROM price_proposals pp LEFT JOIN users u ON u.id = pp.proposed_by WHERE pp.product_id = $1 AND pp.status = 'pending'`,
    [productId]
  );
  return rows[0] ?? null;
}

// The Requests list (system/requests/queries.js PENDING_SQL): one row per waiting proposal; amount = the proposed base price.
export const PENDING_PROPOSALS_SQL = `SELECT pp.id, pp.proposed_by AS requested_by_id, u.name AS requested_by_name, pp.proposed_at AS requested_at,
                       NULL AS customer_name, NULL AS erp_id, pp.unit_price_amd AS amount_amd,
                       concat_ws(' ', NULLIF(btrim(p.brand), ''), NULLIF(btrim(p.name), ''), NULLIF(btrim(p.unit), '')) AS extra
                  FROM price_proposals pp JOIN products p ON p.id = pp.product_id LEFT JOIN users u ON u.id = pp.proposed_by
                 WHERE pp.status = 'pending'`;

// The request card of one proposal, whatever its state (system/requests/queries.js LOADERS.price_proposal). The comparison is the one the
// proposer saw: the prices when it was made -> the proposed ones, with the landing and net cost of today. A waiting proposal whose product
// prices changed since says so (prices_changed: approval is refused until a new proposal is made).
export async function loadProposalRequest(db, id) {
  const { rows: [pp] } = await db.query(
    `SELECT pp.*, u.name AS requested_by_name, d.name AS decided_by_name FROM price_proposals pp
       LEFT JOIN users u ON u.id = pp.proposed_by LEFT JOIN users d ON d.id = pp.decided_by WHERE pp.id = $1`,
    [id]
  );
  if (!pp) return null;
  const { rows: [product] } = await db.query("SELECT * FROM products WHERE id = $1", [pp.product_id]);
  if (!product) return null;
  const analysis = analyseOnServer(product, snapshotOf(pp), askedOf(pp), await getCostModel(db));
  const status = { pending: "pending", approved: "approved", rejected: "rejected" }[pp.status] ?? "closed";
  return {
    kind: "price_proposal",
    id: pp.id,
    status,
    requested_by_id: pp.proposed_by,
    requested_by_name: pp.requested_by_name,
    requested_at: pp.proposed_at,
    decided_by_name: pp.decided_by ? pp.decided_by_name : null,
    decided_at: pp.decided_at,
    decision_reason: pp.status === "rejected" ? pp.decision_reason : null,
    customer: null,
    amount_amd: null,
    note: pp.note,
    facts: {},
    details: {
      product: { id: product.id, label: label(product), prices_from_excel: product.prices_from_excel },
      rows: analysis.rows,
      any_below_net_cost: analysis.any_below_net_cost,
      no_cost_data: analysis.no_cost_data,
      prices_changed: pp.status === "pending" && pricesChangedSince(pp, product),
      // the current prices, for "prices changed" (what the product has now)
      now: Object.fromEntries(PROPOSAL_PRICE_FIELDS.map((f) => [f, num(product[f])])),
      below_net_cost_confirmed: pp.below_net_cost_confirmed,
      superseded_by: pp.superseded_by,
    },
    source_url: `/#/product/${product.id}`,
  };
}
