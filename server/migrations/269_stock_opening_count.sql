-- Plan step X4 (docs/data-simplification-plan.md, Phase X; owner decisions 2026-12-26): the January stock count sets the stock.
-- 1. app_settings.opening_count_month: the month whose count is the OPENING stock (first day of the month). Only a finished count of
--    that month, and only while the Excel is stopped, can be applied to the stock (admin / CEO / accountant tap "Apply to stock"); every
--    other month stays report-only, as before. Admin / CEO can change it in Settings next to "Excel stopped".
--    Big differences: a product whose count differs from the app's stock by more than stock_recount_pcs pieces OR stock_recount_amd
--    drams (the difference x landing cost) must be counted again on a later day before it can be applied.
-- 2. stock_counts: applied_at / applied_by (the count became the product's stock), stock_before (products.stock_qty just before),
--    recount_required_at (set by a big difference of the opening month, cleared by a count saved on a later day) and the first count
--    kept when a recount replaces it (first_counted_qty / first_counted_at / first_expected_qty).
-- 3. stock_baseline_log: one row per product each time its stock is SET (a count applied, or a hand edit of the product card), with the
--    numbers before and after and the money value of the difference. Append-only.
-- Rules: server/src/orders/stockBaseline.js (apply) and server/src/orders/stockCount.js (recount).
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS opening_count_month DATE NOT NULL DEFAULT '2027-01-01';
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS stock_recount_pcs INTEGER NOT NULL DEFAULT 10;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS stock_recount_amd INTEGER NOT NULL DEFAULT 50000;
ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_opening_count_month_first;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_opening_count_month_first CHECK (extract(day FROM opening_count_month) = 1);
ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_stock_recount_limits;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_stock_recount_limits CHECK (stock_recount_pcs >= 0 AND stock_recount_amd >= 0);

ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ;
ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS applied_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS stock_before INTEGER;
ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS recount_required_at TIMESTAMPTZ;
ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS first_counted_qty INTEGER;
ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS first_counted_at TIMESTAMPTZ;
ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS first_expected_qty INTEGER;
CREATE INDEX IF NOT EXISTS stock_counts_applied_idx ON stock_counts (month) WHERE applied_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS stock_baseline_log (
  id                SERIAL PRIMARY KEY,
  product_id        INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  count_id          INTEGER REFERENCES stock_counts(id) ON DELETE SET NULL,
  source            TEXT NOT NULL CHECK (source IN ('count', 'manual')),
  qty_before        INTEGER,                 -- products.stock_qty just before
  counted_qty       INTEGER,                 -- the new products.stock_qty (the count, or the number typed)
  counted_at        TIMESTAMPTZ,             -- the moment the number is true for (= products.stock_changed_at after)
  app_stock_before  INTEGER,                 -- the app's stock (appStock.js) just before
  app_stock_after   INTEGER,                 -- the app's stock just after
  landing_cost_amd  NUMERIC,
  value_diff_amd    NUMERIC,                 -- (app_stock_after - app_stock_before) x landing cost
  applied_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  applied_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_baseline_log_product_idx ON stock_baseline_log (product_id, applied_at DESC);
