-- Plan step X1 (docs/data-simplification-plan.md, Phase X; owner decision 2026-12-24): the Excel uploads stopped for good. The last
-- workbook reached the app on 2026-12-11; from then on the app is the only source of stock, sales and debt.
-- 1. app_settings.excel_stopped_at = the moment of the last Excel the app holds (NULL = Excel still live: everything as before).
--    excel_last_order_day = the newest order day that Excel held then: the Excel's own clock, frozen, so a stray late upload cannot
--    restart the "not in Excel yet" windows. Both set or both empty. Who set it by hand (NULL = this migration or never).
-- 2. Set ONCE here from the data, only when the newest workbook first arrived more than 7 days ago (a fresh or test database has no sync: stays NULL).
--    The stop = the FIRST run of the newest workbook (a "Sync now" re-push of the same old file adds runs; erp/excelStopped.js
--    STOP_MOMENT_SQL); when the newest run has no file date, that run itself; the last order day = the newest Excel order day up to the stop's day.
--    excel_stopped_set_at = when the setting was set (here: the deploy). What was recorded before the stop expires against it, so nothing
--    that had already expired before this release comes back.
-- 3. excel_stop_reviews: the one-off review of the app deliveries of the last two weeks before the stop that Excel had not matched
--    ("already in Excel" / "not in Excel"): append-only, one row per decision (who, when); an order's newest row is its answer.
--    "Already in Excel" sets orders.erp_matched_order_id = 'excel-stop-<order id>' (the flag the stock and debt rules honour); "Not in
--    Excel" clears that mark again (never a link the sync itself made).
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS excel_stopped_at TIMESTAMPTZ;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS excel_last_order_day DATE;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS excel_stopped_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS excel_stopped_set_at TIMESTAMPTZ;
ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_excel_stopped_pair;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_excel_stopped_pair CHECK ((excel_stopped_at IS NULL) = (excel_last_order_day IS NULL));

UPDATE app_settings s
   SET excel_stopped_at = r.stop_at,
       excel_last_order_day = COALESCE((SELECT max(order_date) FROM erp_order_lines WHERE order_date <= (r.stop_at AT TIME ZONE 'Asia/Yerevan')::date),
                                       (r.stop_at AT TIME ZONE 'Asia/Yerevan')::date - 1),
       excel_stopped_set_at = now()
  FROM (SELECT CASE WHEN (SELECT r0.workbook_modified_at FROM erp_sync_runs r0 ORDER BY r0.at DESC, r0.id DESC LIMIT 1) IS NULL
                    THEN (SELECT max(at) FROM erp_sync_runs)
                    ELSE (SELECT min(x.at) FROM erp_sync_runs x WHERE x.workbook_modified_at = (SELECT max(workbook_modified_at) FROM erp_sync_runs)) END AS stop_at) r
 WHERE s.id = 1 AND s.excel_stopped_at IS NULL AND r.stop_at IS NOT NULL AND r.stop_at < now() - interval '7 days';

-- The same review covers the returns decided in that window and never marked booked (order_returns.recorded_at empty) on orders the Excel
-- held: return_id instead of order_id. Their answer lives only here (recorded_at is not touched, so the stock side never moves):
-- "Already in Excel" = the credit is in the Excel's last debt, no longer shown as pending; "Not in Excel" = the live debt takes it off.
CREATE TABLE IF NOT EXISTS excel_stop_reviews (
  id          SERIAL PRIMARY KEY,
  order_id    INTEGER REFERENCES orders(id) ON DELETE CASCADE,
  return_id   INTEGER REFERENCES order_returns(id) ON DELETE CASCADE,
  decision    TEXT NOT NULL CHECK (decision IN ('in_excel', 'not_in_excel')),
  decided_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((order_id IS NULL) <> (return_id IS NULL))
);
CREATE INDEX IF NOT EXISTS excel_stop_reviews_order_idx ON excel_stop_reviews (order_id, id DESC) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS excel_stop_reviews_return_idx ON excel_stop_reviews (return_id, id DESC) WHERE return_id IS NOT NULL;
