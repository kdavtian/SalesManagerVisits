// Tracks product-sales challenge contributions (bonus_product_challenge_
// contributions -- migrations/076_bonuses_schema.sql) from real order
// lines. Recomputed per active product_sales round on every worker tick
// rather than event-driven off order creation, so an edited/split order
// line's "current net contribution" (per the brief) is always exactly
// today's order_items state -- no separate edit-tracking logic needed, the
// next tick just overwrites net_pieces with whatever quantity is there now.
import { pool } from "../db/pool.js";

// Matches an order_item to one of the round's product targets: by
// product_id when the target has one (the common case), falling back to an
// exact product_name_snapshot match for a target whose original product
// was later deleted (product_id ON DELETE SET NULL) -- the snapshot name is
// exactly what the migration comment says it's for.
function matchTarget(item, productTargets) {
  return productTargets.find((t) => (t.product_id != null && t.product_id === item.product_id) || t.product_name_snapshot === item.product_name);
}

// Plan 1.7 (owner, 2026-11-29): a piece counts only once the goods reached
// the customer -- the order is delivered (or recorded, the step after) --
// minus the pieces of approved/received returns. An order still on its way
// (submitted, confirmed, packed) is kept as 'excluded' with its pieces for
// information; an order cancelled after it was counted (cancelling sends it
// back to draft) becomes 'cancelled' with 0 pieces, so it drops out of the
// round instead of staying counted. Rows are kept, not deleted, for history.
// A delivery after the round's grace deadline does not count for it, whenever the hourly tick happens to run.
function contributionFor(item, round) {
  const net = Math.max(0, Math.trunc(Number(item.quantity) - Number(item.returned)));
  if (item.status === "draft") return { status: "cancelled", netPieces: 0 };
  const deliveredInTime = item.delivered_at && new Date(item.delivered_at) < new Date(round.validation_deadline_at);
  if ((item.status === "delivered" || item.status === "recorded") && deliveredInTime) return { status: "qualifying", netPieces: net };
  return { status: "excluded", netPieces: net };
}

export async function syncProductSalesContributions(round) {
  const participantIds = (await pool.query("SELECT user_id FROM bonus_round_participants WHERE round_id = $1", [round.id])).rows.map(
    (r) => r.user_id
  );
  if (!participantIds.length) return { synced: 0 };
  const productTargets = round.snapshot_rules.productTargets;
  if (!productTargets?.length) return { synced: 0 };

  // a draft order is skipped unless this round already counted one of its lines (= it was cancelled after counting)
  const { rows: items } = await pool.query(
    `SELECT oi.id AS order_item_id, oi.order_id, oi.product_id, oi.product_name, oi.quantity, o.user_id, o.created_at, o.status,
            COALESCE((SELECT SUM(ri.quantity) FROM order_return_items ri JOIN order_returns r ON r.id = ri.return_id
                       WHERE ri.order_item_id = oi.id AND r.kind = 'return' AND r.status IN ('approved', 'done')), 0) AS returned,
            -- when the goods reached the customer: the first delivered (or recorded, for an order the Excel recorded directly) step
            COALESCE((SELECT MIN(h.changed_at) FROM order_status_history h
                       WHERE h.order_id = o.id AND h.new_status IN ('delivered', 'recorded')), o.updated_at) AS delivered_at
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE o.user_id = ANY($1) AND o.created_at >= $2 AND o.created_at < $3
       AND (o.status <> 'draft'
            OR EXISTS (SELECT 1 FROM bonus_product_challenge_contributions x WHERE x.round_id = $4 AND x.order_item_id = oi.id))`,
    [participantIds, round.start_at, round.end_at, round.id]
  );

  let synced = 0;
  for (const item of items) {
    const target = matchTarget(item, productTargets);
    if (!target) continue;
    const { status, netPieces } = contributionFor(item, round);
    await pool.query(
      `INSERT INTO bonus_product_challenge_contributions (round_id, user_id, product_target_id, order_id, order_item_id, net_pieces, status, occurrence_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (round_id, order_item_id) DO UPDATE SET net_pieces = EXCLUDED.net_pieces, status = EXCLUDED.status, updated_at = now()`,
      [round.id, item.user_id, target.id, item.order_id, item.order_item_id, netPieces, status, item.created_at]
    );
    synced += 1;
  }
  return { synced };
}
