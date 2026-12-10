-- Stock history (owner, 2026-12-10: "reassess the calculation of products days left"): one row per product per Yerevan day with the Excel
-- stock and the free stock (Excel - held by orders + back on the shelf) as of the last write of that day. Written at the end of every ERP
-- sync and by the daily job "stock-history" (products/stockHistory.js), rows older than 400 days pruned there. The demand model reads it to
-- leave out-of-stock weeks out of a product's sales history instead of counting them as weeks of no demand (demandModel.js rule 8).
CREATE TABLE IF NOT EXISTS product_stock_days (
  product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  day date NOT NULL,
  stock_qty integer NOT NULL,
  free_qty integer,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, day)
);
CREATE INDEX IF NOT EXISTS product_stock_days_day_idx ON product_stock_days (day);
