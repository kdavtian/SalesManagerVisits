-- "Propose this price" (owner, 2026-12-19; docs/data-simplification-plan.md step B6). A person who may open the cost calculator proposes
-- a new base (wholesale) price for one product, with Bronze / Silver / Gold (and the retail price when typed); the CEO or admin approves or
-- rejects it. Approving writes the prices and takes that ONE product out of Excel's price sync, so the next ERP sync does not overwrite
-- them. Rules: server/src/products/priceProposals.js (and client/public/js/shared/priceProposal.js, the maths shared with the phone).
-- Additive only: nothing is dropped, renamed or rewritten; every existing product keeps following the company-wide switches.

-- 1. The per-product override of the Excel price switches (excelSwitches.js product_prices / product_retail). true (every product today)
--    = the product follows the company-wide switch; false = the app is in charge of that product's prices whatever the switch says: the
--    ERP sync does not write them, the "from Excel" lock does not hold them, turning the switch on does not apply Excel's values to them.
--    prices_from_excel covers unit / bronze / silver / gold; retail_price_from_excel the retail price (off only when an approved proposal set it).
--    Excel's own values are still stored beside them (erp_*_price_amd), so the differences screen shows them and can hand the product back.
ALTER TABLE products ADD COLUMN IF NOT EXISTS prices_from_excel BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE products ADD COLUMN IF NOT EXISTS retail_price_from_excel BOOLEAN NOT NULL DEFAULT true;

-- 2. The proposals. One PENDING proposal per product (a new one supersedes the old). The proposed prices: unit_price_amd always; a tier or
--    the retail price NULL = left as it is. old_* = the product's prices when the proposal was made: approval is refused while they differ
--    from the product's prices now ("prices changed since the proposal; review again").
CREATE TABLE IF NOT EXISTS price_proposals (
  id SERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'superseded')),
  unit_price_amd NUMERIC(14, 2) NOT NULL CHECK (unit_price_amd > 0),
  bronze_price_amd NUMERIC(14, 2) CHECK (bronze_price_amd IS NULL OR bronze_price_amd > 0),
  silver_price_amd NUMERIC(14, 2) CHECK (silver_price_amd IS NULL OR silver_price_amd > 0),
  gold_price_amd NUMERIC(14, 2) CHECK (gold_price_amd IS NULL OR gold_price_amd > 0),
  retail_price_amd NUMERIC(14, 2) CHECK (retail_price_amd IS NULL OR retail_price_amd > 0),
  old_unit_price_amd NUMERIC(14, 4),
  old_bronze_price_amd NUMERIC(14, 4),
  old_silver_price_amd NUMERIC(14, 4),
  old_gold_price_amd NUMERIC(14, 4),
  old_retail_price_amd NUMERIC(14, 4),
  note TEXT,
  proposed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  decision_reason TEXT,
  -- the approver ticked "I approve a price below net cost" (required by the server when any proposed price is below its net cost)
  below_net_cost_confirmed BOOLEAN NOT NULL DEFAULT false,
  superseded_by INTEGER REFERENCES price_proposals(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS price_proposals_one_pending ON price_proposals (product_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS price_proposals_product_idx ON price_proposals (product_id, proposed_at DESC);

-- 3. Every step of a proposal: proposed, superseded (by a newer one), approved, rejected. detail = what the step needs said (the prices
--    proposed, the reason of a rejection, the proposal that superseded it).
CREATE TABLE IF NOT EXISTS price_proposal_log (
  id BIGSERIAL PRIMARY KEY,
  proposal_id INTEGER NOT NULL REFERENCES price_proposals(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('proposed', 'superseded', 'approved', 'rejected')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  acted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  acted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS price_proposal_log_proposal_idx ON price_proposal_log (proposal_id, acted_at);

-- 4. Every change of the per-product override (1): who, when, why. reason: proposal_approved (an approved proposal took the product out of
--    Excel's price sync) | handed_back (the differences screen gave it back to Excel).
CREATE TABLE IF NOT EXISTS product_price_source_log (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  prices_from_excel BOOLEAN NOT NULL,
  retail_price_from_excel BOOLEAN NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('proposal_approved', 'handed_back')),
  proposal_id INTEGER REFERENCES price_proposals(id) ON DELETE SET NULL,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_price_source_log_product_idx ON product_price_source_log (product_id, changed_at DESC);
