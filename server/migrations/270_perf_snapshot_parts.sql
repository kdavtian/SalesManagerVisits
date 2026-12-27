-- Plan step X5a (docs/data-simplification-plan.md, Phase X; owner decisions 2026-12-27): a month closed while the Excel is stopped
-- freezes its sales on the recorded basis (as pay, server/src/reports/teamActuals.js) and keeps what part came from the Excel's lines
-- (up to its last order day) and what part from the app's recorded orders less returns. NULL = closed from sales_performance (before).
ALTER TABLE perf_plan_closed_snapshot ADD COLUMN IF NOT EXISTS excel_part_amd NUMERIC;
ALTER TABLE perf_plan_closed_snapshot ADD COLUMN IF NOT EXISTS app_part_amd NUMERIC;
-- The directions with numbers that are not in the plan ("Not in this total"), frozen with the close of such a month, so the closed
-- screen never drifts (review of X5a). NULL = closed before X5a, or a month read from sales_performance.
ALTER TABLE perf_plans ADD COLUMN IF NOT EXISTS closed_outside_plan JSONB;
-- Speed (review of X5a): pay's Cashflow "collected" rows find their customer by the trimmed ERP id (money/paySales.js ROW_REP_SQL), as do
-- the "Not in Excel" and live-debt rules; without this every such row read the whole customers table.
CREATE INDEX IF NOT EXISTS customers_erp_trim_idx ON customers (btrim(erp_customer_id));
