# ERP sync JSON contract

Reference for the external Python pipeline (`ceo_agent.py` / `work/sync_field_visits.py`
on the sync PC) that pushes data into this app. Written directly from the
parsing code in `server/src/erp/routes/erpSync.js` -- if this doc and that file
ever disagree, the code wins; update this doc to match it, not the other way
around.

Both endpoints require the header `X-Sync-Key: <ERP_SYNC_KEY>` (the shared
secret, set as an env var on this app's server -- not a user's login token).

## POST /api/erp-sync

The main extract sync. `customers` is the only required field; everything
else is an independent optional array -- omitting a key entirely leaves that
table untouched by this call (its data stays whatever the last sync with
that key present left it). Sending an *empty* array `[]` for a key that was
previously present, on the other hand, DOES wipe that table -- these are all
TRUNCATE-and-replace-whole tables, not merged row by row (except `products`,
which is upsert-only and never truncated).

```jsonc
{
  "customers": [
    {
      "erp_customer_id": "12345",       // required -- entry skipped without it
      "customer_name": "...",
      "assigned_sales_rep": "SM YVN",    // free-text rep/channel name
      "debt_amd": 150000,
      "balance0_amd": 90000, // from the Debits sheet's own "Balance0" column -- the customer's opening balance, carried forward from before erp_cashflow_lines' own history began. Needed so debt-as-of-a-past-date can be computed as balance0_amd + SUM(order_lines.revenue_amd <= D) - SUM(cashflow_lines.amount_amd <= D); omit/null if not sent (treated as 0)
      "last_payment_date": "2026-08-20", // YYYY-MM-DD
      "days_since_payment": 12,
      "aging_bucket": "0-30",
      "recent_orders": [ /* up to 10 kept */ ],
      "region": "Yerevan",               // only backfills customers.region where still unset
      "subregion": "Kentron",
      "tin": "12345678",                 // optional; Customers-sheet TIN (8 digits). Fills customers.tin only where empty
      "legal_name": "Example LLC",       // optional; Customers-sheet Legal Name. Fills customers.legal_name only where empty
      "legal_address": "1 Example St, Yerevan" // optional; Customers-sheet Address. Fills customers.legal_address only where empty
    }
  ],

  // Optional. TIN / legal name / address for EVERY workbook customer (customers[] above is narrowed to
  // current debt / recent orders). Fills customers.tin / legal_name / legal_address only where empty;
  // never creates erp_customer_data rows. Omitted = nothing filled from this list.
  "customer_legal": [
    { "erp_customer_id": "10001", "tin": "12345678", "legal_name": "Example LLC", "legal_address": "1 Example St, Yerevan" }
  ],

  "order_lines": [
    {
      "erp_customer_id": "12345", "order_id": "ORD-1", "date": "2026-09-01", // all three required
      "product_id": "P1", "brand": "Castrol", "product": "...", "size_l": "4",
      "qty": 4, "unit_price_amd": 12000, "revenue_amd": 48000,
      "discount_amd": 2000, // from the Orders sheet's own per-product "Discount" column; omit/null if none. Stored and shown as-is, not netted into revenue_amd.
      "sales_rep": "SM YVN" // optional: the line's selling channel (Orders "Sales_Rep"); the Products & liters report filters by it, falling back to the customer's channel when absent.
    }
  ],

  // Full all-time "Oil order" Cashflow history per customer, signed
  // (positive = payment received, negative = refund paid back out --
  // NOT filtered to amount > 0). Pairs with order_lines and each
  // customer's own balance0_amd (above) so this app can compute a
  // customer's debt as of any past date D itself, as a running balance:
  // balance0_amd + SUM(order_lines.revenue_amd WHERE date <= D) -
  // SUM(cashflow_lines.amount_amd WHERE date <= D).
  "cashflow_lines": [
    {
      "erp_customer_id": "12345", "date": "2026-09-01", // both required
      "amount_amd": 48000
    }
  ],

  "sales_performance": [
    {
      "rep_name": "SM YVN",              // required -- matches sales_channels.code
      "monthly": [
        { "month": "2026-09-01", "sales_amd": 5000000, "collected_amd": 4800000, "budget_amd": 6000000 }
      ]
    }
  ],

  "products": [
    {
      "erp_product_id": "P1", "name": "...", "unit_price_amd": 12000, // all three required
      "brand": "Castrol", "unit": "L", "family": "...",
      "bronze_price_amd": 12000, "silver_price_amd": 11500, "gold_price_amd": 11000,
      "stock_qty": 240,
      "landing_cost_amd": 9500, // the workbook's own "Landing Cost" (kept as landing_workbook_amd: the fallback and the reference); omit/null if not sent
      // Since 1.370.0, all optional (an older bot sends none): the app calculates landing_cost_amd itself from the pack data
      // (server/src/products/landingCalc.js; since 1.375.0 the bot takes bronze/silver/gold/retail from the Products sheet and Retail from Excel is on; USD rate and, since 1.374.0, freight / customs / excise / ecology / VAT / clearance rates from the company cost model, Settings > Finance > Cost model since 1.674.0) and keeps the workbook's value when pack data is missing or
      // the result is more than 20% away from it. retail_price_amd is stored as erp_retail_price_amd and copied into the app's
      // retail price only while Settings -> "Retail price from Excel" is on.
      "pack_cost_usd": 87.56, "items_per_pack": 4, "pack_netto_kg": 13.48, "size_l": 4, "retail_price_amd": 44000,
      "net_cost_amd": 8700 // optional, still stored but UNUSED since 1.686.0 (plan step C5: the app computes the net cost from the landing cost and the company cost model and reads this column nowhere; it is dropped in plan step E2, then the field can stop being sent). A sent value only ever overwrites a product nothing has manually corrected since its last sync, and a sync that omits this field never clears an existing one
    }
  ],

  // Backs the "Brand volume" report (server/src/reports/routes/reports.js
  // GET /reports/brand-volume) and Team Performance's own actuals.
  // THIS KEY MUST BE PRESENT for that report to ever show anything -- if
  // it's omitted from every sync call, perf_actuals_brand_monthly is never
  // written and the report stays permanently empty.
  "brand_volume": [
    {
      "channel_code": "SM YVN",    // required -- matches sales_channels.code
      "month": "2026-09-01",       // required -- first-of-month date
      "brand": "castrol",          // required
      "liters": 320.5
    }
  ]
}
```

Response: `{ synced, order_lines_synced, cashflow_lines_synced, sales_performance_synced, products_synced, brand_volume_synced }`
-- each `*_synced` count is `undefined` (not `0`) when that key was omitted
from the request, so the pipeline can tell "I sent an empty batch" apart
from "I didn't send this at all". **If `brand_volume_synced` keeps coming
back `undefined`, the `brand_volume` key isn't being sent.**

## POST /api/erp-sync/daily-report

Separate, standalone endpoint on its own daily schedule -- the CEO Telegram
bot's sales/collections/balance summary, pushed here once per
`(period, report_date)` so it's also browsable in-app
(`GET /reports/daily-management?period=...`). Upserted by `(period,
report_date)`: a same-day re-push of the same period replaces, never
duplicates.

`period` is optional in the request and defaults to `"daily"` -- pass
`"weekly"`, `"monthly"`, `"quarterly"`, or `"annual"` to push that period's
own snapshot instead (e.g. `build_ceo_report.py`'s `operational_reports`
already computes all five; loop over them and call this endpoint once per
period). Only a `period: "daily"` push queues a `sync_reports_ready` push
notification -- the other periods land at the same time and would just be
a duplicate ping. That notification is debounced (see `erpSync.js`'s
`queueSyncNotification`): it's held for a short quiet period and combined
with whatever else this sync run also triggers (e.g. `POST /reports`
calls below), so a full sync run lands as one push, not one per call.

**If this endpoint is never called at all, the "Daily management report"
page has nothing to show -- it isn't derived from the other synced tables,
only from what's pushed here.**

```jsonc
{
  "report_date": "2026-09-08",   // required, YYYY-MM-DD
  "period": "daily",             // optional, default "daily" -- one of daily/weekly/monthly/quarterly/annual

  "sales": {
    "ytd_amd": 0, "ytd_liters": 0, "ytd_orders": 0,
    "mtd_amd": 0, "mtd_liters": 0, "mtd_orders": 0,
    "wtd_amd": 0, "wtd_liters": 0, "wtd_orders": 0,
    "day_amd": 0, "day_liters": 0, "day_orders": 0,
    "change_amd": 0, "change_liters": 0,       // vs. previous comparable period; omit/null if N/A
    "margin_amd": 0, "margin_pct": 0,
    "by_channel": [ { "channel_code": "SM YVN", "amd": 0, "liters": 0, "orders": 0 } ]
  },

  "payments": {
    "ytd_amd": 0, "ytd_customers": 0,
    "mtd_amd": 0, "mtd_customers": 0,
    "wtd_amd": 0, "wtd_customers": 0,
    "day_amd": 0, "day_customers": 0,
    "by_channel": [ { "channel_code": "SM YVN", "amd": 0, "customers": 0 } ]
  },

  "balance": {
    "amd": 0, "usd": 0,
    "total_amd": 0, "total_usd": 0,
    "cash_amd": 0, "cash_usd": 0,
    "noncash_amd": 0, "noncash_usd": 0,
    "with_managers_amd": 0,
    "with_managers_by_manager": [ { "manager_name": "...", "amd": 0 } ],
    "credit_line_usd": 0,
    "receivables_total_amd": 0, "receivables_net_amd": 0,
    "warehouse_value_amd": 0, "warehouse_liters": 0,
    "prev_report_date": "2026-09-07",  // optional, for the "change since" line
    "change_total_amd": 0, "change_overdue_amd": 0
  }
}
```

`sales`, `payments`, and `balance` objects are all required (can't be
omitted), but every individual field inside them is optional -- anything
missing or non-numeric is stored as `NULL` and the report shows "—" for it
rather than erroring. `report_date` is the only hard requirement.

Response: `{ synced: true, report_date, period }`.

## POST /api/erp-sync/reports

Pushes a generated report *file* (Sales Director workbook, debt/receivables
Excel, CEO management workbook) exactly as the Python pipeline already
builds it -- not re-parsed into structured columns, just stored and made
downloadable in-app (`GET /reports/documents`, `GET
/reports/documents/:id/download`). This is deliberate: those workbooks are
rich, multi-sheet files (dashboards, charts, full inventory, price lists)
that would be a large, drift-prone effort to re-derive as native app
screens, so the app just serves the real file back.

`multipart/form-data`, not JSON (same `X-Sync-Key` header auth as every
other endpoint on this router):

| Field | Required | Notes |
| --- | --- | --- |
| `report_type` | yes | one of `sales_director`, `debt_receivables`, `ceo_management` |
| `report_date` | yes | `YYYY-MM-DD` |
| `file` | yes | the workbook itself, as a file part |

Upserted by `(report_type, report_date)`: a same-day re-push replaces, never
duplicates. Queues a `sync_reports_ready` push notification to every
admin/ceo/sales_director/accountant user -- debounced the same way as
`POST /daily-report` above, so calling this 3 times in a row (one per
report type) for the same sync run still lands as one combined push.

Response: `{ synced: true, report_type, report_date }`.

## Quick way to tell which side the problem is on

- `GET /api/reports/customer-debt` and `sales-budget` have data (fed by
  `customers` / `sales_performance`, sent on every regular sync) but
  `brand-volume` / `daily-management` are empty → the pipeline isn't sending
  `brand_volume` and isn't calling `/daily-report` yet. This is the pipeline
  side, not an app bug.
- A sync call is being made (check `*_synced` counts in the main sync's
  response, or a 200 from `/daily-report`) but the report still shows no
  data in-app → that's an app bug, worth a fresh report with the actual
  response body from the sync call.

## When a sync does not arrive or is only partly applied (1.396.0, migration 144)
* The steps that only *derive* app state from the rows just stored (orders that Excel already shows become Delivered, returns recorded in Excel, payments auto-approved) run inside a savepoint: if one of them fails it is skipped, the sync still commits, the response carries `warnings: [...]` and the failure is logged.
* Every failed call of `POST /api/erp-sync` and `POST /api/erp-sync/cashflow-ledger`, and every sync that had to skip a step, is written to `erp_sync_attempts` (kept 30 days) and sent as ONE notification (bell + push) to admin, CEO and operations director (the same error is announced at most once per 6 hours). Admin / CEO / operations director can read the latest ones, with the real error text, at `GET /api/erp-sync/attempts`.
* Before this, a rejected sync left no trace on the app side: only the bot's own journal (`sudo journalctl -u castrol-ceo-bot -n 100 --no-pager | grep -i "field visits"`) knew.

## The "big drop" guard (1.611.0, migration 230; improvement plan 0.5)
An empty or half-saved workbook used to wipe every debt (and with it every credit-limit check) until the next good file. Now, BEFORE anything is changed:
- `POST /api/erp-sync` compares its counts with the last good sync (`erp_sync_runs.counts`, newest run that carried each count): `customers`, `customers_with_debt` (debt > 0), `order_lines`, `cashflow_lines`, `products`. A list the bot did not send is not compared.
- `POST /api/erp-sync/cashflow-ledger` compares its usable rows with the Excel-origin rows in the app now (`ledger_rows`). The in-app workbook upload (Cashflow screen, a person chooses the file and sees the result) is not guarded.
- Rule: refused when a count falls by **more than 20 %** and the previous count was **more than 50** (`erp/erpSyncGuard.js` `MAX_DROP`, `MIN_PREVIOUS`).
- Refused = **HTTP 422** `{ error: "Big drop against the last good sync, nothing was changed: customers: 412 → 0 (−100%), ...", code: "sync_drop_refused", drops: [{ key, before, now, drop_pct }] }`. Nothing is written. The bot treats it like any non-2xx (failure in its journal). The app records a failed attempt (`erp_sync_attempts`, bell + push to admin / CEO / operations director), remembers the refusal per kind of sync (`app_settings.erp_sync_refusals`, shown in System health > Excel sync until a good sync of the same kind lands; a refusal of one kind never hides the other's) and sends one message to the Telegram alert chats (`TELEGRAM_NOTIFY_CHAT_IDS`, once per reason per 6 hours).
- A real change gets through either way:
  - the bot sends `"force": true` in the body (both endpoints), or
  - admin / CEO tap **"Accept the next sync"** on the System health card (`POST /api/erp-sync/accept-drop`, same right as the pause switch): within the next **2 hours** ONE main sync and ONE Cashflow push (the same file) go through even with a big drop; then it is used up and a second bad file is refused again. Then "Sync now" or the next file.
  - Every big drop let through is recorded as a warning attempt (`erp_sync_attempts`, "Big drop let through (the bot's force flag / accepted by <name>): ...").
- `GET /api/erp-sync/status` now also returns `guard: { refusals: [{ endpoint, at, reason, accepted }], refused_open, accept_until, accept_used, accept_by_name }`. A refusal stays open until a good sync of the SAME kind lands (main sync: `erp_sync_runs`; Cashflow push: the bot's `cash_syncs` row); `accepted` = the admin's accept is still unused for that kind (else the card offers the button again).

## Excel sync switches: data the app no longer takes from Excel (1.671.0, migration 251)
Admin / CEO decide per kind of data whether the sync writes it (Settings > Integrations > Excel sync; rules in `server/src/erp/excelSwitches.js`,
API `GET /api/settings/excel-sync`, `PUT /api/settings/excel-sync/:key` `{ on, confirm_risk? }`). Every switch is ON after the deploy, so nothing
changes until one is turned off. The bot needs no change and never gets an error because of a switch:
- `POST /api/erp-sync` still answers 200. The response has `skipped: [keys]` = the switches that are off (always an array, `[]` when all are on).
  A skipped block is simply not written: `customer_debt` (`erp_customer_data`; `erp_customer_first_seen` is still written), `sales_lines`
  (`erp_order_lines` + auto "Delivered" / returns matching), `customer_payments` (`erp_cashflow_lines` + auto-approval), `sales_results`
  (`sales_performance`), `brand_volume` (`perf_actuals_brand_monthly`), and the product / customer fields `product_identity`, `product_prices`,
  `product_retail`, `product_active`, `product_codes`, `product_pack`, `product_stock`, `customer_tier`, `customer_region_legal`. The `*_synced`
  counts say what the run WROTE: `synced`, `order_lines_synced`, `cashflow_lines_synced`, `sales_performance_synced` and `brand_volume_synced`
  are `0` for a block whose switch is off (still absent for a block the payload did not send; `products_synced` is always the payload's
  count, the product switches work field by field). The bot only logs these numbers.
- A product the run CREATES takes all of Excel's values, also the HC code, SKU and pack data while `product_codes` / `product_pack` are off
  (only the rows created by that run; an existing product keeps the app's values, empty ones too).
- `product_active` off: a product the app already has keeps receiving Excel's names and prices even when Excel marks it inactive (with the
  switch on such a row is left out of the upsert, as before); an Excel-inactive product the app does not have is still not created.
- **The linked books.** `customer_debt`, `sales_lines`, `customer_payments`, `cash_ledger` and `product_stock` are calculated from each other
  (`money/liveDebt.js`, `orders/appStock.js`), so they are one decision: `PUT` on any of the five sets all five, in one transaction, with one
  log row per key and one Telegram notice. Turning them off needs `confirm_risk: true`. `GET` returns `linked: [the five keys]` on those rows;
  the `PUT` answer has `keys` = every switch it set. While they are off, debt and stock continue from the app's own orders and payments only.
- Turning `product_stock` on (with the other four) also sets `products.synced_at` to the time of the last sync that carried products, for
  every active product that has a stored Excel quantity: `appStock.js` reads `synced_at` as the moment of the Excel stock.
- Excel's own values are still stored on every sync in the side columns (`products.erp_name` ... `erp_size_l`, `customers.erp_tier`, next to the
  older `erp_*_price_amd`), so the screen counts where app and Excel differ and turning a switch on applies Excel's values at once.
  They say what the LAST upload said: a product that is not in the upload loses `erp_stock_qty` and `erp_active` (a product that left the
  workbook is never re-activated by turning `product_active` on); a customer in the upload with a blank or unknown tier gets `erp_tier`
  NULL, and so does a customer whose `erp_customer_id` is changed or removed in the app (trigger `customers_clear_erp_tier_on_relink`,
  migration 251). The three steps that store them are optional steps: a failure is a warning of the run, never a failed sync.
- The switches are read once per run; a failure to read them is recorded as a failed attempt (System health), like any other sync failure.
- The big-drop guard does not compare or record a count whose table was skipped (`customers`, `customers_with_debt`, `order_lines`,
  `cashflow_lines` are `null` in `erp_sync_runs.counts` for that run). After a switch is turned back on, the next sync is compared with the last
  sync that really wrote that table.
- `POST /api/erp-sync/cashflow-ledger` (`cash_ledger`), `POST /api/erp-sync/purchases` (`purchases`) and `POST /api/erp-sync/daily-report`
  (`daily_report`) answer **200** `{ "ok": true, "skipped": true, "reason": "switched_off" }` while their switch is off and change nothing (no
  failed attempt, no alarm). The pause (423) and the sync key (401) are still checked first. While `cash_ledger` is off an older big-drop
  refusal of the Cashflow push is not shown as open (`GET /api/erp-sync/status` -> `guard.switched_off: ["/api/erp-sync/cashflow-ledger"]`;
  the card shows "Switched off"): no push can close it. Switched on again, an unanswered refusal is shown again.
- The uploads by hand of the same data (`POST /api/cashflow/import`, `POST /api/purchases/import-excel`) answer **409**
  `{ error, code: "excel_switch_off", key }`; the app shows the reason in the user's language.
- The hourly "sync went quiet" alarm (`erpSyncMonitor.js`) does not check a table whose switch is off.

## Differences per switch and "take Excel's value" (1.673.0; plan step A3, migration 252)
Rules in `server/src/erp/excelDifferences.js`; admin / CEO only (the guard of the switches). Nothing changes for the bot or the sync.
- `GET /api/settings/excel-sync/:key/differences?limit&offset` (limit 1-200, default 200): `{ total, items: [{ id, label, fields: [{ field,
  app, excel }] }] }` for the eight comparable switches (`product_identity`, `product_prices`, `product_retail`, `product_active`,
  `product_codes`, `product_pack`, `product_stock`, `customer_tier`); any other key is 404 `not_comparable`. `total` is the switch's own
  "N differ" count: list, count, take and turning the switch on read ONE condition per switch (`PRODUCT_RULES` / `TIER_DIFFERS` in
  `excelSwitches.js`, `tierPriceDifferences`, `retailDifferences`). A field is listed only when it differs AND turning the switch on would
  change it (name / brand / unit of a product edited by hand are the app's; a competitor's tier is never listed). Order: label, then id.
- `POST /api/settings/excel-sync/:key/take-excel` `{ ids: [1..200 whole numbers] }` (400 `bad_ids` otherwise) applies Excel's stored values
  to those records only (product ids; customer ids for `customer_tier`), in one transaction, with the side effects of turning the switch on:
  tier prices and retail price go to the price history under the person, pack data recalculates the landing cost, a tier change writes
  `customer_level_audit` ("Tier from ERP workbook (taken on the differences screen)"). It works with the switch on or off and never changes
  it. An id that does not differ (any more) is left alone: `{ changed: 0 }`, no error. Answer `{ key, changed, ids }`. Products changed are
  mirrored to the website like after a switch change.
- `product_stock` is view-only: take is 409 `stock_take_not_allowed`. Stock, debt, sales lines, payments and the Cashflow sheet are linked
  books and `products.synced_at` dates the whole Excel stock, so the stock follows Excel only as a whole (its switch).
- Trace: `excel_take_log` (`key`, `record_ids`, `changes`, `taken_by`, `taken_at`), one row per take that changed something. `changes` =
  `[{ id, fields: [{ field, from, to }] }]`: per record the app's value before and Excel's value taken, read in the take's own transaction
  with the records locked. It is the only trail of a base price (no price history has it). A retail price taken for a product that had
  none of its own also gets its first price-history line (old value empty). The switches' own log (`excel_sync_switch_log`) is not
  written: a take is not an on / off change.
- The two price switches change exactly their list too: turning `product_retail` on, and a take, apply Excel's retail price to the listed
  products only (active, linked to Excel, the price on screen = retail or, without one, the standard price, is not Excel's). Before 1.673.0
  turning it on also wrote inactive products and products whose standard price already was Excel's, which the count did not show. The
  sync's own retail step is unchanged (every product of the upload whose stored retail price is not Excel's). Both price lists now name
  only products linked to Excel (`erp_product_id`), as the apply always required.
- The website mirror after a switch change or a take is one push at a time with one trailing run (`server/src/erp/platformMirror.js`):
  many takes in a row never overlap, and the last push starts after the last change.

## The "from Excel" lock on edit forms and writers (1.672.0; plan step A2)
While a switch is on, the fields the next sync would overwrite cannot be changed in the app. ONE rule, `excelLockedFields(kind, row, switches)`
in `server/src/erp/excelSwitches.js`; a field is locked exactly when the sync writes it:
- only for a record linked to Excel (`products.erp_product_id`, `customers.erp_customer_id`); a product or customer made in the app is never locked;
- only for a record that was in the LAST upload: every sync that carries products clears ALL `erp_*` side columns (name, brand, unit,
  family, codes, stock, status, the four prices, retail, pack data) of the linked products it does not name, and every sync that carries
  customers clears `customers.erp_tier` of the linked customers it does not name (`storeExcelProductValues`, `storeExcelCustomerTiers`).
  A record that left the workbook is therefore not locked, is no "difference" and gets nothing applied when a switch is turned on;
- `product_identity`: `family`. `name`, `brand`, `unit` are NOT locked: a hand edit of those sticks (`manually_edited_at`; `POST /api/products/:id/resync` undoes it);
- `product_prices`: `unit_price_amd`, `bronze_price_amd`, `silver_price_amd`, `gold_price_amd`; `product_retail`: `retail_price_amd`;
  `product_active`: `active`; `product_codes`: `hc_code`, `sku`; `product_stock`: `stock_qty`; `customer_tier`: `customer_tier`. Each of
  these only while Excel holds a value for it (its `erp_*` side column is not empty: a blank Excel cell never overwrites the app's value,
  so that field stays editable);
- `product_pack`: `pack_cost_usd`, `items_per_pack`, `pack_netto_kg`, `size_l`, all four together while Excel holds ANY pack value for
  the product (`erp_pack_cost_usd`, `erp_items_per_pack`, `erp_pack_netto_kg`, `erp_size_l`): the sync writes the four as the workbook
  has them, blank cells too. An upload without pack data (an older bot) stores none, so nothing is locked;
- a competitor's tier is never locked, and marking a linked customer as `competitor` is always allowed (the sync never touches a competitor,
  and turning `customer_tier` on does not flip one back);
- a customer is judged by its Excel link AFTER the request: a request that unlinks it (or links it to another Excel customer) may change the tier too.

The list goes to the forms as `excel_locked: ["family", ...]` on `GET /api/products/:id` (for the roles that may edit products),
`GET /api/products/all`, the answer of `PATCH /api/products/:id`, and `GET /api/customers/:id`. The forms disable those fields (lock +
"from Excel", `client/public/js/excelLock.js`) and leave them out of the save.

Every writer refuses a CHANGE of a locked field with **409** `{ error, code: "excel_locked", fields: [...] }` and saves nothing of that
request; a locked field sent with its current value is no change (an older app sends whole forms; AMD prices are compared as whole AMD)
and is not written again:
- `PATCH /api/products/:id`, `DELETE /api/products/:id` (deactivate = `active`), `PATCH /api/customers/:id`;
- `POST /api/edit-requests` (a rep's request, a reviewer's own change);
- `PATCH /api/edit-requests/:id` `approve` of a request made before the switch was turned on: when the locked field is the ONLY change,
  409 (it stays pending and can be rejected); otherwise the locked fields are LEFT OUT, the rest is applied, the answer carries
  `excel_left_out: [...]` (the approver sees it) and the request's `note` gets "Not applied, comes from Excel: ...";
- `POST /api/purchases/price-alerts/:id/apply` (the suggested Silver price; "keep" still works).

The writers of many products at once leave the locked products out and say so, so a mixed list still saves the rest:
- `POST /api/products/bulk-price-update`: `excel_locked` = products left out (preview and apply); 409 `excel_locked` when every chosen product is locked;
- `POST /api/products/hc-codes`: `excel_locked_skus`;
- `POST /api/products/import/preview|apply` (price-list workbook): `excelLocked: [{ rowNumber, productId, name, fields }]`, rows that are
  not applied at all; the apply answer carries the same list and `excelLockedCount`, and the screen shows the count and the names after
  applying. The import writes only the prices a row really changes, each column on its own, and never a locked one: a locked price the
  file has rounded (6364 for Excel's 6363.6364) is unchanged, not rewritten.

A locked price that is no change is never written by any writer: the purchase price alert whose suggestion is Excel's Silver price
rounded is marked applied and the price stays exactly Excel's.

The Excel sync itself and "take Excel's" (turning a switch on) are not locked.

## Dollar rows without a rate in the Cashflow sheet (1.611.0, migration 230; improvement plan 0.9)
A USD row with neither `amount_amd` nor `currency_rate` used to count as 0 AMD, silently. Now it takes the rate of the nearest dollar row by date in the same sheet (a typed rate, or AMD / USD when both are there and within half / double of the typed rates, so one typo does not spread), else the newest typed rate the app knows (the same one a manual entry uses). The AMD amount is whole AMD and the row is marked `cash_entries.fx_estimated = true` (an estimated rate is never used as "the app's newest rate"). With no rate anywhere it is kept at 0 AMD with `cash_entries.fx_missing = true`. The push result carries `usd_rate_filled` and `usd_no_rate`; `cash_syncs` stores both; the Cashflow screen shows a red line with the count and the Excel row numbers (`GET /api/cashflow/meta` -> `no_rate: { n, excel_rows }`).

## Sync status and the admin's "Sync now" (1.402.0, migration 147)
- `POST /api/erp-sync` accepts an optional `meta` object: `{ workbook_modified_at, workbook_name, request_id }` (the bot sends when it received the Excel file it uses). After a successful sync a row goes to `erp_sync_runs` (counts, skipped steps, file date). An older bot without `meta` still works; the app then shows "file date unknown".
- `GET /api/erp-sync/status` (admin / CEO / operations director): last successful run, last failure (only when newer than the last success), sync age and Excel-file age in hours, `sync_stale` / `workbook_stale` (limit = `ERP_STALE_AFTER_HOURS`, 72), and the latest "Sync now" request. The app shows it on the admin Home (one line, red when something needs attention) and in Administration > System health (card with the button).
- `POST /api/erp-sync/request` (same roles): asks the bot to push the workbook it holds again. One open request at a time (10 minutes); a second tap returns the same request.
- Bot side, with the sync key: `GET /api/erp-sync/requests/pending` -> `{ request_id }` (marks it picked up, once) and `POST /api/erp-sync/requests/:id/result` `{ ok, message }`. A failed result also becomes a failed attempt (notification to admins). The bot checks about every 30 seconds between Telegram polls (`sync_field_visits.poll_sync_request`). "Sync now" cannot fetch a NEWER Excel file: that arrives only when it is posted in the Telegram group (chat ID must be in `telegram.allowed_chat_ids` and `upload_chat_ids` of the bot's config.json).
- Lesson (2026-10-24): renaming the Telegram group gave it a NEW chat ID; the bot logged "Ignored unauthorized Telegram chat ID" and silently dropped every workbook for days. The file date on the Home line is what makes that visible.


## Group messages written by the app (2026-11-23)

A confirmed order's details go to the accounting Telegram group at once, so the accountants know what to put in the waybill or invoice
(`server/src/orders/orderGroupPost.js`, table `group_posts`, migration 222; switch `app_settings.order_confirm_telegram`, ON by default).
The app decides and writes the text; the bot only carries it.

What the app says (it compares the order as it is now with what the group was last told, from the routes at once and from the job
`order-group-posts` every minute):

| The order | The group so far | Message (`kind`) |
|---|---|---|
| confirmed (or already packed / delivered) | nothing | the details (`order_confirmed`) |
| the same, but lines, prices, payment method or "test" changed | other details | the details again, marked changed (`order_confirmed`) |
| confirmed again after "do not issue yet" | "do not issue yet" | the details, marked "confirmed again" or "changed" (whatever the switch says) |
| back to submitted, or a draft after a stock issue | its details | "do not issue yet" (`order_unconfirmed`) |
| cancelled or deleted | its details, or "do not issue yet" | "cancelled, do not issue" (`order_cancelled`) |

Messages the bot has not taken yet are replaced by what the order needs now (a quick move back and re-confirm sends nothing; a correction
back to what the group has sends nothing). A message nobody could post (10 failed tries, older than 3 days) counts as never seen. "Changed"
compares only what the order holds (lines, money, document, test): editing the customer or a product later sends nothing. Only orders
confirmed since the switch was last turned on are announced. Switched off: nothing new is announced, but an order the group already has is
still corrected, taken back or re-confirmed.

- `GET /api/erp-sync/group-posts/pending` -> `{ posts: [{ id, kind, text }] }`, oldest first, at most 10. Taking a message claims it: it
  is not offered again for 10 minutes, so two bot processes do not post it twice. Never offered: posted, failed 10 times, older than 3 days.
- `POST /api/erp-sync/group-posts/:id/posted` `{ ok, error }` -> posted, or one more failed try (offered again at the next poll). Its own
  rate limit (120 per minute), so a burst of reports never runs into the polling one.

Both need the sync key and use the polling rate limit (60 per minute), as do the cash-sheet and money-board routes since this change:
on the Excel push's limit (20 per 15 minutes) the bot's 30-second polling used the budget up and delayed posts and the sync itself.
The bot (`work/sync_field_visits.py` `post_group_messages`) asks about every 30 s together with the cash sheets and posts to the same
group (`telegram.cash_sheet_chat_ids`, else `upload_chat_ids`). A message is sent at least once: if the bot dies between sending and
reporting, it is sent again. An older bot without it: the messages wait. A new kind of message needs no bot change.
