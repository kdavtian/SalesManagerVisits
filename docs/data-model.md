# Data model

PostgreSQL, plain SQL migrations (`server/migrations/*.sql`, applied in
order by `server/src/db/migrate.js`) — no ORM, no schema-definition file
separate from the migrations themselves. 75 migrations, ~50 tables as of
this writing. This doc groups them by domain area with each table's
purpose and key relationships; it is **not** a column-by-column
dictionary — for exact columns/types, read the migration that created (or
last altered) the table, or introspect a running instance:

```sql
\d table_name              -- psql: full column/constraint detail
\dt                          -- list all tables
```

If this doc and the actual schema ever disagree, the schema (and the
migrations that built it) wins — this is a snapshot, not the source of
truth. Regenerate the foreign-key list below with:

```sql
SELECT tc.table_name, kcu.column_name, ccu.table_name AS references
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
JOIN information_schema.constraint_column_usage ccu ON tc.constraint_name = ccu.constraint_name
WHERE tc.constraint_type = 'FOREIGN KEY' ORDER BY 1, 2;
```

## Identity and access

| Table | Purpose |
|---|---|
| `users` | One row per person. `role` (see [roles-permissions.md](roles-permissions.md)), `token_version` (bump invalidates every session), `last_seen_at`/`last_seen_app_version` (heartbeat). |
| `app_settings` | Singleton row: `lockdown_enabled` (emergency kill-switch, see [incident-response.md](incident-response.md)), `calculator_mode_enabled` (the app-disguise feature). |
| `push_subscriptions` | Web Push subscription per device, FK to `users`. |
| `user_locations` | Latest foreground GPS broadcast per user (see `broadcastsLocation` in roles-permissions.md). |
| `client_error_log` | Frontend error reports, FK to `users` (nullable — pre-login errors still get logged). |

## Customers

| Table | Purpose |
|---|---|
| `customers` | The core CRM record: name, location, tier, category, `assigned_manager_id`, `created_by`, optional `erp_customer_id` link. |
| `customer_edit_requests` | Proposed edits from a `sales_manager` awaiting admin review (the approval flow `canDeleteOrEditDirectly`-lacking roles go through). |
| `customer_level_audit` | History of tier/category changes. |
| `route_distribution` | Suggested region→channel/manager assignment used when creating a customer. |

## Check-ins

| Table | Purpose |
|---|---|
| `checkins` | GPS-verified visit record: `customer_id`, `user_id`, distance from customer, photo/note. |
| `checkin_photos` | One or more photos per check-in. |

## Orders

| Table | Purpose |
|---|---|
| `orders` | The order record: `customer_id`, `user_id`, `status` (state machine — see [offline-sync.md](offline-sync.md) and `server/migrations/051_warehouse_delivery_v3.sql`), `approval_status` (discount review), optional `checkin_id` link. |
| `order_items` | Line items, FK to `orders` and `products`. |
| `order_status_history` | Immutable audit trail (`BEFORE UPDATE` trigger rejects modification — migration `071`) of every status transition. |
| `daily_order_seq` | Sequence backing human-readable order codes. |

## Products and pricing

| Table | Purpose |
|---|---|
| `products` | Catalog: name, unit, standard/retail price, brand, active flag. |
| `product_price_history` | Every price change, who made it. |
| `product_promos` | Time-bounded special prices. |
| `company_profile` | Branding/contact info shown on generated pricelists. |

## Payments and cash custody

| Table | Purpose |
|---|---|
| `payments` | A collected payment: `customer_id`, `sales_manager_id`, `amount_amd`, `status` (`pending`/`approved`/`rejected`), `current_holder_id`, `pending_handoff_id`. |
| `payment_status_history` | Immutable audit trail, same trigger pattern as `order_status_history`. |
| `cash_handoffs` | One hop in the custody chain: `from_user_id`, `to_user_id`, `submitted_by`, `confirmed_by`/`rejected_by`. See [roles-permissions.md](roles-permissions.md)'s custody-chain table for who can hand off to whom. |
| `cash_handoff_items` | Which payments are bundled into a given handoff. |
| `cash_expenses` | Standalone cash-expense records (not tied to a customer payment). |

## Warehouse and delivery

| Table | Purpose |
|---|---|
| `delivery_routes` | A planned route: `driver_id`, `created_by`. |
| `route_stops` | Ordered stops on a route, FK to `orders`. |
| `pod_records` | Proof-of-delivery: signature, FK to `orders`, `payments`, `driver_id`. |

## ERP-sourced data (see [erp-integration.md](erp-integration.md))

Truncate-and-replace on every sync — treat these as a mirror of the ERP
export, not app-owned data.

| Table | Purpose |
|---|---|
| `erp_customer_data` | Debt balance and other ERP-side customer facts. |
| `erp_customer_first_seen` | First-seen tracking for new-customer detection. |
| `erp_order_lines` | Invoiced order line items — backs the Sales screen. |
| `erp_daily_report` | The CEO's daily summary numbers. |
| `generated_reports` | Pre-generated report files pushed from the ERP bot, stored as-is. |
| `report_access` | Who's viewed which generated report. |
| `excel_sync_switch_log` | Who turned which Excel sync switch on or off (`key`, `value`, `changed_by`, `changed_at`, `applied_count` = records Excel changed when it was turned on). Migration 251. |
| `excel_take_log` | Who took Excel's stored value for which single records on the differences screen of a switch (`key`, `record_ids` = product ids, or customer ids for `customer_tier`, `changes` = per record each field's value before and after, `taken_by`, `taken_at`). Migration 252. |

### Company cost model (migration 253, `server/src/products/costModelStore.js`, plan step B1)

`app_settings.cost_model` (JSONB) is the ONE place the cost rates live: USD rate, customs / excise / ecology / import VAT / clearance,
freight per brand (real and legal), commissions per channel, overhead items, taxes and the method. It holds only the values that differ
from the built-in ones (`COST_RATES_DEFAULT` / `DEFAULT_COST_ITEMS` in `client/public/js/costModel.js`, the single definition the server
imports), so a value nobody changed keeps following the built-in one. `app_settings.cost_model_version` counts the saves (a save sent
with an older version gets 409 `cost_model_changed`). Only `setCostModel()` writes it: one transaction that validates every value
against the allowed range, writes one `cost_model_log` row per changed value, recalculates the stored landing costs
(`products.landing_cost_amd`) when the USD rate or a landing rate changed, and clears the 30-second read cache. Readers
(`getCostModel()`): the landing calculation, the shown net cost, the discount check, the campaign below-cost check, the special-price
review and the calculator on every device. Phones keep no rates: what a person types in the calculator is a trial value in memory only.

| Table | Purpose |
|---|---|
| `cost_model_log` | One row per changed value of the company cost model: `key` (a rate name, `vatMode`, or `items.<id>`), `old_value`, `new_value` (JSONB), `changed_by`, `changed_at`, `source` (`cost_model` = the Cost model screen, `settings` = the old Settings fields, `migration_vat` = the one row migration 253 may write; since 1.678.0 `ledger` / `ledger_confirmed` = measured from the cash ledger, `freeze` / `hand_edit` on `freeze.<id>` rows), `version`, `note` (a sentence: the migration's row, and the months a ledger row measured). |

`app_settings.landing_usd_rate` and `landing_cost_rates` (the source before 1.674.0) are seeded into `cost_model` by migration 253 and
still written as a copy by `setCostModel()`, so the previous release keeps working after a rollback; nothing reads them (Phase E removes them).
The seed stores exactly what the old code read (the 14 landing rates only, `Number(value)` when finite: so a JSON `null`, `""` or `false`
is 0, a number written as text is that number, anything else and a column that is not an object fall back to the built-in value), so
no landing cost changes on deploy.

**The one number that can change on deploy.** Net cost (discount checks, the shown net value) used the code's 20 % VAT even when the
old landing settings held another VAT %. With one stored VAT % both use it. When the old `landing_cost_rates.vat` is not 20, migration
253 says so: a `NOTICE` line in the `npm run migrate` output ("VAT x from the old landing settings now also applies to net cost") and
one `cost_model_log` row with `source = 'migration_vat'` (old 20, new x), which the History section of the Cost model screen shows with
that sentence. With VAT 20 (or never changed) nothing differs and nothing is written.

### Overhead items measured from the cash ledger (migration 256, plan step B5, 1.678.0)

The overhead items of the cost model (`cost_model.items`) are measured again on the 1st of every month (job `cost-overhead-ledger`, from
10:00 Yerevan, caught up until the 3rd) and on "Recalculate now" (admin, CEO, accountant). Maths: `server/src/products/overheadMeasure.js`
(pure); loaders and the run: `overheadFromLedger.js`; mapping and freeze: `overheadState.js`. The values are still written only by
`setCostModel()` (one writer: version, history, cache).

**Exact definitions.**
- Window: the last 12 FULL calendar months before the month of the run, Yerevan calendar (run on 2027-01-01 -> 2026-01-01 .. 2026-12-31).
- Spend of an item: money out (`cash_entries.amount_amd < 0`, as a positive number, AMD) in its categories and every subcategory below
  them (recursive over `cash_categories.parent_id`). Never counted: categories of kind or section `internal` / `owner`, and financing
  categories below a mapped one (a loan's principal); a financing category counts only when it is mapped by its own name (`interest`).
  The walk stops at such a category: nothing below it counts either, however deep.
- Dollar rows without a rate (`cash_entries.fx_missing`, stored at 0 AMD) are not in the spend; the run counts the money-out ones per
  item (`measured.<item>.fx_missing_rows`, shown in "How measured"), and such an item always waits for a person, even within 25 %.
  Money in (refunds) never reduces a cost.
- A mapping name is looked up in `cash_categories` (lower-case name), else in `cash_category_aliases` (a renamed or removed category
  leaves its old name there), so a rename or merge on the Cashflow screen keeps the mapping working.
- Sales: `SUM(erp_order_lines.revenue_amd)` by `order_date`, VAT-inclusive selling prices, every line (the Sales report's revenue).
  Litres: `SUM(qty * line_liters(size_l))` (migration 255, the Sales report's litres).
- % of the price items: spend / sales x 100. AMD-per-litre items: spend / litres. Both rounded to 2 decimals.
- Payroll (`subtract_commission`): spend minus the commissions paid, month by month: the app's Payroll commission
  (`money/payroll.js`, % x collected or sales of the person's directions, each day's rule, rounded per person) for a month in which at
  least one person on that month's payroll has a % rule; otherwise the cost model's rates on that month's sales by direction
  (`commissionPct`: SM = director + rep, CVO / PCO / OEM = director, KF / CAS none; the line's Sales Rep, else the customer's channel; a
  line without either takes the dearest case). The run's breakdown says which months came from where. A negative result is not applied.
- Not enough data: a month of the 12 without any ledger row, a month without sales, or no litres at all: nothing is applied, the run is
  recorded as `not_enough_data`.
- Timing of the scheduled run: the 1st from 10:00 (Yerevan), caught up on the 2nd and 3rd. It first checks last month has landed: a
  ledger row on or after its 25th, and sales (an Excel order line in its last 4 days or later, or an Excel sync after it ended); if not,
  it records `waiting_for_data` and measures nothing. A `waiting_for_data` or `not_enough_data` run is tried again once a day (`run_on`)
  until the 7th; only a `done` run takes the window's slot. The editors are told once: when the run measured, or on the 7th if not.
- A value a person rejected is not proposed or applied again for the same item and window (another value may be).
- Apply: a frozen item is measured and shown, never changed. |measured - current| / current <= 25 % applies at once
  (`cost_model_log` source `ledger`, `changed_by` null for the job or the person who pressed "Recalculate now", `note` = the months);
  more than 25 % (or from 0) becomes a pending proposal; confirming applies it (source `ledger_confirmed`, by the person).
- A value typed by hand (any save that is not the ledger's, the old phone's payload included) for a measured item freezes that item in
  the same transaction (`freeze.<id>` row, source `hand_edit`), and closes its pending proposal. Switching an item on / off does not.
  A freeze or unfreeze by a person is a `freeze.<id>` row with source `freeze` (old / new `true` / `false`; it does not bump the version).

| Table | Purpose |
|---|---|
| `cost_overhead_rules` | One row per overhead item: `categories` (lower-case cash-category names; empty = typed by hand), `subtract_commission`, `frozen`, `frozen_reason` (`manual` / `hand_edit`), `frozen_by`, `frozen_at`. Default mapping (owner, 2026-12-19): payroll <- salary (minus commissions), office <- office + other, marketing <- marketing, finance <- interest, fuel <- fuel, maintenance <- maintenance; payroll_tax, ecology_fee, vehicle_dep not measured. Its own table, not inside `cost_model`: an old phone's save sends the whole item list and would wipe a flag stored there, and a freeze must not bump `cost_model_version`. |
| `cost_overhead_runs` | One row per measurement: `period_from` / `period_to`, `trigger` (`schedule` / `manual`), `run_by`, `ran_at`, `run_on` (the Yerevan day it counts for), `status` (`done` / `not_enough_data` / `waiting_for_data`), `measured` (per item: categories found, spend, commission, base, value, problem), `breakdown` (months, totals, sales / litres / commission / spend by month), `outcome` (per item: apply / pending / frozen / unchanged / rejected / manual / not_enough_data / no_category / problem). One `done` `schedule` run per window (unique index). |
| `cost_overhead_proposals` | A measured value that moved more than 25 % (or has dollar rows without a rate): `run_id`, `item_id`, `old_value`, `new_value`, `status` (`pending` / `confirmed` / `rejected` / `superseded`), `decided_by`, `decided_at`. At most one pending per item; a newer run, a freeze or a hand edit supersedes it. A `rejected` row keeps that value from being proposed again in its window. Lock order of every writer: the `app_settings` row, then `cost_overhead_rules`, then the proposals (`overheadState.js` `lockCostModelRow`). |

**Which products have a net cost (plan steps B2, 1.675.0, and C5, 1.686.0; `costBasis` in `server/src/orders/discountPolicy.js`, the one
rule every check and screen asks).** The net cost is never stored, always computed. `products.net_cost_amd` (Excel's own Net Cost) is
still written by the Excel sync, but since 1.686.0 nothing reads it for any number, check, display or comparison (owner, 2026-12-21: "no
need it"); the column is dropped in plan step E2:

| Product has | Basis | Net cost used |
|---|---|---|
| a landing cost (litres or not) | `model` | computed at the price sold: landing + commission (customer's channel) + overhead + taxes. Without litres (a filter, merch) the per-litre overhead items add nothing. Given away (price 0): the landing cost. |
| no landing cost (whatever Excel's `net_cost_amd` holds) | `none` | unknown: not checked, left out of the margin, reported; shown as empty (`null`), never as 0. Until 1.686.0 a product with an Excel net cost here used that flat number (basis `excel`, removed by C5). |

Litres of a product = `products.size_l` when filled in, else the unit text (`productLiters` / `litersOfUnit` in `shared/liters.js`, re-exported by `costModel.js`). The unit
text counts only a number followed by a litre marker ("4L", "0,5 l", "1 liter", "4 լ", "500 ml", "4x1L"); "12 pcs", "5 kg", "set" are
0 litres (before 1.675.0 any leading number was read as litres). **No product needs litres** (owner, 2026-12-18): not for the net cost,
not for the landing cost, not on the product card (the field is hidden for Merch, optional for Grease and Other).

**One litre rule in SQL too** (migration 255, plan step B4, 1.677.0). `unit_liters(text)`, `product_liters(size_l, unit)` and
`line_liters(size_text)` are the database twins of `litersOfUnit`, `productLiters` and `lineLiters` (`shared/liters.js`), kept equal by
`test/integration/productLitersSql.test.js` on the table in `test/litreCases.js`. `line_liters` reads an ERP order line's own size text
(`erp_order_lines.size_l`, the Excel's "Size, L" column): a plain number there is litres ("4", "0,5"), anything else goes through the unit
rule. Readers: the sales report, the KPI feed, Ask KAD, Vaghinak (funnel, next steps), the customer card's Excel orders, Excel-only
orders, Operations price realization (all `line_liters` on the line), the app orders list and the reps' progress
(`product_liters(p.size_l, p.unit)`), the litres report and the pivot (the product's litres first, else the line's), the pivot's stock
litres. Litre totals that moved with 1.677.0: a line "4 L" / "0,5L" was 0 L in the sales report, KPI, Ask KAD and Vaghinak; a line
"0,5L" was 5 L per piece, "4x1L" 41 L and "12 pcs" 12 L in the customer card, Excel-only orders and price realization; an app order
counted only units written exactly "4L" (not "4 L", not `size_l`); the litres report and the pivot now take the product's `size_l`
before the line's text. Not changed on purpose: the litres a month per brand sent by the CEO bot (`perf_actuals_brand_monthly`,
computed outside this app), the market reports' volume (`volumeActuals.js` `sizeOf` also reads kg for greases), the landing calculation
(it needs the Excel `size_l` field itself), and the sort order of sizes (`productSort.js` `parseLiters`, a label order).

**Margin and markup** (`marginOf` / `markupOf` in `costModel.js`): margin = (price − cost) / price, markup = (price − cost) / cost; every
label says which cost (landing or net). The shops' retail − wholesale in the market reports is a markup (% of the wholesale price).
**Input limits** (`INPUT_LIMITS`, `checkNumberInput`): price and landing above 0; purchase price per box above 0, up to 1,000,000 USD;
pieces per box a whole number 1-10,000; box weight above 0, up to 10,000 kg; litres above 0, up to 1,000; a target margin 0 to below
100 %; the company rates within `COST_MODEL_FIELDS`, an overhead item 0..`COST_ITEM_MAX`. The calculator, the Cost card, the product
form and the server's product create / edit check the same numbers.

What changed with 1.675.0, stated plainly:
- Before, a product was checked only when `net_cost_amd` was filled in, so a new product, one missing from the workbook's cost sheet or
  one whose Excel switch is off could be sold below its real net cost unnoticed. Now a landing cost is enough.
- A product with a landing cost, an Excel net cost and **no litres** (unit "pcs", no `size_l`) used Excel's flat number; it now uses the
  computed one, like every other product. Its shown net cost and its below-net-cost verdicts can move either way. A product with litres
  and an Excel net cost keeps exactly the numbers it had. To list the products this touches on a database:
  `SELECT id, name, unit, landing_cost_amd, net_cost_amd FROM products WHERE landing_cost_amd > 0 AND net_cost_amd > 0 AND COALESCE(size_l, 0) <= 0 AND unit !~* '\d\s*(l|ltr|lit(re|er)s?|լ|л)(\M|$)';`
- A product whose unit text starts with a number that is not litres ("12 pcs") was computed as a 12-litre pack; it is now 0 litres.
- A product with `size_l` different from the litres in its unit text now follows `size_l`.
- An order line whose product row is gone is "no cost data" too (before, its revenue counted with no cost).

Readers of the rule: the order discount check and order margin (`orderCostCheck`, which returns `unknownCostProductIds` and
`unknownCostLineIndexes`), the campaign below-cost check, the special-price review and the cost kept in
`customer_product_price_history`, the net cost shown on the Products page, the warehouse list and the price-list PDF.
Since C5 (1.686.0) also the pivot report's "Net cost" / "Stock value at net cost" (`reports/pivot/sources.js`: the products source's
`net` join is a per-request list of ids and `shownNetCost` values built in JS, so there is no SQL copy of the formula) and the product
payload sent to the website (`erp/platformSync.js` `platformProductPayload`: `net_cost_amd` = `shownNetCost`, null when unknown).
In every product API answer `net_cost_amd` is the COMPUTED net cost (`withComputedNetCost` in `routes/products.js`: the lists, `GET
/api/products/all`, the PATCH / resync answers); the name is kept so a phone still on an older app shows the computed number.
`net_cost_workbook_amd` (Excel's stored number, 1.675.0 - 1.685.0) is no longer sent. No form has a net cost field: `POST` / `PATCH
/api/products` ignore a `net_cost_amd` an older app sends (a PATCH with only that field answers 200 with nothing changed), the price-list
import ignores a "Net Cost" column, and `GET /api/products/sync-diagnostics` sends `net_cost_suspect_count: 0` (the Excel net-cost banner
is gone) and `missing_net_cost` = active products without a landing cost. Special-price history rows keep the net cost stored when they
were written (history); new rows store the computed one, as since B2.

**Landing cost without litres** (`decideLanding` in `server/src/products/landingCalc.js`). With a purchase price a product always gets a
landing cost: exact (`calculated`) when pieces per pack and pack weight are known, litres or not; otherwise, for a product added in the
app, an estimate (`estimated`: one piece a pack; weight = litres x 0.9, or no weight at all without litres, so freight and excise by
weight are 0). A product that has the workbook's landing cost and no litres keeps the workbook's figure, as before; no landing cost that
existed before 1.675.0 changes (test `landingNoLiters.test.js`). The demo site's made-up costs carry no overhead: its seed switches
the overhead items off in the demo's own cost model (`scripts/demo-site.mjs`).

On the phone (`client/public/js/companyCostModel.js`, `costModelCache.js`): the model is kept in memory and read again whenever the
calculator, the product add/edit sheet or the Settings row opens (at most once per 15 s, one request at a time; a copy answered from
the offline store is read again when the phone is back online). A trial in the calculator is the SET of values the person changed
(`applyTrial` / `trialAfterEdit` in `costModel.js`), laid over the company values as they are now; a save sends only those values, with
the version it was looking at, so it can never undo somebody else's change or reset the company to the built-in values.

### Product cost card and cost history (migration 254, plan step B3, 1.676.0)

`GET /api/products/:id/cost` (`server/src/products/productCost.js`, route `products/routes/productCost.js`; read by `seesProductCosts`, an
inactive product only by `canManageProducts`): the product's landing cost as stored (`landing_amd`), where it comes from (`source`:
`excel` = the workbook's figure, `calculated`, `estimated`, `none`; `purchases` is reserved for plan step C2), its parts per piece in AMD
and USD (supplier price, legal and real transport, ecology, customs, excise, import VAT, clearance, other) computed on read by the SAME
`landingCost` of `costModel.js` on the same pack `decideLanding` uses (`exactPack` / `estimatePack` in `landingCalc.js`) at the company
cost model's rates. Every figure the card shows is whole AMD from the server (`landing_whole_amd`, each part's `amd`, the totals; the
exact ones as `*_exact`), the parts rounded by largest remainder (`wholeParts`) so they add up to the total shown under them, and the
client never rounds them again. For an Excel figure the calculation from the box figures is returned beside it as `comparison` (with why
Excel's figure is used: no litres, more than 20 % apart, calculation off, or `stale` = today's rules would calculate it at the next
recalculation). `stale: true` (+ `recalculated_amd`) when the stored figure or source is not what the rules give today. `net.net` IS
`shownNetCost` of the row (the raw stored landing cost, one rounding: the number the lists show), with its whole-AMD parts (landing,
commission, overhead items, VAT, profit tax) from `netCost` adding up to it, and `net_margin_pct` for every product with a net cost
(with no selling price the net cost is the landing cost, without parts). A product without a landing cost has `basis: "none"` (C5:
Excel's flat number is no longer a basis). Nothing of it is stored.
`POST /api/products/:id/cost/preview` (`canManageProducts` and `seesProductCosts`) returns the same for typed purchase figures without
saving (a field from Excel keeps its stored value). The card saves through `PATCH /api/products/:id` (one writer; the "from Excel" lock).

| Table | Purpose |
|---|---|
| `product_cost_log` | One row per changed cost input (`pack_cost_usd`, `items_per_pack`, `pack_netto_kg`, `size_l`) or landing cost (`landing_cost_amd`, with the new `landing_source`) of a product: `old_value`, `new_value`, `source` (`edit` = the product's edit or creation, `excel_sync` = the Excel sync or the `product_pack` switch turned on, `cost_model` = the company cost model or the landing settings changed, `take_excel` = taken on the differences screen, `recalc` = any other recalculation, `purchases` = the cost ledger set the moving average from purchases, plan step C2, 1.683.0), `changed_by`, `changed_at`. Written only by `applyLandingCosts` (`landingCalc.js`), in one insert per call; a writer that changes the cost inputs hands it their values before (`readCostInputs`). The landing rows are what its UPDATE really changed (`RETURNING` the old and new value), so two recalculations of the same change log it once. The product edit, the product creation (its first litres / pieces / weight, with or without a purchase price) and the older settings' landing switch write the change and its history in ONE transaction (`inTransaction`, `db/pool.js`): a failed history write saves nothing. The Excel sync writes the history in optional steps (a savepoint): a failure is a sync warning, never a failed sync. A product the sync creates gets one first landing row with no old value. Deleted with the product. Before 1.676.0 there is no history of cost inputs. |

### Excel sync switches (migration 251, `server/src/erp/excelSwitches.js`)

`app_settings.excel_sync_switches` (JSONB; a key with `false` = off, a missing key = on) decides per kind of data whether the Excel sync
writes it. Two older switches keep their own columns: `tier_prices_from_excel` (key `product_prices`) and `retail_from_excel`
(`product_retail`). Excel's latest value is kept beside the app's on every sync, whatever the switch says (NULL = Excel sent none):

| Side column | Beside | Switch |
|---|---|---|
| `products.erp_name`, `erp_brand`, `erp_unit`, `erp_family` | `name`, `brand`, `unit`, `family` | `product_identity` |
| `products.erp_unit_price_amd`, `erp_bronze_price_amd`, `erp_silver_price_amd`, `erp_gold_price_amd` (migration 247) | the four prices | `product_prices` |
| `products.erp_retail_price_amd` (migration 131) | `retail_price_amd` | `product_retail` |
| `products.erp_active` | `active` | `product_active` |
| `products.erp_hc_code`, `erp_sku` | `hc_code`, `sku` | `product_codes` |
| `products.erp_pack_cost_usd`, `erp_items_per_pack`, `erp_pack_netto_kg`, `erp_size_l` | the pack data | `product_pack` |
| `products.erp_stock_qty` | `stock_qty` | `product_stock` |
| `customers.erp_tier` | `customer_tier` | `customer_tier` |

The raw-data switches (`customer_debt`, `sales_lines`, `customer_payments`, `cash_ledger`, `sales_results`, `brand_volume`, `purchases`,
`daily_report`) have no side copy: while one is off its mirror table stays as it was, and the next sync after it is turned on refills it.

### Price proposals and prices set in the app (migration 257, plan step B6, 1.680.0)

A price proposed from the cost calculator (`server/src/products/priceProposals.js`, route `products/routes/priceProposals.js`, rules
`client/public/js/shared/priceProposal.js`). Approved, it writes the product's prices (price history through `productPriceWriter.js`)
and turns the Excel price sync off for that product: `products.prices_from_excel` (base / Bronze / Silver / Gold) and
`products.retail_price_from_excel` (retail, only when the proposal set it), both `true` by default. While `false`, the Excel sync, the tier
prices from Excel and the from-Excel lock leave those prices alone, whatever the company switch says; Excel's values are still kept in
the `erp_*` side columns. "Hand back to Excel" (Settings > Excel sync > prices) sets both back to `true` and, where the company switch is
on, takes Excel's prices now (`excel_take_log`, key `product_prices`; a price-history line for every price it changes, the base price
included). An approval clears `prices_from_excel` only when the base, Bronze, Silver or Gold price changes, `retail_price_from_excel` only
when the retail price changes. Lock order of every proposal path: the product, then the proposal. A product edit that sends a price also
sends `prices_seen` (the prices its form loaded): 409 when the stored ones differ (`productPriceWriter.js` `guardPriceEdit`).

| Table | Purpose |
|---|---|
| `price_proposals` | One proposal: `product_id`, `status` (`pending` / `approved` / `rejected` / `superseded`), the proposed `unit_price_amd` (required) and `bronze_` / `silver_` / `gold_` / `retail_price_amd` (NULL = unchanged), the product's prices when proposed (`old_*_price_amd`: approval is refused with 409 if they changed since), `note`, `proposed_by` / `proposed_at`, `decided_by` / `decided_at`, `decision_reason`, `below_net_cost_confirmed` (the approver ticked "I approve a price below net cost"), `superseded_by`. At most one `pending` per product (partial unique index). |
| `price_proposal_log` | Every step of a proposal: `action` (`proposed` / `superseded` / `approved` / `rejected`), `detail` (JSONB), `acted_by`, `acted_at`. |
| `product_price_source_log` | Every change of a product's `prices_from_excel` / `retail_price_from_excel`: the new values, `reason` (`proposal_approved` / `handed_back`), `proposal_id`, `changed_by`, `changed_at`. |

### Extra costs of a purchase (plan step C1, 1.681.0, migration 258)

The costs of a purchase besides the supplier's price, typed on the purchase (`server/src/products/purchaseCosts.js`, the only SQL of these
tables; route `products/routes/purchaseCosts.js`, mounted inside the purchases router; sharing rule
`client/public/js/shared/purchaseCostAllocation.js`, re-exported by `server/src/products/purchaseCostAllocation.js`). C1 stores them and
shows the landed cost per piece as a preview (`GET /api/purchases/:id/landed-preview`); no product's cost changes until C2.

| Table / column | Purpose |
|---|---|
| `purchase_costs` | One extra cost: `invoice_id` (cascade with the purchase), `kind` (`freight`, `unloading`, `local_transport`, `storage`, `customs_duty`, `eco_fee`, `excise`, `import_vat`, `broker`, `bank_fee`, `certificates`, `other`), `amount` (> 0, in its `currency`: `AMD` / `USD` / `EUR`), `rate` (AMD for 1 unit of the currency; required unless AMD), `distribution` (`weight` / `value` / `qty` / `liters`; the kind's default when not chosen: freight, unloading, local transport, storage and excise by weight; customs duty, eco fee, import VAT, broker, bank, certificates and other by value), `note`, `created_by` / `created_at`, `updated_by` / `updated_at`, `client_ref` (unique: a retried add makes one row). The shares are computed on read, never stored. |
| `purchase_lines.weight_kg` | Total kg of the line when typed (NULL = not typed; kept through an edit of the purchase that does not send it, scaled to a changed quantity). Typed on the purchase form ("Weight, kg" under each line, `canEditPurchaseCosts` only; the form sends it only when typed, 1.682.0). An edit keeps a line's `weight_kg` and `received_qty` on the line it belongs to: by the line `id` the form sends (an id no longer on the purchase, of another product or sent twice = 409 `purchase_changed`, nothing saved; a line without an id next to id'd lines is new); a client that sends no ids gets the stored line of the same product with the same qty and price first, else the next one by position, all stored lines counted. Empty: the product's Pack Netto kg / Items per Pack x qty ("from the product card"), else litres x 0.9 x qty ("estimated"), else unknown (`lineWeight`, using `pieceKg` of `shared/purchaseSuggestion.js`). |
| `product_cost_layers` | The cost ledger (plan step C2, 1.683.0): one row per product line of an arrived in-app purchase (`invoice_id` cascade, `product_id` cascade, `line_no` = the Nth line of that product on the purchase; unique together; `line_id` points at the current purchase line, re-pointed when an edit writes the lines again). Chain order: `posted_on` (Yerevan day of arrival), `arrived_at` (the moment), `seq` (`product_cost_layer_seq`, kept through replays), `line_no`. `qty` (counted pieces, else the invoice's), `supplier_unit_amd` (the invoice's price per piece), `parts` (jsonb, AMD per received piece per cost kind), `landed_unit_amd` (NULL = pending: no USD rate yet; the pieces count, the average does not move), `weight_kg` (the kg used at posting), `inputs_key` (the purchase's cost inputs: the same key keeps the stored costs), `stock_base` (the shelf at arrival without its own pieces and every other layer's), `stock_before` (= stock_base + the pieces of the layers before it), `avg_before` / `avg_after` (unrounded), `applied` (false = shadow), `reason`, `created_by`, `created_at`, `replayed_at`. Written only by `products/costLayers.js` (rule: `products/costLedger.js`). The landed costs follow `app_settings.landing_includes_import_vat` at posting; nothing writes that setting yet, and a writer added later must replay every arrived purchase. |
| `product_cost_openings` | The starting average of a product's ledger (plan step C4, decision C-2, migration 260): `avg_amd` (NULL = none known: a `snapshot` row with NULL is filled at the product's first receipt from the landing cost of that moment and becomes `first_receipt`; else the first receipt's own cost becomes the average), `landing_source` (what switch off names the restored value; never `purchases`; `opening` once corrected, a `products.landing_source` value of its own, "Opening (corrected)" on the Cost card), `source` (`snapshot`: migration 260 took every active product's landing cost and app stock on its deploy day; `first_receipt`: written at the product's first receipt, C2 and products made later; `corrected`: typed by admin / CEO / accountant), `taken_at`, `qty` (the pieces it values, display only: the chain's stock comes from each layer's `stock_base`; NULL for a `first_receipt` row, the sheet shows the first layer's stock before), `set_by`, `set_at`, `note` (the reason of the last correction). Turning the switch off puts this value (as corrected) and source back before Excel / the formula recompute. A `first_receipt` row is deleted when the product has no layers left; `snapshot` and `corrected` rows stay. |
| `product_cost_opening_log` | Every change of an opening (C4): `product_id`, `kind` (`snapshot` / `first_receipt`: a snapshot with no value filled at the first receipt / `corrected`), `avg_before`, `avg_after`, `qty_before`, `qty_after`, `note` (required for `corrected`, a CHECK), `changed_by` (NULL for the snapshot), `changed_at`. Shown under "Opening changes" in "How this cost was built". |
| `purchase_invoices.first_arrived_at` | The first time the purchase became Arrived (kept when it is moved back and arrives again; migration 259 fills it from `arrived_at`). The cost ledger's cutoff (`app_settings.landing_ledger_from`) is read against it. |
| `product_cost_avg_log` | Each change of a product's moving average: `product_id`, `invoice_id`, `reason` (`purchase_arrived`, `purchase_edited`, `purchase_back`, `purchase_deleted`, `cost_added`, `cost_edited`, `cost_removed`, `switch_on`, `switch_off`, `replay`, `opening_corrected` (C4)), `avg_before`, `avg_after`, `applied`, `changed_by`, `changed_at`. |
| `app_settings.landing_from_purchases` | The company switch "Landed cost from purchases" (default off = shadow); `landing_from_purchases_since` (Yerevan date it was turned on; C3's 2 months of "Excel: X" count from the later of this date and each product's first receipt), `_by`, `_at`; `landing_ledger_from` (timestamptz, the migration's moment: purchases arrived before it are never posted). When on, the products with layers have `landing_source = 'purchases'` and `applyLandingCosts` / the Excel sync do not overwrite their `landing_cost_amd` (they still write `landing_workbook_amd`). |
| `app_settings.landing_includes_import_vat` | Import VAT is part of the landed cost (default `true`, owner 2026-12-20). Off: import VAT is still shared and shown as its own part, but left out of the landed cost. C1 only stores and shows it. |
| `purchase_log` actions `cost_add` / `cost_edit` / `cost_delete` | Who added, changed (before -> after) or removed a cost; shown in the purchase's History. |

"How this cost was built" (plan step C3, 1.684.0): `GET /api/products/:id/cost-history` (`server/src/products/costHistory.js`, the only
SQL; route `products/routes/productCost.js`; `requireAuth` + `seesProductCosts`, others 403; an inactive product only for
`canManageProducts`) reads the ledger back, nothing stored: `on` (the company switch), `used` (switch on AND `landing_source =
'purchases'`), `landing_amd` / `landing_source` (the cost in use), `workbook_amd`, `average_amd` (the last priced layer's `avg_after`),
`opening` (`product_cost_openings`), `layers` in chain order (`posted_on, arrived_at, seq, line_no`) with `invoice_no`, `supplier_name`,
`qty`, `pending`, `supplier_unit_amd`, `parts` (per piece; `import_vat_excluded` as its own flag), `landed_unit_amd`, `stock_before`,
`avg_before`, `avg_after`, `applied`, and `changes` (`product_cost_avg_log`, newest 50, with who). Values unrounded; the client rounds
once. Decision C-3, one rule for the sheet and the Cost card (`GET .../cost` gains `excel_beside_amd` / `excel_beside_until`; its
`workbook_amd` stays): Excel's figure is beside a landing cost from purchases (switch on) until the later of the Yerevan date of the product's
first layer (`min(arrived_at)`) and `landing_from_purchases_since`, + 2 calendar months (`costLedger.js excelBesideUntil`, clamped to the
month's end); `excel_beside_until` is the first day it is gone (the client names the day before), then `excel_beside_amd` is null.
C4 (1.685.0) adds `opening.qty` / `set_by_name` / `set_at` / `note`, `opening_log` (`product_cost_opening_log`, newest 50) and
`can_edit_opening`. The correction: `PUT /api/products/:id/cost-opening` `{ avg_amd, note, seen_avg }` (`server/src/products/costOpening.js`;
`canEditCostModel`; whole AMD 1..100,000,000, note required, at most 500 characters; `seen_avg` != stored -> 409 `opening_changed`) in
one transaction in the ledger's lock order (`lockLedger`, `withTxRetry`, 55P03 -> 409 `busy`): the opening row, a log row, then the
product's chain replayed (`replayProduct`, reason `opening_corrected`; the landing cost follows while the switch is on and the cost is the
purchases'). Answers the sheet again.

Sharing: each cost becomes whole AMD (amount x rate, rounded), is split by its basis (value = qty x USD price x the invoice's rate), each
share rounded down and the drams left over given to the largest remainders, so the shares add up to the typed total to the last dram. A
basis that is zero on every line falls back to value (value to quantity) and the preview says so. When only SOME lines have no weight, a
cost shared by weight is first split between the weighed and the unweighed lines by value, then by weight and by value inside them
(`partial_fallback` = how many lines took it by value; the preview shows a warning). Amounts are read as money (`parseCostAmount`:
"150,000" = 150000, "15,24" = 15.24) and checked after rounding to the column (amount >= 0.01, rate >= 0.0001, AMD total 1 .. 1e13).
A line weight is taken only from `canEditPurchaseCosts` roles (anyone else's is ignored); an edit that does not send it keeps it, scaled
to a changed quantity; every weight change is in the purchase's history (`details.weights` of the update entry).

## Team Performance

| Table | Purpose |
|---|---|
| `sales_channels` | Channel definitions (`owner_role`, optional `parent_channel_id` for hierarchy). |
| `perf_plans` | A channel's plan for a period: `created_by`, `submitted_by`, `approved_by`, `closed_by`, `supersedes_plan_id` (versioning). |
| `perf_plan_targets` / `perf_plan_brand_targets` | Target numbers per plan, optionally per brand. |
| `perf_plan_comments` | Review discussion on a plan. |
| `perf_plan_audit` | Action log (submit/approve/reject/reopen), `actor_id`. |
| `perf_plan_closed_snapshot` | Frozen final numbers once a month is closed — immutable by design. |
| `perf_actuals_brand_monthly` | Actual (as opposed to target) monthly numbers by brand. |
| `sales_performance` | ERP-sourced performance numbers backing actuals. |
| `monthly_points_closeouts` | Leaderboard/points closeout per user per month. |

## Visit planning

| Table | Purpose |
|---|---|
| `visit_plans` | A rep's planned route for a day/period: `user_id`, `created_by`, `reviewed_by`. |
| `visit_plan_rules` | Recurring planning rules. |

## Notifications

| Table | Purpose |
|---|---|
| `notifications` | In-app notification feed, FK to `users`. |
| `notification_delivery_log` | Push/Telegram delivery attempts and outcomes, FK to `notifications` and `users`. |
| `notification_settings` | Per-user notification preferences. |

## Misc

| Table | Purpose |
|---|---|
| `company_holidays` | Used by working-day calculations (performance targets, plan periods). |
| `schema_migrations` | Migration-runner bookkeeping — don't hand-edit. |

## Key relationship patterns

- **Almost every table references `users(id)`** (creator, actor, or
  subject) with **no `ON DELETE CASCADE`** — this is why deleting a user
  who has ever done anything in the app fails with a foreign-key
  violation; see the fix in `server/src/team/routes/users.js`'s `DELETE
  /:id` handler for the current behavior (a clear 409, not a raw error).
- **Immutable-history pattern**: `order_status_history` and
  `payment_status_history` both use a `BEFORE UPDATE` trigger that
  rejects modification (migration `071`) — append-only by design, `DELETE`
  is still allowed for legitimate cascade cleanup.
- **Versioning-by-supersession**: `perf_plans.supersedes_plan_id`
  self-references — a revised plan is a new row pointing at the one it
  replaces, not an in-place edit.
- **No database-level row-level security** anywhere — every access check
  in the tables above is enforced in the route handler that reads/writes
  them, per [roles-permissions.md](roles-permissions.md).
