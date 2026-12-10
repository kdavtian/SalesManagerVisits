-- Supplier price-change alert (owner, 2026-12-10: "implement 2, alert all changes, both up and down"). When a purchase invoice is saved in
-- the app, or a new invoice arrives with the Excel Purchase_IN copy, each line's USD price per piece is compared with the last price paid
-- for that product before the invoice; every change (up or down, no threshold) is one row here. One notification per invoice goes to the
-- admin, the CEO and the accountant (roles.js getsPurchasePriceAlerts); the Purchases screen lists the rows that are still open.
-- A row is the change of ONE product at ONE new price on ONE invoice: saving the invoice again with the same price finds the row and does
-- not alert twice; a new price on the same line is a new row. The numbers are a snapshot of the moment of the alert.
CREATE TABLE IF NOT EXISTS purchase_price_alerts (
  id                    SERIAL PRIMARY KEY,
  invoice_id            INTEGER REFERENCES purchase_invoices(id) ON DELETE CASCADE, -- NULL: an invoice only in the Excel copy
  invoice_key           TEXT NOT NULL,      -- number|date as the Excel copy is matched (lower case, spaces collapsed); 'app:<id>' without a number
  source                TEXT NOT NULL CHECK (source IN ('app', 'excel')),
  invoice_no            TEXT,
  invoice_date          DATE NOT NULL,
  supplier              TEXT,
  product_id            INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  product_name          TEXT,
  old_cost_usd          NUMERIC(12, 4) NOT NULL, -- per piece, the last price paid before this invoice
  new_cost_usd          NUMERIC(12, 4) NOT NULL, -- per piece, on this invoice
  old_day               DATE,
  old_supplier          TEXT,
  landing_old_amd       NUMERIC(14, 2),
  landing_new_amd       NUMERIC(14, 2),
  silver_amd            NUMERIC(14, 2),     -- the Silver price at the moment of the alert
  suggested_silver_amd  NUMERIC(14, 2),     -- keeps the old margin % at the new landing cost
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved              TEXT CHECK (resolved IN ('applied', 'kept')),
  resolved_at           TIMESTAMPTZ,
  resolved_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  applied_price_amd     NUMERIC(14, 2)
);
-- the same product at the same price on the same invoice is one alert, also when two saves race
CREATE UNIQUE INDEX IF NOT EXISTS purchase_price_alerts_once_idx ON purchase_price_alerts (COALESCE(invoice_id, 0), invoice_key, product_id, new_cost_usd);
CREATE INDEX IF NOT EXISTS purchase_price_alerts_invoice_idx ON purchase_price_alerts (invoice_id);
CREATE INDEX IF NOT EXISTS purchase_price_alerts_key_idx ON purchase_price_alerts (invoice_key);
CREATE INDEX IF NOT EXISTS purchase_price_alerts_open_idx ON purchase_price_alerts (created_at DESC) WHERE resolved IS NULL;
