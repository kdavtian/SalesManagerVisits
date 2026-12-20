-- Real landed cost, step C1 (owner 2026-12-20; docs/data-simplification-plan.md Phase C). The extra costs of a purchase (freight, customs,
-- excise, import VAT, broker, bank ...) are typed on the purchase, each with its currency, rate and distribution rule, and shared over the
-- purchase's lines (client/public/js/shared/purchaseCostAllocation.js). C1 only stores them and shows the landed cost per unit as a preview:
-- no product's cost changes yet (that is C2, when the purchase is "arrived").
-- Additive only: nothing is dropped, renamed or rewritten.

-- 1. The extra costs of a purchase. amount in its own currency; rate = AMD per 1 unit of that currency (required unless AMD). The share of
--    each line is computed on read, never stored here (C2 stores it in the cost ledger when the purchase is posted).
CREATE TABLE IF NOT EXISTS purchase_costs (
  id SERIAL PRIMARY KEY,
  invoice_id INTEGER NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('freight', 'unloading', 'local_transport', 'storage', 'customs_duty', 'eco_fee', 'excise', 'import_vat',
                                     'broker', 'bank_fee', 'certificates', 'other')),
  amount NUMERIC(16, 2) NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL DEFAULT 'AMD' CHECK (currency IN ('AMD', 'USD', 'EUR')),
  rate NUMERIC(12, 4) CHECK (rate IS NULL OR rate > 0),
  distribution TEXT NOT NULL CHECK (distribution IN ('weight', 'value', 'qty', 'liters')),
  note TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- the phone's id of the write: the same add sent twice (a retry after a lost answer) makes one row
  client_ref TEXT UNIQUE,
  CONSTRAINT purchase_costs_rate_needed CHECK (currency = 'AMD' OR rate IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS purchase_costs_invoice_idx ON purchase_costs (invoice_id, id);

-- 2. The weight of a purchase line, total kg of the line (NULL = not typed). Empty: the allocation takes the product's
--    Pack Netto kg / Items per Pack x qty, else litres x 0.9 x qty, shown as "estimated" (shared/purchaseSuggestion.js pieceKg).
ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS weight_kg NUMERIC(12, 3) CHECK (weight_kg IS NULL OR weight_kg > 0);

-- 3. Is import VAT part of the landed cost (owner 2026-12-20: yes). One company switch, so it can be changed later without retyping any
--    cost; in C1 it is only stored and shown in the purchase's cost preview.
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS landing_includes_import_vat BOOLEAN NOT NULL DEFAULT true;

-- 4. The purchase history knows every cost added, changed or removed (who, when, before -> after).
ALTER TABLE purchase_log DROP CONSTRAINT IF EXISTS purchase_log_action_check;
ALTER TABLE purchase_log ADD CONSTRAINT purchase_log_action_check CHECK (action IN ('create', 'update', 'delete', 'file_add', 'file_delete', 'status', 'receive',
                                                                                     'cost_add', 'cost_edit', 'cost_delete'));
