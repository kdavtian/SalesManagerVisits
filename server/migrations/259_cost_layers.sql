-- Real landed cost, step C2 (owner 2026-12-20; docs/data-simplification-plan.md Phase C): the cost ledger. Every purchase that becomes
-- "arrived" in the app writes one layer per line with a catalogue product, and the layers of a product give its moving weighted average
-- landed cost: new average = (stock before x average before + qty x landed unit cost) / (stock before + qty); stock before <= 0 = the
-- receipt's own cost. Rules: server/src/products/costLedger.js (pure maths) and costLayers.js (posting, replay, the switch).
-- Staged: while app_settings.landing_from_purchases is off (the default) the layers are computed and kept (applied = false) and no
-- product's landing cost changes (shadow mode); Settings > Finance > "Landed cost from purchases" turns it on.
-- Additive only: nothing is dropped, renamed or rewritten.

-- 1. The layers. One per purchase line with a catalogue product (the Nth line of that product on the invoice = line_no N: the purchase form
--    writes its lines again on every edit, so the line id is only a pointer to the line as it is now). Values in AMD per piece, unrounded
--    (whole AMD only on the product). A layer is written when the purchase ARRIVES, even before it can be costed (no USD rate yet: a
--    "pending" layer, landed_unit_amd NULL, that holds its pieces in the stock but does not move the average), so the stock it found is
--    taken at the right moment. stock_base = the pieces on hand at that moment (orders/appStock.js) without this purchase and without the
--    pieces of every other layer of the product; stock_before = stock_base + the pieces of the layers before it in the chain, recomputed on
--    every replay (there is no reliable stock history, so the base is kept for ever).
CREATE TABLE IF NOT EXISTS product_cost_layers (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  invoice_id INTEGER NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  line_id INTEGER,
  posted_on DATE NOT NULL,
  -- the chain's order: the arrival day, the moment of arrival, then the order of first posting (one value per invoice)
  arrived_at TIMESTAMPTZ NOT NULL,
  seq BIGINT NOT NULL,
  qty NUMERIC(14, 3) NOT NULL CHECK (qty > 0),
  supplier_unit_amd NUMERIC(20, 6),
  -- each extra cost's share per piece, by kind ({ "freight": 120.5, "import_vat": 310.2, ... }); import VAT out of the landed cost while
  -- landing_includes_import_vat is off is kept here too, with "import_vat_excluded": true
  parts JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- NULL = pending (the purchase has no USD rate yet): its pieces count in the stock, the average does not move
  landed_unit_amd NUMERIC(20, 6),
  -- the line's kg used for the by-weight shares at posting (typed, else the product card's, else estimated), for the record
  weight_kg NUMERIC(14, 3),
  -- the purchase's own cost inputs at posting (lines, counts, prices, rate, weights typed, extra costs, the import VAT setting): a
  -- re-post with the same key keeps the stored landed costs (a note typed later moves nothing, even when the product card changed)
  inputs_key TEXT,
  stock_base NUMERIC(14, 3) NOT NULL,
  stock_before NUMERIC(14, 3) NOT NULL,
  avg_before NUMERIC(20, 6),
  avg_after NUMERIC(20, 6),
  -- applied = the product's landing cost follows this layer (the switch was on when it was last computed); false = shadow
  applied BOOLEAN NOT NULL DEFAULT false,
  reason TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  replayed_at TIMESTAMPTZ,
  UNIQUE (invoice_id, product_id, line_no)
);
CREATE INDEX IF NOT EXISTS product_cost_layers_chain_idx ON product_cost_layers (product_id, posted_on, arrived_at, seq, line_no);
CREATE SEQUENCE IF NOT EXISTS product_cost_layer_seq;

-- The FIRST arrival of a purchase: the ledger's cutoff is read against it, so a purchase that arrived before the ledger started, was moved
-- back and is marked Arrived again later is still not posted (independent review of C2). The purchases arrived so far take their arrival.
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS first_arrived_at TIMESTAMPTZ;
UPDATE purchase_invoices SET first_arrived_at = arrived_at WHERE first_arrived_at IS NULL AND arrived_at IS NOT NULL;

-- 2. The opening of a product's chain: its landing cost (Excel or the formula) when its first layer was posted, the average the stock
--    before that receipt is valued at, and its source then. Turning the switch off puts this value back (a product the formula cannot
--    price again would otherwise keep the average). Implicit in C2; C4 makes it explicit and editable.
CREATE TABLE IF NOT EXISTS product_cost_openings (
  product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  avg_amd NUMERIC(20, 6),
  landing_source TEXT,
  source TEXT NOT NULL DEFAULT 'implicit',
  taken_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Every change of a product's average (who, why, before -> after), shadow ones too. The product's landing cost history
--    (product_cost_log, source 'purchases') gets the changes that really moved its landing cost.
CREATE TABLE IF NOT EXISTS product_cost_avg_log (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  invoice_id INTEGER,
  reason TEXT NOT NULL CHECK (reason IN ('purchase_arrived', 'purchase_edited', 'purchase_back', 'purchase_deleted', 'cost_added', 'cost_edited',
                                         'cost_removed', 'switch_on', 'switch_off', 'replay')),
  avg_before NUMERIC(20, 6),
  avg_after NUMERIC(20, 6),
  applied BOOLEAN NOT NULL,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_cost_avg_log_product_idx ON product_cost_avg_log (product_id, changed_at DESC, id DESC);

-- 4. The company switch (off = shadow), the day it was turned on (C3 shows Excel's value beside the average for 2 months from it), who and
--    when, and the moment the ledger started: a purchase that arrived before it is never posted (owner decision C-2: start from today's base).
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS landing_from_purchases BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS landing_from_purchases_since DATE;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS landing_from_purchases_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS landing_from_purchases_at TIMESTAMPTZ;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS landing_ledger_from TIMESTAMPTZ NOT NULL DEFAULT now();
