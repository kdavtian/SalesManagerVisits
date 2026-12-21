-- Real landed cost, step C4 (owner decision C-2, 2026-12-21; docs/data-simplification-plan.md Phase C): the opening of a product's cost
-- ledger made explicit and adjustable. "The opening value is today's stock at today's landed cost. It is adjustable: the accountant, CEO and
-- admin can correct a product's opening value, and every change is logged."
-- C2 wrote the opening implicitly, at a product's first in-app receipt, from its landing cost of that moment. From here:
--   - every ACTIVE product without an opening gets one NOW (the snapshot): its landing cost today (Excel or the formula; 0 or none = NULL:
--     filled at the first receipt from the landing cost of that moment, as in C2) and the stock the app knows today (display only: the ledger's stock
--     still comes from each layer's stock_base, the chain's maths does not change);
--   - the openings written so far by a first receipt stay as they are (source 'first_receipt');
--   - a product made later (or inactive today) still gets its opening at its first receipt, as in C2;
--   - admin, CEO and accountant correct an opening (PUT /api/products/:id/cost-opening, products/costOpening.js): the product's chain is
--     replayed from it, and every change is a row of product_cost_opening_log (with the reason typed).
-- Rules: server/src/products/costOpening.js; the replay costLayers.js. Additive only, but for the CHECK of product_cost_avg_log.reason
-- (one more reason, 'opening_corrected') and the source of the existing openings ('implicit' -> 'first_receipt').

-- 1. The opening's own facts: the pieces on the shelf it values (display), who set it and when, why (the note of a correction).
ALTER TABLE product_cost_openings ADD COLUMN IF NOT EXISTS qty NUMERIC(14, 3);
ALTER TABLE product_cost_openings ADD COLUMN IF NOT EXISTS set_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE product_cost_openings ADD COLUMN IF NOT EXISTS set_at TIMESTAMPTZ;
ALTER TABLE product_cost_openings ADD COLUMN IF NOT EXISTS note TEXT;
-- source: 'snapshot' (this migration: today's stock at today's landing cost), 'first_receipt' (C2: written at the product's first receipt),
-- 'corrected' (typed by admin, CEO or accountant). A corrected opening's landing_source is 'opening' (a landing cost source of its own: the
-- switch off puts the typed value back under that name, never "Excel")
UPDATE product_cost_openings SET source = 'first_receipt' WHERE source IS DISTINCT FROM 'first_receipt' AND source NOT IN ('snapshot', 'corrected');
ALTER TABLE product_cost_openings ALTER COLUMN source SET DEFAULT 'first_receipt';
ALTER TABLE product_cost_openings DROP CONSTRAINT IF EXISTS product_cost_openings_source_check;
ALTER TABLE product_cost_openings ADD CONSTRAINT product_cost_openings_source_check CHECK (source IN ('snapshot', 'first_receipt', 'corrected'));

-- 2. Every change of an opening: the snapshot, a snapshot with no value filled at the product's first receipt (the landing cost of that
--    moment, as in C2; independent review of C4), each correction. Before -> after, who, when, why. A correction needs its reason.
CREATE TABLE IF NOT EXISTS product_cost_opening_log (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('snapshot', 'first_receipt', 'corrected')),
  avg_before NUMERIC(20, 6),
  avg_after NUMERIC(20, 6),
  qty_before NUMERIC(14, 3),
  qty_after NUMERIC(14, 3),
  note TEXT,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (kind <> 'corrected' OR length(btrim(COALESCE(note, ''))) > 0)
);
CREATE INDEX IF NOT EXISTS product_cost_opening_log_product_idx ON product_cost_opening_log (product_id, changed_at DESC, id DESC);

-- 3. The average's log knows one more reason: the opening was corrected (the chain replayed from it).
ALTER TABLE product_cost_avg_log DROP CONSTRAINT IF EXISTS product_cost_avg_log_reason_check;
ALTER TABLE product_cost_avg_log ADD CONSTRAINT product_cost_avg_log_reason_check CHECK (reason IN ('purchase_arrived', 'purchase_edited', 'purchase_back',
  'purchase_deleted', 'cost_added', 'cost_edited', 'cost_removed', 'switch_on', 'switch_off', 'replay', 'opening_corrected'));

-- 4. The snapshot: every active product with no opening yet. Value = its landing cost today when > 0, else NULL (the first receipt fills it
--    from the landing cost of its moment: costLayers.js replayProduct); its source as today. A
--    product whose landing cost already comes from the purchases (switch on) never takes its opening from that average: Excel's own figure
--    (landing_workbook_amd, source 'workbook') or NULL. Qty = the stock the app knows today: orders/appStock.js APP_STOCK_KNOWN_SQL as of
--    1.685.0, inlined here (a migration is plain SQL and must stay what it was when it ran; an unknown Excel stock counts as 0).
WITH snap AS (
  INSERT INTO product_cost_openings (product_id, avg_amd, landing_source, source, taken_at, qty, set_at)
  SELECT p.id,
         CASE WHEN p.landing_source = 'purchases' THEN (CASE WHEN p.landing_workbook_amd > 0 THEN p.landing_workbook_amd END)
              WHEN p.landing_cost_amd > 0 THEN p.landing_cost_amd END,
         CASE WHEN p.landing_source = 'purchases' THEN (CASE WHEN p.landing_workbook_amd > 0 THEN 'workbook' END)
              WHEN p.landing_cost_amd > 0 THEN p.landing_source END,
         'snapshot', now(),
         round((COALESCE(p.stock_qty, 0) - COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = p.id AND o.cancelled_at IS NULL AND (o.status = 'packed_stock_out' AND o.updated_at > LEAST(now(), COALESCE((SELECT max(order_date) FROM erp_order_lines)::timestamp AT TIME ZONE 'Asia/Yerevan' + interval '1 day', now())) - interval '14 days' AND COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'packed_stock_out'), o.updated_at) > LEAST(now(), COALESCE((SELECT max(order_date) FROM erp_order_lines)::timestamp AT TIME ZONE 'Asia/Yerevan' + interval '1 day', now())) - interval '14 days')), 0) - COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = p.id AND o.cancelled_at IS NULL AND (o.status IN ('delivered', 'recorded') AND o.erp_matched_order_id IS NULL AND NOT o.delivered_from_erp
     AND o.updated_at > LEAST(now(), COALESCE((SELECT max(order_date) FROM erp_order_lines)::timestamp AT TIME ZONE 'Asia/Yerevan' + interval '1 day', now())) - interval '14 days'
     AND COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), o.updated_at) > LEAST(now(), COALESCE((SELECT max(order_date) FROM erp_order_lines)::timestamp AT TIME ZONE 'Asia/Yerevan' + interval '1 day', now())) - interval '14 days')), 0) + COALESCE((SELECT SUM(ri.quantity) FROM order_return_items ri JOIN order_returns r ON r.id = ri.return_id
              WHERE ri.product_id = p.id AND (r.kind = 'return' AND r.status = 'done' AND COALESCE(ri.condition, 'good') = 'good'
                AND (r.recorded_at IS NULL OR (r.recorded_via = 'manual' AND p.synced_at IS NOT NULL AND r.recorded_at > p.synced_at)))), 0) + COALESCE((SELECT SUM(COALESCE(l.received_qty, l.qty)) FROM purchase_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
              WHERE l.product_id = p.id AND (i.status = 'arrived' AND i.arrived_at IS NOT NULL AND i.arrived_at > now() - interval '14 days'
     AND i.invoice_date > (now() AT TIME ZONE 'Asia/Yerevan')::date - 14
     AND i.arrived_at > COALESCE(p.stock_changed_at, '-infinity'::timestamptz)
     AND NOT EXISTS (SELECT 1 FROM erp_purchase_lines e WHERE e.invoice_date = i.invoice_date AND lower(regexp_replace(trim(e.invoice_no), '\s+', ' ', 'g')) = lower(regexp_replace(trim(i.invoice_no), '\s+', ' ', 'g'))))), 0))::numeric, 3),
         now()
    FROM products p
   WHERE p.active AND NOT EXISTS (SELECT 1 FROM product_cost_openings o WHERE o.product_id = p.id)
  ON CONFLICT (product_id) DO NOTHING
  RETURNING product_id, avg_amd, qty
)
INSERT INTO product_cost_opening_log (product_id, kind, avg_before, avg_after, qty_before, qty_after)
SELECT product_id, 'snapshot', NULL, avg_amd, NULL, qty FROM snap;

DO $$
DECLARE n INTEGER;
BEGIN
  SELECT count(*) INTO n FROM product_cost_openings WHERE source = 'snapshot';
  RAISE NOTICE 'C4 opening snapshot: % products valued at today''s landing cost', n;
END $$;
