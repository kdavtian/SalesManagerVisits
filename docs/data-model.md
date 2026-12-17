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
| `cost_model_log` | One row per changed value of the company cost model: `key` (a rate name, `vatMode`, or `items.<id>`), `old_value`, `new_value` (JSONB), `changed_by`, `changed_at`, `source` (`cost_model` = the Cost model screen, `settings` = the old Settings fields, `migration_vat` = the one row migration 253 may write), `version`, `note` (a sentence, only on the migration's row). |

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

On the phone (`client/public/js/companyCostModel.js`, `costModelCache.js`): the model is kept in memory and read again whenever the
calculator, the product add/edit sheet or the Settings row opens (at most once per 15 s, one request at a time; a copy answered from
the offline store is read again when the phone is back online). A trial in the calculator is the SET of values the person changed
(`applyTrial` / `trialAfterEdit` in `costModel.js`), laid over the company values as they are now; a save sends only those values, with
the version it was looking at, so it can never undo somebody else's change or reset the company to the built-in values.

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
