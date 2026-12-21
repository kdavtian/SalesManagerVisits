// The opening of a product's cost ledger, made explicit and adjustable (plan step C4, owner decision C-2, 2026-12-21;
// docs/data-simplification-plan.md Phase C): "The opening value is today's stock at today's landed cost. It is adjustable: the accountant,
// CEO and admin can correct a product's opening value, and every change is logged."
//
// The opening is the average the stock on the shelf before the product's first in-app receipt is valued at (costLedger.js replayChain's
// `opening`). Migration 260 took it for every active product (the snapshot: today's landing cost and the stock the app knows today); a product
// with no opening gets one at its first receipt (costLayers.js replayProduct). Here a person corrects it (or sets it, when there is none):
//   - one transaction in the ledger's lock order (costLayers.js lockLedger: erp_order_lines, the ledger lock, the product), run once more on
//     a deadlock (db/txRetry.js); a wait past 10 s is the coded 409 "busy" (app.js), as for every other writer of the ledger;
//   - optimistic: the client sends the value it saw (seen_avg); another change since is a 409 "opening_changed" (nothing saved);
//   - the opening row takes the new value (source 'corrected', who, when, the note), a row of product_cost_opening_log keeps before -> after
//     with the note (required), and the product's chain is replayed from it (reason 'opening_corrected'): every average follows, and while the
//     switch is on and the cost comes from the purchases the landing cost follows too (with its cost history row, as every replay);
//   - the qty is display only (the stock the opening values): the chain's stock still comes from each layer's stock_base.
// Switch off: the product gets back the value it had before the ledger = the opening AS CORRECTED (the correction says what it really was),
// then Excel / the formula recompute it where they can, exactly as before C4 (costLayers.js applyAverage). A corrected opening's landing
// source is 'opening' (OPENING_SOURCE), so a value put back that way is never called "Excel" (independent review of C4); where nothing
// prices the product again the Cost card says "Opening (corrected)".
import { pool } from "../db/pool.js";
import { withTxRetry } from "../db/txRetry.js";
import { APP_STOCK_KNOWN_SQL } from "../orders/appStock.js";
import { sameValue, wholeAmd } from "./costLedger.js";
import { ledgerSettings, lockLedger, replayProduct } from "./costLayers.js";

/** products.landing_source of a value that is a corrected opening put back by the switch off (the Cost card: "Opening (corrected)"). */
export const OPENING_SOURCE = "opening";

/** The largest opening a person may type, in AMD per piece (a typo guard: no product of the catalogue costs this much). */
export const OPENING_MAX_AMD = 100_000_000;
export const OPENING_NOTE_MAX = 500;

export class CostOpeningError extends Error {
  constructor(message, { status = 400, code = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Checks the body of a correction. -> { avg, note, seen } (seen: undefined = not sent, null = "there was none"). Throws CostOpeningError. */
export function cleanOpeningInput(body = {}) {
  const raw = body?.avg_amd;
  const avg = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+(\.\d+)?\s*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(avg) || !Number.isInteger(avg) || avg <= 0 || avg > OPENING_MAX_AMD) {
    throw new CostOpeningError("The opening must be a whole amount of dram above 0", { code: "bad_amount" });
  }
  const note = typeof body?.note === "string" ? body.note.trim() : "";
  if (!note) throw new CostOpeningError("Say why the opening changes", { code: "note_required" });
  if (note.length > OPENING_NOTE_MAX) throw new CostOpeningError(`The note is longer than ${OPENING_NOTE_MAX} characters`, { code: "note_too_long" });
  let seen;
  if (body && Object.hasOwn(body, "seen_avg")) {
    const s = body.seen_avg;
    seen = s === null || s === "" ? null : Number(s);
    if (seen !== null && !Number.isFinite(seen)) throw new CostOpeningError("seen_avg must be a number or null", { code: "bad_seen" });
  }
  return { avg, note, seen };
}

/**
 * Corrects (or sets) one product's opening. user: { id }. Returns { product_id, avg_before, avg_after, replayed: boolean }.
 * Throws CostOpeningError (400 bad input, 404 no product, 409 opening_changed).
 */
export async function correctOpening(productId, body, user, db = pool) {
  const input = cleanOpeningInput(body);
  return withTxRetry(async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await lockLedger(client, [productId]);
      const { rows: [product] } = await client.query(
        `SELECT p.id, p.landing_cost_amd::float8 AS landing, p.landing_source, p.landing_workbook_amd::float8 AS workbook,
                (${APP_STOCK_KNOWN_SQL})::float8 AS stock
           FROM products p WHERE p.id = $1`,
        [productId]
      );
      if (!product) throw new CostOpeningError("Product not found", { status: 404 });
      const { rows: [had] } = await client.query(
        "SELECT avg_amd::float8 AS avg, qty::float8 AS qty FROM product_cost_openings WHERE product_id = $1 FOR UPDATE",
        [productId]
      );
      // what the person saw is still what is stored (whole AMD, as the sheet shows it); no opening = null
      if (input.seen !== undefined) {
        const stored = had ? wholeAmd(had.avg) : null;
        const seen = input.seen === null ? null : wholeAmd(input.seen);
        if (stored !== seen) {
          throw new CostOpeningError("The opening was changed by someone else; check it and save again", { status: 409, code: "opening_changed" });
        }
      }
      const qty = had ? had.qty : Math.round(Number(product.stock) * 1000) / 1000;
      if (had) {
        await client.query(
          "UPDATE product_cost_openings SET avg_amd = $2, source = 'corrected', landing_source = 'opening', set_by = $3, set_at = now(), note = $4 WHERE product_id = $1",
          [productId, input.avg, user.id, input.note]
        );
      } else {
        // no opening yet (no receipt, not in the snapshot): the row is made here
        await client.query(
          `INSERT INTO product_cost_openings (product_id, avg_amd, landing_source, source, taken_at, qty, set_by, set_at, note)
           VALUES ($1, $2, 'opening', 'corrected', now(), $3, $4, now(), $5)`,
          [productId, input.avg, qty, user.id, input.note]
        );
      }
      await client.query(
        `INSERT INTO product_cost_opening_log (product_id, kind, avg_before, avg_after, qty_before, qty_after, note, changed_by)
         VALUES ($1, 'corrected', $2, $3, $4, $5, $6, $7)`,
        [productId, had ? had.avg : null, input.avg, had ? had.qty : null, qty, input.note, user.id]
      );
      // the chain from the new opening: every average follows (and the landing cost, while the switch is on and the cost is the purchases')
      const { rows: [layers] } = await client.query("SELECT count(*)::int AS n FROM product_cost_layers WHERE product_id = $1", [productId]);
      let replayed = false;
      if (layers.n > 0 && !sameValue(had?.avg ?? null, input.avg)) {
        const settings = await ledgerSettings(client);
        await replayProduct(client, productId, { settings, userId: user.id, reason: "opening_corrected" });
        replayed = true;
      }
      await client.query("COMMIT");
      return { product_id: productId, avg_before: had ? had.avg : null, avg_after: input.avg, replayed };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}
