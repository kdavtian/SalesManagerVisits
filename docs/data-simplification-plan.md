# One fact, one place: data simplification, Excel switches and real landed cost

Owner decision, 2026-12-17. Master plan; one step per PR, tick the box and add a Done-log line when it merges.
Analysis behind it: Claude Doc "Cost and margin calculator, data map and Excel sync control" (2026-12-17).

## Goal

1. Every business fact is stored in ONE table; every screen reads it from there, so one edit updates it everywhere.
2. Useless and duplicate data is removed, step by step, never in one big cut.
3. The owner decides, per kind of data, whether Excel or the app is in charge (switches in Settings).
4. Product cost is real: built from actual purchases with every related cost, visible and editable in the app.

## Rules (how we simplify without breaking the business)

1. **One writer per fact.** A table that only repeats another table's fact is replaced by a read from the source.
2. **Snapshots are not duplicates.** The price on an order line, the channel on a posted payment, the credit limit at order time
   stay as they were on that day: history must not change when the master changes.
3. **Excel mirror tables stay as mirrors** (`erp_*`, `sales_performance`) until that module's switch is off for good; nobody edits them.
4. **Three steps for every merge:** (a) readers move to the single source, (b) writers stop writing the copy, (c) the copy is dropped
   one release later (old phones run the old client for hours; a rollback must still find the column).
5. **Every merge ships with a mismatch report first**, so data that already disagrees is fixed by a person, not silently by code.
6. Money, permission and stock changes are size L in `kad-edit` and get an independent review (KADDev rules 62-63).

## Owner decisions in force (2026-12-17)

| # | Decision |
|---|---|
| 1 | Calculator rates: one company setting; a device may try "what if" values, never saved |
| 2 | Company cost settings are edited by admin, CEO and accountant |
| 3 | Excel switches for raw data (debt, sales lines, cash book ...) are shown with a red warning and a confirmation |
| 4 | Turning a switch back on shows what Excel will change, then applies after a confirmation |
| 5 | Route Plan Sets is the only weekly route editor; the Map's day plan is a one-off change for that date |
| 6 | **The sales channel owns the customer.** A rep is never assigned to a customer. Staff module: rep -> channel, with dates. A customer can move to another channel, and a rep to another channel, from any date (also mid-month); sales and payments before that date stay with the old channel |
| 7 | Order of work: Phase A, then B, C, D, E below |
| 8 | Landed cost: moving weighted average per product, built from purchases, every purchase-related cost distributed over the products of that purchase; the cost shows how it was built |

## Owner decisions for Phase C (2026-12-20)

| # | Decision | Step |
|---|---|---|
| C-1 | Only purchases made in the app, and only when they become "arrived", move the cost. The Excel Purchase_IN sheet is for comparison only. | C2 |
| C-2 | The opening value is today's stock at today's landed cost. It is adjustable: the accountant, CEO and admin can correct a product's opening value, and every change is logged. | C4 |
| C-3 | Once a product has its first in-app receipt, the app's average replaces Excel's landed cost for that product. Excel's value is shown beside it for 2 months for comparison. | C2, C3 |
| C-4 | Who types the extra costs: accountant, operations director, CEO and admin (`canEditPurchaseCosts`; admin is always top). | C1 |
| C-5 | Distribution defaults: freight, unloading, local transport, storage by weight (kg); customs duty and eco fee by customs value; excise by kg; broker, bank, certificates and other per-document costs by value; anything else chosen on the row (value, quantity, litres or weight). **Import VAT IS part of the landed cost** (change against the table below): its own visible part (kind `import_vat`), by customs value. One company setting `landing_includes_import_vat` (default on) can switch it later without retyping; in C1 it is only stored and shown in the purchase cost preview. | C1 |
| C-6 | A cost typed later (a customs bill a week later) recomputes that purchase and every later average, with a logged reason. C1 stores the cost rows with who / when. | C2 |
| C-7 | A sale below the new average: warn only, as today. | C2 |

## Phase A. Excel sync switches (Settings -> Excel sync)

Each switch: On = Excel updates that data (fields show a "from Excel" lock). Off = the sync skips it and the app is the only editor;
Excel's latest value is still kept in an `erp_*` side column, so differences can be shown and the switch can be turned back on.

- [x] **A1** Server + Settings screen: switch registry (`server/src/erp/excelSwitches.js`), `app_settings.excel_sync_switches`,
      side columns, every sync block gated, audit log + Telegram notice, differences count, preview before turning on.
      Product and customer-field switches (1-9) and raw-data switches (10-17, red warning). Manual Excel uploads obey the same switches.
- [x] **A2** "From Excel" lock on product and customer edit forms while the switch is on; editable while off.
- [x] **A3** Differences screen per switch: Excel value next to app value, "take Excel's" per row. All eight comparable switches
      (`server/src/erp/excelDifferences.js`); the stock is shown only (it follows Excel as a whole, with the other linked books).

| # | Switch key | Data | Risk when off |
|---|---|---|---|
| 1 | `product_identity` | product name, brand, unit, family | low |
| 2 | `product_prices` | unit, bronze, silver, gold price (existing `tier_prices_from_excel`) | low |
| 3 | `product_retail` | retail price (existing `retail_from_excel`) | low |
| 4 | `product_active` | active / inactive | low |
| 5 | `product_codes` | HC code, SKU | medium |
| 6 | `product_pack` | pack USD price, items per pack, pack kg, litres | medium |
| 7 | `product_stock` | stock quantity | high until Phase D |
| 8 | `customer_tier` | customer tier | low |
| 9 | `customer_region_legal` | region, subregion, TIN, legal name and address (fills empty only) | low |
| 10 | `customer_debt` | `erp_customer_data`: debt, aging, Excel channel | high |
| 11 | `sales_lines` | `erp_order_lines` + auto "delivered" matching | high |
| 12 | `customer_payments` | `erp_cashflow_lines` + auto-approval of payments | medium |
| 13 | `cash_ledger` | Excel rows of `cash_entries` | high |
| 14 | `sales_results` | `sales_performance` (sales, collected, budget) | medium |
| 15 | `brand_volume` | `perf_actuals_brand_monthly` | medium |
| 16 | `purchases` | `erp_purchase_lines` | medium |
| 17 | `daily_report` | `erp_daily_report` | low |

**Linked set (review 2026-12-17).** Keys 7, 10, 11, 12 and 13 (`product_stock`, `customer_debt`, `sales_lines`, `customer_payments`,
`cash_ledger`) are calculated from each other (live debt = Excel debt + the app's orders and payments Excel does not hold yet; app stock =
Excel stock - the app's deliveries Excel does not hold yet). They always switch together: one tap on any of them switches all five in one
transaction (`LINKED_BOOKS` in `excelSwitches.js`). While they are off, debt and stock continue from the app's own orders and payments only.

## Phase B. One cost model, cost visible and editable in the app

- [x] **B1** Company cost model on the server (`app_settings.cost_model`: USD rate, duties, freight per brand, commissions, overhead
      items, taxes, method). Calculator, product card, discount check, special prices all read it. Editors: admin, CEO, accountant.
      Device values are "what if" only (amber bar, Reset), never saved. Done 1.674.0: one store module
      (`server/src/products/costModelStore.js`), history in `cost_model_log` (migration 253), `GET/PUT /api/settings/cost-model`.
      The old `app_settings.landing_usd_rate` / `landing_cost_rates` are still written as a copy (rollback to the previous release
      keeps working) but nothing reads them: to remove in Phase E.
- [x] **B2** Discount check covers products with no Excel net cost (uses the computed net value).
- [x] **B3** Product page "Cost" card: full breakdown (purchase price, freight, duties, excise, import VAT, clearance, other), source chip
      (Purchases / Calculated / Excel / Estimated), editable inputs for the allowed roles, change history. Done 1.676.0: breakdown computed
      on read by the same landing maths (`server/src/products/productCost.js`, `GET /api/products/:id/cost`, preview
      `POST .../cost/preview`), saved through the product edit (one writer, Excel lock), history in `product_cost_log` (migration 254,
      written by `applyLandingCosts`). Read: `seesProductCosts`; edit: `canManageProducts` (as the product edit). C3 reuses the card.
- [x] **B4** Litres from `products.size_l` everywhere; honest labels (markup and margin), input limits, text fixes. Done 1.677.0: one
      litre rule (`shared/liters.js` `productLiters` / `lineLiters` / `litersOfUnit`, re-exported by `costModel.js`) and its SQL twin (migration 255: `product_liters`,
      `line_liters`, `unit_liters`, parity-tested), read by every litre total (sales, KPI, customer card, operations, app orders, volume
      report, pivot, warehouse, purchases, order blank); margin vs markup named with their cost (`marginOf` / `markupOf`); the calculator,
      Cost card, product form and product edit share `INPUT_LIMITS` (inline error per field, "—" in the results).
- [ ] **B4 follow-up** ERP lines linked to a product use the product's size everywhere (today only the volume report and the pivot do;
      the other line readers take the line's own size text). Also move the readers left on their own rule to `shared/liters.js`:
      `volumeActuals.js` `sizeOf` (accepts kg for greases), `pricelistPdf.js` `parseLiters`, the warehouse filters' `parseLiters`.
- [x] **B5** Overhead items recalculated monthly from the cash ledger; admin can freeze them. Done 1.678.0: on the 1st (job
      `cost-overhead-ledger`, from 10:00 Yerevan) and on "Recalculate now" the mapped items are measured over the last 12 full months
      (`server/src/products/overheadMeasure.js` maths, `overheadFromLedger.js` loaders + run, `overheadState.js` mapping and freeze;
      migration 256). Within 25 % applies through `setCostModel` (source `ledger`), more waits as a proposal that admin / CEO / accountant
      confirm (`ledger_confirmed`) or reject; a frozen item is measured, never changed; a value typed by hand for a measured item freezes it.
      Not enough data (a month without ledger rows or sales) applies nothing; the scheduled run waits until last month's ledger and sales
      are in (retried daily until the 7th); dollar rows without a rate and a value rejected before never apply on their own.
      Notification `cost_overhead` to admin, CEO, accountant.
- [ ] **B5 follow-up** Edit the category -> item mapping in Settings (owner: "should be customizable later"). The mapping is already
      data (`cost_overhead_rules.categories`, `subtract_commission`); today it is shown read-only in "How measured".
- [x] **B6** "Propose this price" from the calculator -> CEO approval -> price list. Done 1.680.0 (PR #796): the calculator's "Propose
      {price} as the base price" opens a sheet (`priceProposalSheet.js`, rules in `shared/priceProposal.js`): Bronze / Silver / Gold follow
      today's ratio to the base (whole AMD, editable), retail only if typed, old -> new with margin / markup on the landing and the net
      cost, red below the net cost, a note. Proposers = the calculator's roles (`canProposePrices`), approvers admin and CEO
      (`APPROVALS.priceProposals`); one pending per product (a new one supersedes it, logged). It is a request (`price_proposal`, badge,
      push to CEO + admin, decision to the proposer). Approval (`server/src/products/priceProposals.js`, migration 257) writes the prices
      in one transaction with price history (`productPriceWriter.js`), sets the product's `prices_from_excel` (and `retail_price_from_excel` if
      retail was proposed) to false so the Excel sync, the tier prices from Excel and the lock leave it alone (logged in
      `product_price_source_log`), tells the sales team "prices changed"; 409 when already decided or the prices changed since; a changed
      price below the net cost needs the approver's tick (server-checked). Settings > Excel sync > prices lists "set in the app" products
      with "Hand back to Excel"; the product card shows "Price set in the app (not from Excel)" to cost-seeing roles. An approver's own
      proposal applies at once (2026-11-19 rule). Product edit forms send only the prices changed, with `prices_seen` (409 when stale).

## Phase C. Real landed cost from purchases (moving weighted average)

Method (IAS 2: cost of inventory = purchase price + import duties + transport + handling + everything needed to bring the goods to the
warehouse; interchangeable goods by FIFO or weighted average). We use the **moving weighted average**, recalculated at every receipt:

    new average = (stock before x average before + received qty x landed unit cost of this receipt) / (stock before + received qty)

Example: 20 pcs at 100 AMD in stock, 80 pcs received at 150 AMD -> (20 x 100 + 80 x 150) / 100 = 140 AMD.
If stock before is zero or negative, the new average is the receipt's own cost.

Landed unit cost of a receipt line = its supplier price x the invoice's USD rate + its share of every extra cost of that purchase.

Extra costs are typed on the purchase (each with amount, currency and a distribution rule):

| Cost | Default distribution |
|---|---|
| International freight (real, paid to the carrier) | by weight (kg) |
| Unloading, local transport, storage | by weight (kg) |
| Customs duty, eco fee | by customs value (computed per line by the rates; actual declared total can be typed and is then distributed by value) |
| Excise | by kg (per line, by law) |
| Import VAT | by customs value; its own visible part, **included in the landed cost** (owner 2026-12-20, decision C-5; company setting `landing_includes_import_vat`) |
| Broker, bank fee, certificates, other per-document costs | by value |
| Anything else | by value, quantity, litres or weight, chosen on the cost row |

- [x] **C1** `purchase_costs` (invoice_id, kind, amount, currency, rate, distribution rule, note, cash entry link) + line weight;
      pure allocation module with tests (the distributed amounts always sum to the typed total, to the last dram). Done 1.681.0 (PR #798):
      migration 258 (`purchase_costs` with `client_ref`, `purchase_lines.weight_kg`, `app_settings.landing_includes_import_vat`,
      `purchase_log` actions `cost_add` / `cost_edit` / `cost_delete`); the rule `client/public/js/shared/purchaseCostAllocation.js`
      (largest-remainder rounding, zero basis falls back to value then quantity, weight: typed, else the product's box weight / pieces,
      else litres x 0.9 shown as "estimated"); SQL in `server/src/products/purchaseCosts.js`; `GET/POST /api/purchases/:id/costs`,
      `PATCH/DELETE .../costs/:costId`, `GET .../landed-preview`; typing `canEditPurchaseCosts`, reading `seesProductCosts`. The purchase
      sheet shows "Extra costs" (add / edit sheet) and "Landed cost per piece" (supplier price + each share). No product cost changes.
      The cash entry link is C6. Line weight is taken by the API (`weight_kg` on a purchase line, `canEditPurchaseCosts` only, scaled with
      a changed quantity, logged). Lines without weight take their share of a by-weight cost by value (warning on screen) until it is typed.
      Follow-ups done 1.682.0 (PR #799): "Weight, kg" under each line of the purchase form (stored weight prefilled, else the product
      card's or the estimated weight in grey; sent only when typed), "Type their weight" on the warning opens the form at the first line
      with no weight; an edit keeps each line's weight and count on arrival on its own line (by the line id the form now sends; a stale
      id = 409 "changed meanwhile", the form keeps the draft; without ids by the same qty and price, then by position among ALL stored lines
      of the product: Codex review of #798 + independent review); piece counts on the form and the receiving sheet and the weight read
      "1,500" as 1500 (`parseCount`; never after a leading 0: "0,250" = 0.25) with the value as read shown beside it, the USD price and
      the rate keep "15,24" as a decimal.
- [x] **C2** `product_cost_layers` (product, receipt, qty, landed unit cost, parts jsonb, stock before, average before, average after):
      the cost ledger. Posting a purchase writes a layer and moves `products.landing_cost_amd` (source = `purchases`).
      Editing or deleting a posted purchase replays the product's layers from that date. Only in-app purchases, on "arrived" (C-1);
      a cost typed later replays that purchase and every later average with a logged reason (C-6); the app's average replaces
      Excel's landing cost from a product's first in-app receipt, Excel's value shown beside it for 2 months (C-3); below-average sales
      warn only (C-7). Done 1.683.0 (PR #800): migration 259 (`product_cost_layers`, `product_cost_openings`, `product_cost_avg_log`,
      sequence `product_cost_layer_seq`, `app_settings.landing_from_purchases` / `_since` / `_by` / `_at` / `landing_ledger_from`). The
      rule `server/src/products/costLedger.js` (pure: new average = (stock before x average before + qty x landed unit) / (stock before +
      qty), stock before <= 0 = the landed unit, whole AMD only on the product; replay ordered by (posted_on, seq, line_no) only), the SQL
      `server/src/products/costLayers.js`. A purchase posts when it is arrived (the form or the warehouse count; qty = the counted pieces,
      else the invoice's), and replays on every later change of it: edit, back from arrived, delete, extra cost added / edited / removed
      (each a reason in `product_cost_avg_log`, with who). Landed unit = the supplier's price per piece (the invoice's) + the line's share
      of the extra costs (C1; import VAT as the company setting says) over the pieces RECEIVED (open question 4). The chain runs in the
      order the goods came in: (posted_on, arrived_at, seq, line_no). A purchase with no USD rate writes "pending" layers at arrival (they
      hold their pieces, the average does not move; the sheet says "Needs the USD rate"); the rate saved prices them. Stock: each layer
      keeps the shelf it found at arrival without its own pieces and without every other layer's (`stock_base`: app stock,
      `APP_STOCK_SQL`, not `products.stock_qty`, which is Excel's and misses a receipt made in the app the same day; the pieces taken out
      are exactly those the app's stock holds of each purchase, `ARRIVED_IN_APP_STOCK_COND` in `orders/appStock.js`, the same SQL: an
      invoice dated before the 14-day window that Excel does not hold is in neither, second review; an unknown Excel stock counts as 0 and a
      layer ahead whose purchase the stock does not hold is taken out too, since the chain adds it back, Codex review); stock before = that
      base + the pieces of the layers before it as they are now, so an edit, a delete or a late rate moves every later shelf by exactly
      its pieces and a receipt is never counted twice (independent review: the late-rate case gave B 150 / 950, C 200 / 961.9; now
      100 / 933.3 and 150 / 950, the same day in either order too). The purchase's cost inputs are a key on its layers: a re-post with the
      same inputs (a note, the invoice number) keeps the stored landed costs even after a product card's weight changed; changed inputs
      are computed with today's data. A line added to (or switched to another product on) a purchase that arrived earlier takes the
      same base, measured now: its stock before is the shelf now minus the pieces of the layers after it, i.e. the shelf at its arrival
      but for the sales since (approximation: there is no stock history to know them; second review, item 7). The first layer starts from the product's landing cost at that moment (`product_cost_openings`,
      "implicit"; C4 makes the opening explicit). Locks, one order (`costLayers.js lockLedger`): purchase row -> `erp_order_lines`
      ACCESS SHARE (the stock reads it; the Excel sync takes it ACCESS EXCLUSIVE and then every product, both at the start of its
      transaction, before any TRUNCATE: second review, a sync and a posting deadlocked and the sync could be the victim) -> ledger
      advisory lock -> products FOR NO KEY UPDATE by id (`products/productLocks.js`; the purchase form locks the products of the
      purchase before and after the edit before writing its lines, so the lines' FOR KEY SHARE never comes first; NO KEY because the purchase lines' foreign key holds FOR KEY SHARE: the review's six purchases of
      different suppliers re-saved at once got 125 of 150 answers 500 "deadlock" with FOR UPDATE) -> layers; the Excel sync, take-Excel
      / hand-back (`excelDifferences.js`), the Excel switches, the price import, the multi-row hc_code update and `applyLandingCosts`
      (cost model save, settings) take the products in the same id order first. A posting waits at most 10 s for a lock
      (`lock_timeout`): then a coded 409 `busy`, "The Excel sync is running; try again in a minute", the form keeps the typing; every
      writer of a purchase (save, receive, extra costs, delete) runs its transaction once more on a deadlock / serialization failure
      (`db/txRetry.js`; the price alert after a save runs once). Purchases whose FIRST arrival (`purchase_invoices.first_arrived_at`) is
      before the ledger started are never posted, also when moved back and marked Arrived again (`landing_ledger_from` = the
      migration's moment). Staged: the company switch "Landed cost from purchases" (Settings > Administration > Finance,
      `canEditCostModel`: admin, CEO, accountant) is OFF at first: the layers are kept in the shadow (`applied = false`), the purchase
      sheet says "Would move the average: X -> Y" per line and the Settings section lists the products it would change (two short lines
      of intro, the formula behind "?"). On: every product with a priced layer takes its average (`landing_source = 'purchases'`, a
      `product_cost_log` row with source `purchases`), `applyLandingCosts` and the Excel sync leave it alone but keep
      `landing_workbook_amd` up to date; the Cost card says "Purchases" with "Excel: X" beside it; the data-quality check "landing
      without pack data" leaves these products out. Off again: each product gets back the value it had before the ledger (the opening),
      then Excel / the formula recompute it where they can. Nothing in the app writes `landing_includes_import_vat` yet: whoever adds a
      writer for it must replay every arrived purchase in the ledger (their landed costs include or leave out import VAT by it). The below-landing order check reads `products.landing_cost_amd`, so it
      follows the average with no change (warn / approval as before).
      **Release note (owner):** after the deploy nothing changes for product costs; purchases that arrive from now on are counted in the
      shadow and each purchase sheet shows what it would do to the average. When the numbers look right, turn it on in Settings >
      Finance > "Landed cost from purchases" (it says how many products change first). Turning it off puts Excel's figures back.
- [x] **C3** Tap on the landing cost -> "How this cost was built": every receipt (date, qty, supplier price, each cost share,
      landed unit cost), stock before, average before and after. Done 1.684.0: on the Cost card, under the figure, "The cost purchase by
      purchase" (a row of its own: the figure's own tap keeps opening the breakdown) opens the sheet (`views/product/costHistorySheet.js`,
      shell `costSheet.js`; Back closes it): the cost in use; while the switch is off (or no receipt is priced yet) "From purchases it
      would be X — not used yet" and the cost in use stays Excel's; the opening (average before the first purchase, where it came from);
      one card per receipt in chain order (date, purchase number + supplier as a link to `#/purchases?open=<id>` for `canManagePurchases`,
      pieces received, supplier price and each extra cost per piece with the C1 kind labels, import VAT left out struck through, landed
      cost per piece, stock before, "Average: before -> after" or "would move"); a receipt without its USD rate "Needs the USD rate" with
      its pieces only; the average's changes (why, who, when) folded under "Changes". No layers: "No purchases counted yet; the cost is
      Excel's." Server: `GET /api/products/:id/cost-history` (`server/src/products/costHistory.js`; `seesProductCosts`, others 403),
      unrounded, the client rounds once. Decision C-3 made one rule (`costLedger.js excelBesideUntil` / `costHistory.js excelBeside`) for
      the sheet and the Cost card: "Excel: X" beside a cost from purchases for 2 months counted from the LATER of the product's first
      in-app receipt (first layer's `arrived_at`, Yerevan date) and the day the switch was turned on (`landing_from_purchases_since`;
      receipts counted in the shadow do not use up the 2 months; switch off = nothing beside); the text names the last day it is shown
      ("through 14 Feb"); the card no longer shows it after that (its `workbook_amd` field stays for old clients). A receipt whose parts
      per piece, rounded one by one, do not add up to its rounded landed cost says "Rounded to whole dram" (independent review of C3).
- [x] **C4** Opening layer for every product from today's stock and today's landing cost, so the average starts from a true base.
      Adjustable (decision C-2): accountant, CEO and admin correct a product's opening value; every change is logged.
      Done 1.685.0: migration 260 makes the opening explicit. Snapshot on the deploy day: every ACTIVE product without an opening gets one
      (`product_cost_openings.source = 'snapshot'`) = its landing cost that day (Excel or the formula; a cost already from the purchases never: Excel's own figure
      instead; 0 or none = no value, filled at the product's first receipt from the landing cost of THAT moment, as in C2, the row then a
      `first_receipt` one keeping its qty, logged as kind `first_receipt`: independent review of C4) and the stock
      the app knows that day (`qty`, `APP_STOCK_KNOWN_SQL` inlined as of 1.685.0; display only, the chain's stock still comes from each
      layer's `stock_base`, the maths does not change). Openings written by a first receipt stay (`first_receipt`); a product made later or
      inactive that day still gets its opening at its first receipt; a `first_receipt` opening goes with the product's last layer as before,
      a snapshot or corrected one stays. Correction: `PUT /api/products/:id/cost-opening { avg_amd, note, seen_avg }`
      (`server/src/products/costOpening.js`; `canEditCostModel`: admin, CEO, accountant, others 403; whole AMD 1..100,000,000; the
      reason required; `seen_avg` no longer stored -> 409 `opening_changed`, nothing saved): one transaction in the ledger's lock order
      (`lockLedger` with the product, `withTxRetry`, a wait past 10 s -> 409 `busy`), the opening (source `corrected`, who, when, the
      note), a `product_cost_opening_log` row (before -> after, qty, the note, who) and the product's chain replayed (reason
      `opening_corrected` in `product_cost_avg_log`): every average follows; while the switch is on and the cost is the purchases' the
      landing cost follows with its cost history row (opening 1,000 -> 1,500, 20 on the shelf + 20 at 2,000: the average 1,500 -> 1,750).
      Switch off: each product gets back the value it had before the ledger = the opening AS CORRECTED (the correction says what that value
      really was), then Excel / the formula recompute it where they can, as before C4 (so for an Excel product Excel's figure comes back; the
      corrected opening stays the cost only where nothing can price it again). A correction sets the opening's landing source to `opening`
      (new `products.landing_source` value; the Cost card says "Opening (corrected)"), so a typed value put back is never called "Excel"
      (independent review of C4; the app had no label for a hand-set landing cost). "How this cost was built" (`views/product/costOpening.js`):
      the "Start" block always shows (also before any purchase): the average, "Stock at the start", where it came from ("Excel, snapshot 21
      Dec 2026", "Corrected by X, date" + the reason) and, for the three roles, "Correct" (or "Set the opening" when there is none): the
      amount (thousands-aware, the old value as the faint ghost), the reason, Save / Cancel (44 px), the error next to the buttons; a 409
      keeps the typing and names the value now; saved, the sheet comes back with the chain replayed. "Opening changes (n)" folded under it.
      **Release note (owner):** after the deploy every active product has its starting value: today's landed cost and today's stock. If a
      product's starting value is wrong, the accountant, CEO or admin opens the product > Cost > "The cost purchase by purchase" > Start >
      "Correct", types the right value and why; every average after it is recalculated and the change is listed with who and why.
      Deploy window (deploy/deploy.sh migrates, then runs the tests, then restarts the app: the old app serves in between, minutes): please
      do not delete an arrived purchase or move one back from "Arrived" during the deploy; the old code would drop that product's new
      starting value if it was its only counted purchase (it would be taken again at its next receipt, from that moment's landed cost).
- [x] **C5** Net cost = landed average + commission + overhead + taxes from the company cost model (B1); never stored, always computed.
      Done 1.686.0. B2 already computed it for the discount check, special prices, the Cost card, the warehouse and the price list; C5
      takes Excel's own Net Cost (`products.net_cost_amd`) out of everything else. Owner decisions (2026-12-21): (1) the website sync
      (`erp/platformSync.js` `platformProductPayload`) sends the COMPUTED net cost (`shownNetCost` at the default wholesale price, the
      Products page's number) under the same field name `net_cost_amd`, null when unknown; (2) the pivot's "Net cost" and "Stock value at
      net cost" use the computed one: the products source's `net` join is a per-request list of product ids and `shownNetCost` values built
      in JS (like the live debt), no SQL copy of the formula; (3) Excel's own net cost is not needed ("no need it"): `costBasis` loses its
      `excel` basis (no landing cost = net cost unknown, the checks say "No cost data for: ..."), no form has a net cost field (product
      edit, product card; the server ignores one an older app sends), the calculator's "Excel: X", the Cost card's "Net cost from Excel"
      and the Products page's "Net cost looks wrong" banner are gone, the price-list import ignores a "Net Cost" column, and
      `net_cost_workbook_amd` is no longer sent. Every product answer's `net_cost_amd` is the computed number, so a phone still on an older
      app shows it. The Excel sync still writes the column (dropped in E2); special-price history rows keep what was stored then.
- [x] **C6** Purchase costs linked to the cash ledger rows that paid them (unloading 20,000 AMD is typed once: in cash, linked to the purchase).
      Owner decisions (2026-12-21): (1) typed once on EITHER screen: a Cashflow expense under Goods & import gets "For purchase"
      (creates the cost on the purchase), a purchase's extra cost gets "Paid from" (account + date, creates the Cashflow row) or links an
      existing app row; (2) a correction on either side updates both in one save, logged on both, landed cost recalculated (C-6);
      (3) deleting one asks and by default deletes both, "Unlink only" offered; (4) the supplier's own invoice payments are a later step.
      Only app rows (manual / bank) are linked: Excel rows are replaced at every sync while the Cashflow switch is on.

## Phase D. One place for each duplicated fact

- [ ] **D1** Customer owner = sales channel. `customer_channel_history` (customer, channel, from_date, to_date) is the single source,
      `customers.sales_channel` is its current value. Rep <-> channel only in `staff_assignments` (dated). Reports take the channel that
      owned the customer on the document's date. Mismatch report app channel vs Excel channel. Then retire:
      `customers.assigned_manager_id`, `route_distribution.assigned_manager_id`, per-customer `staff_assignments`, `users.position`
      as a channel source, `staff_members.channel` / `commission_channels`.
      Owner decisions (2026-12-22): (1) the APP's channel is in charge; Excel's "Assigned sales rep" is a reference, a mismatch list
      offers "take Excel's" per customer; (2) per-customer rep exceptions end: each such customer is put into a channel once;
      (3) ONE rep per channel per period: the app refuses a second rep on the same channel for an overlapping period (no "share"), and
      arranging channels and reps must be very easy (add, edit, remove, merge channels; give a channel to a rep from a date);
      (4) admin, CEO and sales director may backdate a customer's channel change with a reason (logged); sales managers only from today.
      Today (2026-12-22 map): nothing keeps channel history (a change re-buckets the customer's whole past); `assigned_manager_id` has
      55 server readers (visibility, debt tasks, orders, notifications); pay already works by date (Excel line channel + dated
      `staff_assignments`). The rep of a customer on a day = the rep holding the customer's channel that day: derived, never stored.
      Steps, one PR each:
  - [x] **D1a** History and one-rep rule: `customer_channel_history` (backfilled from today's channel), rep periods per channel
        that cannot overlap (database constraint), a "To sort out" list (overlapping shares, per-customer rows, customers without a
        channel, app vs Excel channel) with one-tap fixes. No screen reads change yet.
  - [x] **D1b** "Channels & reps" screen: add / rename / deactivate / merge a channel, give a channel to a rep from a date (the
        previous rep's period ends the day before), move one or many customers to another channel from a date.
        Owner decisions (2026-12-23): admin, CEO, sales director and accountant open the screen and change things there
        (`canArrangeChannels`); a customer move before today stays admin, CEO, sales director with a reason (`canBackdateChannelMove`);
        rename changes the CODE too (every app copy rewritten in one transaction; Excel is renamed by hand, the screen warns "Excel still
        uses OLD: N lines" until it is); merge = the app moves A's customers and ends A's rep from the day, closes A, Excel renamed by the
        owner; remove only a channel nothing ever used, otherwise close. Every action is logged in `sales_channel_changes` (migration 265).
  - D1c One owner rule (`ownerOn(customer, date)`) instead of `assigned_manager_id`. Owner decisions (2026-12-24): (1) rewrite EVERY
        reader to the channel rule (no auto-filled copy of the column); (2) a customer with no channel, or whose channel has no rep (or
        an unknown / closed channel, or a rep whose login is not active), belongs to NOBODY: reps do not see it, directors and everyone
        who sees all activity do; the offices (`checkin_for_all`) stay open to every rep; (3) preview, then switch: the setting
        `app_settings.channel_owner_live` (default off) changes nothing until admin or CEO switch it on from Channels & reps after the
        preview "N customers would change rep" (grouped by rep, loses / gains). Steps, one PR each:
    - [x] **D1c1** The rule in SQL (migration 281: `channel_holders_on`, `customer_rep_on`, `rep_channel_keys_on`), `customers/owner.js`
          + `ownerRules.js`, the preview card and the switch (logged `owner_live_on` / `owner_live_off`), and VISIBILITY: every reader
          that limits a rep to his customers goes through `customerAccess.js` (list, map, card guard, ERP masking, debt flags, orders,
          check-ins, files, shelf, social, returns, potential, plans, route plans, the rep-scoped reports: ERP payments, customer debt,
          unpaid invoices, Products & liters, the product card's market, the Home totals); the card and the debt statement name the rep
          by channel; a rep's new customer must be in a channel he holds (`channel_required`) once it is on, never an old guess.
          Orchestrator's owner decision (2026-12-24): the switch cannot be turned ON until D1c2-D1c4 ship (`OWNER_LIVE_READY = false` in
          `ownerRules.js`: the API answers 409 `owner_live_not_ready`, the button is disabled and says why); OFF always works.
          D1c4 sets `OWNER_LIVE_READY = true`.
    - [x] **D1c2** Debt tasks, chasers, notifications, the KAD OS contact read the rule: ONE helper in `customers/owner.js`,
          `repOfCustomerSql(alias, params, { day })` -> `{ join, idExpr }` (+ `repOfCustomer(db, id, day)` for one customer). Switch off =
          `assigned_manager_id` as before; on = `LEFT JOIN channel_holders_on(day)` ONCE per query on the customer's channel (today:
          `sales_channel`, another day: `customer_channel_on`), never `customer_rep_on` per row (20k customers: 3.8 s -> 30 ms); the switch
          is read once per call (`ownerLive`, kept 30 s). Readers: debt + reorder tasks and their diagnostics, the data chaser and the funnel
          (Sales Expert picks), the KAD OS order / cancel / wish-back-in-stock notifications, the overdue KAD OS document task, the KAD OS
          contact, a new customer's route plan, market-gap tasks, Data quality and the scorecard's "no owner". No channel = no rep: each
          reader does what it always did for a customer without one. Tests: `ownerReaders.test.js` (isolated).
    - [x] **D1c3** Payment / delivery snapshots take the rep on the payment / delivery day (`customer_rep_on(customer, day)`); anti-fraud.
          Owner decisions 2026-12-28 ("Rep on that day", "Starts tomorrow"): `customers/ownerSnapshot.js` `repOnDay` (switch off = the
          assigned rep, as before; on = the holder by the dated periods, migration 282 `customer_rep_was_on`, else the assigned rep) writes the rep of the delivery's cash (`deliveryCollection.js`, the accountant's "Create payment record"),
          the bank payment from a statement line, typed by hand, or moved to another customer (`payments2/bankPayments.js`, its payment day),
          the owner of a KAD OS order's replacement (`returnReplacement.js`, the day it is made), and anti-fraud's cash-gap window (the rep on
          each delivery's day; a payment counts only for the rep it is credited to) and a customer's complaint (today); a stored snapshot
          never moves when the channel moves later. A channel somebody holds today, given without a day, starts TOMORROW (the give sheet
          and the Staff "Channels & clients" say so); one nobody holds starts today; today or a reasoned earlier day stays possible.
          `ownerSnapshots.test.js`.
    - [ ] **D1c4** Writers (create / edit / bulk assign / offboarding / edit requests / autofill) stop writing `assigned_manager_id`, the
          client screens stop reading it (the card's rep, the edit sheet); flips `OWNER_LIVE_READY` so the switch can go on.
    - Before the switch goes on (review of D1c1, 2026-12-28; each item lands in D1c2-D1c4, none may be left when `OWNER_LIVE_READY` flips):
      - [x] (a) A channel given or moved in the middle of a day moved that whole day's planned customers and pay to the new holder and
            refused the old rep's check-ins of the day. Done (D1c3): a give without a day defaults to TOMORROW when the channel has a
            holder today (today when it has none, else today would belong to nobody), on Channels & reps and in Staff "Channels & clients".
      - [x] (a) follow-up (D1c4 "moves"): a customer move or a merge out of a channel somebody holds today starts TOMORROW by default. It is
            kept in `channel_moves` / `channel_move_customers` (migration 283, `team/channelMovePlans.js`) and applied by the job
            `customer-moves` just after Yerevan midnight (`team/channelMovesDue.js`) with the chosen day in the history, however late it
            runs. Covers Channels & reps move and merge, the channel on the customer card (with the assigned rep named in the same save)
            and approved edit requests. At once: a channel nobody holds, "today" chosen, a reasoned earlier day, a card's first channel
            corrected the day it was given, "Take Excel's" (a correction), and an assigned rep changed alone (the bulk "Assign rep": no
            channel changes). Seen and cancelled on Channels & reps and on the card. A newer change of the customer drops its plan; a
            renamed or merged target is followed; a closed one = not moved, said on the screen. A give or move explicitly dated today
            still moves the whole day: it is the arranger's choice, and the form says so.
            Phones older than the version that ships it (`SHOWS_CHANNEL_MOVES_SINCE`, `customers/channelChangeRequest.js`) change the
            card's channel at once, as before. A plan that fails, or whose chosen rep could not be applied, tells who decided it.
      - [ ] (b) The remaining readers of `assigned_manager_id` as "the rep" move to the rule. Done in D1c2: `field/autoRoutePlan.js`,
            `reports/market/gaps.js`, `orders/appOrders.js` (the KAD OS rep contact), `team/vaghinak/chasers.js` + `funnel.js`,
            `money/debtCollectionTasks.js`, `orders/productWishes.js`, `orders/routes/partner.js`, the order notification in
            `orders/routes/orders.js`, `orders/partnerDocuments.js` (overdue document task), `system/routes/dataQuality.js`,
            `reports/opsReports.js`. Done in D1c3: `orders/deliveryCollection.js`, `orders/returnReplacement.js`, `money/antiFraud.js`.
            Left: the region hand-over in `team/routes/users.js` (D1c4).
      - [ ] (c) Any change to `channel_key()` needs a REINDEX of its two expression indexes (`staff_assignments_channel_key_idx`,
            `customers_channel_key_idx`) in the same migration.
      - [x] (h) Historical rule for snapshots (D1c3): a past payment / delivery is credited by the dated periods only (migration 282
            `customer_rep_was_on`: the channel row and the staff member's employment on that day, no current active / status flags), so
            a rep paused or a channel closed since keeps his past days; nobody then -> the assigned rep.
      - [x] (d) Owner 2026-12-28, "later, with D1c4": `POST /api/orders`, `POST /api/payments`, `/api/wishes` and `POST /api/edit-requests`
            took any customer id with no reach check (a rep could act on another rep's customer by changing the id). Done (D1c4 reach),
            switch off and on: the check-in rule (`customerAccess.js`), a refused write = 403 `customer_not_assigned`, a refused read =
            404; the check comes after `client_ref`, so a resend of what was saved still returns it. Same pattern fixed too: adding a
            customer document (his own orders' papers stay possible), the far-attempt report, the price check, reading wishes and pending
            edit requests, the documents for signature. An id is plain digits or it is refused (`shared/ids.js`: Postgres reads "1_2" as
            12, JavaScript does not; the card opened that way), a rep's own older order may no longer give the customer its Excel code, and
            the maker of a card no longer edits its social pages once it is another rep's. `customerReach.test.js`.
            Money, owner's decision 2026-12-30 (`money/lateMoney.js`, one rule `repStanding`): a payment for a customer who is not the
            rep's now is taken only if he was that customer's rep on the payment day, at most 7 days back (a visit: on the visit's day). It
            waits for approval and is marked where it is approved, with whose customer it is and when it was entered. Everything else is
            refused and stays on the phone; the accountants and the sales director are told once (with the audit line, one transaction; 20 a
            day per rep). Sent again later: if the office recorded that money since (same customer, rep and amount), that payment is the
            answer; if not and the rule now allows it, it is taken and they hear that it is settled. Owner by channel off: by the assigned
            rep's history, kept since migration 284 (earlier changes are not known). Decided against, same day: his own order or a debt task
            as further grounds, and a "record payment" button on a debt task for a covering rep -- the office records such money.
            `lateMoney.test.js`.
            Left as they are: the weekly visit rules and day plans (`PUT /api/visit-plans/rules/:day`, `POST /api/visit-plans`) take any
            customer id (they return no customer data, and area plans hold other reps' customers by design); a check needs a rule for
            plans that already hold a moved customer.
      - [ ] (e) The rep name shown on lists follows the rule before the switch: `money/legacyBalances.js`, `debtBalances`
            `assigned_manager_name`, `orders/creditLimitSuggest.js`, `customers/pinReview.js`, `reports/market/shelfShare.js`, the ERP-id
            duplicate message in `customers/routes/customers.js` (D1c4).
      - [x] (f) Open automatic tasks follow the rep (D1c4 "moves", `team/autoTaskHandover.js`): while the switch is on, the job
            `customer-moves` brings every open debt, reorder, unsigned-document, missing-data, sales-step and market-gap task to the
            customer's rep within a minute of any give, move, merge or Staff change; turning the switch on or off does it at once. One
            message per person; the task's sheet says from whom to whom (`task_handovers`). No rep = the sales director, until a rep
            comes. Switch off = nothing moves, as before. Not touched: people's own tasks, and an automatic one a manager gave to
            somebody by hand, one by one or when a rep is paused (`tasks.follows_rep = false`).
      - [ ] (i) Automatic tasks given by hand BEFORE migration 283: the ones given one by one are recognised by the message the giver sent
            (backfilled); those handed over when a rep was paused or switched off left no trace and follow the rep like the rest. Before
            the switch goes on, look at the open automatic tasks whose person is not the customer's rep and hand again those that must stay.
      - [ ] (g) Tell the owner before switching on: a PAUSED rep owns nothing, so all customers of his channel show as "no owner" and
            the sales director gets one "assign an owner" task for them (by design of the rule).
  - [ ] **D1d** Reports, the pivot and the payments snapshot take the channel that owned the customer on the document's date.
        Reports join customer_channel_history by range (LATERAL / from_date <= day AND (to_date IS NULL OR to_date >= day)), not
        customer_channel_on per row.
  - [ ] **D1e** Writers stop writing the old fields (`assigned_manager_id`, `users.position` as channel, `staff_members.channel`,
        `commission_channels`, per-customer `staff_assignments`); the columns are dropped in E2 one release later.
- [ ] **D2** Route plans: the active set IS the live plan (no copying), one reader for Map, Home and pay, areas are a picker,
      one-off day changes are overrides, visit frequency only on the customer.
- [ ] **D3** Payments: write `customer_payments` directly; drop the copy job and `checkins.amount_collected_amd`.
- [ ] **D4** Debt: live debt in visit priorities and the pivot; Excel debt only as a labelled reference.
      Since 2026-12-21 the live debt also takes off the accountant's customer rows on the Cashflow screen (`liveDebt.js`
      `loadLedgerPayments`): while Excel is in charge the accountant types these payments in the app only, so the Excel debt (and the
      CEO bot's debt figures, read from Excel) never get them until someone types them into Excel.
- [ ] **D5** Targets: app plans are the target; Excel budget is a reference; actuals from order lines.
- [ ] **D6** Promos: `product_promos` merged into campaigns.
- [ ] **D7** People: name and position in one record (`staff_members` for HR, `users` for login).
- [ ] **D8** Constants in code moved to settings (pay-from date, check-in radius, grace days).

## Phase X. Excel stopped (owner 2026-12-24)

The Excel uploads stopped for good: the last workbook reached the app on 2026-12-11 (newest Excel order day 2026-12-09). From then on the
app is the only source of stock, sales and debt. Phase X makes every rule say so; it comes before the rest of Phase D and E.

Owner decisions (2026-12-24):
1. **Pay "sales" basis** from 2026-12-10: app orders with status RECORDED (the accountant marks an order recorded). Excel lines up to
   2026-12-09 stay as they are.
2. **Pay "collected" basis**: one source, the accountant's Cashflow. When the accountant confirms a payment a rep collected, the app records
   it in her Cashflow automatically, so she never types it twice.
3. **Rule: every sale goes into the app**, including the direct and walk-in sales the accountant used to put only in Excel: the accountant
   creates the app order.
4. **Stock baseline**: a full stock count in January sets the real quantities (opening stock, logged). Until then the baseline is the
   Excel stock of 2026-12-11 plus the app's movements.

- [x] **X1** Excel stopped: `app_settings.excel_stopped_at` + `excel_last_order_day` (migration 266, set once from the data, admin / CEO
      can set or clear it in Settings > Integrations > Excel stopped). While set: the stock and debt "not in Excel yet" windows run on the
      stop's clock (purchases, deliveries and payments after it count with no time limit; older ones keep the old rule measured from the
      stop); a customer with no Excel row has an Excel debt of 0 (card, papers, debt lists, order warning, KAD OS); nothing after the stop
      is "missing from Excel" (anti-fraud, reconciler, Cash / Payments / Home counts) and the Excel-age alarms are quiet (workbook push,
      sync freshness, data card, sync card, report badges, the accountant's daily "send the file" task); the workbook push no longer
      repeats daily. One-off review card on the Recorded screen for the unmatched app deliveries of 25.11..09.12 ("Already in Excel" /
      "Not in Excel", logged). Rules: `server/src/erp/excelStopped.js`. Review follow-up: the stop = the first run of the newest workbook;
      every Excel push and "Sync now" refused (423) while stopped; Debt balances, the customer-debt report and the debt tasks take
      customers with no Excel row; items before the stop expire against the moment the stop was set (nothing already expired comes back);
      a stock typed by hand after the stop is that product's new baseline; stock and debt windows start the same day. Second review:
      returns decided after the stop on orders the Excel held lower the live debt (not shown again as a pending credit); a payment after
      the stop is never matched with an old Excel line; the baseline compares with when the goods left the shelf (first packing);
      task auto-complete, the debt statement, visit priorities and credit-limit suggestions read "no Excel row = 0"; Excel's old values
      cannot come back through a switch, a take-Excel or a price hand-back (409); debt tasks close as cancelled when the review (no
      money) settled them and done when any payment cleared the overdue part. The review card also lists the returns decided in the
      window before the stop and never booked: "Already in Excel" stops showing the credit as pending, "Not in Excel" takes it off the
      live debt; the stock side of the return never moves (recorded_at untouched). Third review: "Recorded in Excel" on a return,
      the hand link of an app order to an Excel order (delivered after the stop) and the manual Cashflow / Purchase_IN uploads are
      refused; a stray manual "recorded" after the stop is ignored; the customer list never leaks an office customer's debt to a rep;
      the card, Debt balances and the statement explain the returns part; the review card reloads after every answer.
- [x] **X2** Pay / commission from the app (owner decisions 2026-12-24; nothing changes while the Excel is live): sales = the Excel's
      lines up to its last order day + RECORDED app orders counted on their DELIVERY day (Yerevan) for the rep holding the customer's
      channel that day (a late recording may add to a past month: accepted), not held by the Excel, not 10000, also orders answered "Not
      in Excel" on the review card; returns come off in the RETURN's month, also a return decided after the stop on a sale the Excel holds;
      a replacement counts only when its return comes off (appSales.js rule); only the orders the asked days need are read
      (`money/paySales.js`). Collected = the Cashflow "Oil order" rows only, cash and bank / card; a row without a Sales Rep (after the
      stop day) counts for the customer's channel that day; a bank statement row added for a customer gets that channel. The automatic
      Cashflow row (migration 267: one SQL rule `payment_cash_row_ensure`, used by `money/paymentCashRow.js` and the backfill;
      `payment_cash_links`, `payment_cash_checks`, `cash_entries.customer_id`, origin `app`): on ANY approval of money the Excel never got
      (made after the stop, or approved after it or in the 14 days before it and not in the Excel; the backfill runs again whenever the stop is set), dated on the payment day, on the channel's cash desk. Never a guess:
      her ONE identical hand-typed row (never a bank row) typed after the payment (same customer and amount, day..day+5) is adopted; any other row around the day with a part still free puts the payment on "Check with Cashflow" (Cashflow screen card: "Already in Cashflow" links her rows, several rows for one
      payment or one row for several, or "Add a row"); typing an Oil-order row an app payment already holds asks "a second payment?"
      (409 `twin_of_payment`). Return to pending / reject / delete / a purged user removes the app row (her rows only unlinked); voiding
      only the new module's copy of a recorded payment is refused. Linked rows are read-only ("from payment"). Live debt pairs through the
      links first and reads rows by `customer_id` too. Still open: the data card's "customers_no_erp_id" will grow.
- [x] **X3** Debt tasks, visit priorities, KAD OS payments and the card from the live debt (owner decisions 2026-12-25; nothing changes
      while the Excel is live): an app order is overdue by ITS OWN payment term (`orders.payment_term_days`, 0 = on delivery) from its
      delivery day, the customer's term only when it has none (the Excel's opening balance keeps the customer's term), so the debt tasks,
      holds, statement, Debt balances and visit priorities follow (`liveDebt.js` / `debtAging.js`). One payment history
      (`money/customerPayments.js`) = the live debt's OWN list of payments (liveAdjustments: a pair -- a bank payment and her row for the
      same line, a rep payment and its row, any X2 link -- is one entry, as her row; the cut is the stop MOMENT, her row typed after it is
      never taken as an old Excel line) + the Excel lines up to the stop day; rep payments waiting for approval are listed "not confirmed";
      "last payment" (card, list, Debt balances, task title) is the newest confirmed one. Money since a task / since an order (task closing,
      downpayment chaser) is read from the same list. Used by KAD OS (balance and `/payments`, customers without an ERP id too), the card's
      "Payments received" (a rep keeps seeing their own collections, as her row) and last payment, the customer list,
      Debt balances and the debt task title. KAD OS "not confirmed yet" = delivered-not-recorded app orders + pending rep payments, as of
      now. The card shows the full debt tile for a customer with no Excel row, the Excel's "Data error" bucket is no longer read, the gap
      reads "since Excel stopped", a recorded app order is the card's newest order and the map popup's last order. Visit priorities and
      reorder follow-ups count the app's orders inside the live debt's window (order days, value; last order = the newest app order); the
      order rhythm is rebuilt daily, in one transaction, from the Excel's + those app order days. Debt tasks close on her Cashflow rows and on bank payments adding up to the 20,000 threshold; the workbook-payment
      step is off; diagnostics count only the customers overdue on the live debt. Downpayment chaser counts bank payments and her rows.
      Statement: "data as of today", file named by the app id without an ERP id. Website mirror: the live debt; every push sends products and customers; a
      live-debt failure fails the push and the next one retries; a daily push while stopped. Speed: the live debt matches payments
      per customer (`planMatchesByCustomer`, same result): 2,000 customers 22 s -> 0.7 s, 10,000 about 3 s. Vaghinak's
      missing-data chaser also takes customers without an ERP id who have an app order. ERP codes stay required (X3b next).
- [x] **X3b** ERP code required: after an order is submitted for a customer without one, the app suggests the next free code (accept or
      type another); an order cannot be confirmed without it (owner 2026-12-25).
- [x] **X4** Stock count sets the stock (owner decisions 2026-12-26): only the OPENING month's count (`app_settings.opening_count_month`,
      default 2027-01-01, admin / CEO in Settings next to "Excel stopped"), counted with the normal monthly spread, becomes the stock, and
      only while the Excel is stopped; every later month stays report-only. Admin, CEO or the accountant (`canApplyStockCount`) see per
      product the app's stock at the count, the counted number, the difference in pieces and AMD (x landing cost), "recount needed" and
      "applied" (stock count > Month), and tap "Apply to stock" (chosen or all ready) after a confirm with the total difference. A product
      is ready once counted after the Excel stop, its day closed, no recount needed and its stock not typed by hand after the count; applying sets
      `products.stock_qty` = counted and `stock_changed_at` = the counted moment (the phone's own time for a count sent later, clamped to
      that day), so what moved between counting and applying still counts (`orders/stockBaseline.js`, logged per product in
      `stock_baseline_log`, migration 269). The count is compared with the app's stock AS OF the counted moment (`expectedAsOf`), so the
      approver's difference is exactly what Apply changes. A difference above 10 pieces OR 50,000 AMD (Settings) must be counted again on a
      later day first (only while Excel is stopped; the first count kept; a same-day correction is checked again, no recount). The opening
      month cannot start before the stop's month and is fixed once a count is applied (the limits stay editable). A hand edit of a product's stock is logged too; "Excel live
      again" is refused once a count is applied. Demand: while stopped the demand model weeks, sales by month, the warehouse 30 / 90 days,
      purchase suggestions and the product card's sales a month also take the app's own deliveries (`products/appDemandLines.js`, the
      sales totals' rule `reports/appSales.js`, net of returns) and count back from today; live mode unchanged. Speed: a pre-filter on the
      order's last change skips the history lookups of orders inside a baseline (2,000 products, 300,000 lines over a year after the stop:
      products list stock figures 2.1 s -> 0.9 s after a full apply, 4.3 s -> 4.8 s before any baseline; deliveries after the baseline still add up over time). Also: the
      purchase chaser is silent for invoices dated after the stop; Vaghinak's "similar shops buy this" uses free stock (owner's wish; this one also changes live mode). A recount may
      also be made in the first 7 days of the next month (saved on the opening month's row); after that it stays "recount needed",
      report-only, never applied.
- **X5** Reports and team KPIs from app data, in three steps:
  - [x] **X5a** Team results (owner decisions 2026-12-27): plan vs actual, the month close, a rep's "my progress" (`/me`, My
        performance) and Ask KAD `plan_vs_actual` count sales on the RECORDED basis exactly as pay (`money/paySales.js`: the Excel's
        lines up to its last order day + recorded app orders on the delivery day by the customer's channel that day, returns in the
        return's month, the replacement rule); collected = the Cashflow "Oil order" rows. Delivered-not-recorded orders show apart as
        "pending sales", rep payments no Cashflow row holds yet (waiting for approval, or held on "Check with Cashflow"), netted per customer against
        the free part of her candidate Cashflow rows around them, shared out once over all the customer's waiting payments, oldest
        first, as "pending collected" (also Home's tile, which opens the payments list on "Not in Cashflow": pending or held) (both with a drill-down list). One Map per month
        and request (`reports/teamActuals.js`, five grouped queries, never one per channel). Only months from the Excel stop month on,
        while stopped; earlier months and live mode read `sales_performance` as before. The stop month says "Excel to {last day} + app
        from {next day}". The month close stores the Map's sales / collected, the Excel and app parts and the "Not in this total" directions
        (migration 270, with an index on the trimmed customer ERP id). A rep's `/me` year reads one set of directions (My performance's). A month closed on the Excel's figures keeps
        them ("Closed on Excel figures"); a second close at the same moment is refused (409). Home keeps
        the delivered sales and adds collected this month (Cashflow); its "payments not in Excel" tile becomes "rep payments waiting for
        approval"; the company dashboard keeps the delivered sales, its collected is the Cashflow's for stopped months (the preview
        card's % against all sales). Data quality: no 45-day "no Excel sync" alarm while stopped. No close guard (owner waits to
        close December until this ships).
  - [x] **X5b** Management reports from app data, only while the Excel is stopped (live mode unchanged). Sales / volume / demand on
        the DELIVERED basis (owner 2026-12-24: `reports/appSales.js`, imported, unchanged), each counted order with the customer's
        channel on the delivery day, its pieces (`ITEMS_SQL`) with the product's brand and landing cost (`reports/appSaleLines.js`, the one
        helper); collected = the Cashflow "Oil order" rows (`PAY_COLLECTED_SOURCE_SQL`). Overhead: the 1 Jan run no longer waits for an
        Excel line (sales "landed" while stopped), sales / litres / sales by direction per month + the app. Expense watch: month sales +
        the app. Products & litres: app deliveries are sold (month, channel, brand); only confirmed / packed stay "pending"; "Sales up
        to {today}". Monday brief KPI: sales, litres, orders, active customers + the app, profit at the current landing cost (an order
        with a piece without one is left out, like such an Excel line), collections from the Cashflow, data through today. Sales vs
        budget: stopped months from the team results' month (`teamActuals.js` monthActuals, recorded basis as plan vs actual; budget =
        the Excel's, else the approved plan's target). Brand volume and the Company dashboard's brand litres: + the app's litres by
        channel and brand. Today / This week on the Company dashboard: computed from the Excel lines + app deliveries + the Cashflow
        (`dashboard=1`, the snapshot's field names; the Daily management report itself still reads the bot's snapshots). Dead stock: last
        sale also from the app's demand lines; win-back lapsed and Ask KAD lapsed customers count app orders (`appOrderDaysSql`); Ask KAD
        sales + the app (money split over the pieces by quantity x unit price). `reports/appMonthReports.js` holds the month / day
        reports. Not done: price realization (needs a per-line price; stays on the Excel's lines). Still to check on production data
        (review of X5a): the "Sales Director" exclusion (outside-plan list, leaderboard) and the director's `/me` = every direction the
        sales director owns -- what the Excel's "Sales Director" block really summed (the owner does not know).
  - [x] **X5c** split in two PRs (owner 2026-12-27: credit on delivered net of returns; usual order = delivered only; Payments report =
        everything the debt counts; delete the false funnel moves).
    - [x] **X5c-B** Vaghinak funnel / next steps count delivered app sales; the false downward moves logged since 10 Dec are repaired once
          by the sales-funnel job (permanent `x5c_repaired_at` marker, only moves before it; orphan up moves fixed; stage and since
          restored). Usual order / repeat / Frequent / ordered products = delivered only (net of returns); customer sales history lists
          app deliveries (badge "App", old phones keep the old shape without `?app=1`); margin, product card monthly quantity,
          volumeActuals, pivot sales source include app pieces; the customer card computes only its own app sales (`appSales` customer
          scope, identical results).
    - [x] **X5c-A** Credit-limit suggestion = Excel + delivered app sales net of returns (also returns after the stop on Excel orders),
          floor 300,000, count = list. Debt as of a date after the stop (`money/debtAsOf.js`): the live debt with what came after the day
          undone (deliveries, payments dated when paid, returns), frozen credit netted; as of today = the live list. Payments report
          (renamed "Payments"): everything the debt counts, by kind (Cashflow, bank, card, rep, Excel up to the stop). Legacy balances,
          last payment (the later of the payments and the Excel's own date) and last order / 12-month orders from the app.

## Phase E. Remove what nothing uses

- [ ] **E1** Usage audit: for every table and column, who writes it, who reads it, rows, last write. List of candidates to the owner.
- [ ] **E2** Drop approved candidates (after one release as unused), legacy columns first (`customers.category`,
      `products.net_cost_amd`: C5 stopped every read of it on 1.686.0, only the Excel sync (`erpSync.js` / `erpTransform.js`), the demo
      seed and `roleRedaction.js` still name it; drop it with those after one release, `route_distribution.assigned_manager_id` after D1). From B1: `app_settings.landing_usd_rate`
      and `landing_cost_rates` (nothing reads them since 1.674.0; `costModelStore.js` still writes a copy, remove that too) and the old
      `PATCH /api/settings` fields `landing_usd_rate` / `landing_rates` once no phone runs a client older than 1.674.0.

## Open questions for the owner (defaults are used until answered)

1. Channel change mid-month: documents dated before the change stay with the old channel. Default: yes.
2. ~~Shared cost distribution defaults as in the Phase C table.~~ Answered 2026-12-20: yes, with import VAT included (decision C-5).
3. ~~Sales below the new average cost after a dearer receipt: warn only (as today).~~ Answered 2026-12-20: yes (decision C-7).
4. Short or over delivery (80 of 100 pieces came): the supplier's price per piece stays the invoice's, and the purchase's extra costs
   (freight, customs, import VAT ...) of that line are carried by the pieces that came, so none of them falls out of the ledger
   (80 of 100 at 1,000 dr + 8,000 dr freight = 1,100 dr a piece). Default in C2 (1.683.0); to confirm with the owner.

## Done log

(one line per merged step: date, PR, version)

- 2026-12-17 A1 Excel sync switches, PR #786, 1.671.0
- 2026-12-17 A2 From-Excel lock on edit forms, PR #787, 1.672.0
- 2026-12-17 A3 differences screen with "take Excel's" per record, PR #788, 1.673.0
- 2026-12-17 B1 company cost model on the server, PR #789, 1.674.0
- 2026-12-18 B2 discount and price checks cover products without an Excel net cost, PR #790, 1.675.0
- 2026-12-18 B3 product Cost card with breakdown, source, edit and history, PR #791, 1.676.0
- 2026-12-18 B4 litres from size_l everywhere, honest margin/markup labels, input limits, PR #792, 1.677.0
- 2026-12-19 B5 overhead items re-measured monthly from the cash ledger, freeze, 25 % confirmation, PR #793, 1.678.0
- 2026-12-19 B6 "Propose this price" from the calculator -> CEO / admin approval -> app price with Excel price sync off for that product, PR #796, 1.680.0
- 2026-12-20 C1 extra costs on a purchase (kind, amount, currency, rate, distribution), exact allocation, landed cost preview, PR #798, 1.681.0
- 2026-12-20 C1 follow-up: line weight on the purchase form, "Type their weight", line weight / count kept on their own line through an edit, thousands in piece counts, PR #799, 1.682.0
- 2026-12-20 C2 cost ledger: moving average landed cost from arrived purchases, replay on edits and later costs, shadow mode and the Settings switch, PR #800, 1.683.0
- 2026-12-20 C3 "How this cost was built": every receipt behind a product's landed cost, Excel beside for 2 months from the switch-on, PR #801, 1.684.0
- 2026-12-21 C4 explicit opening value per product (deploy-day snapshot), corrected by accountant / CEO / admin with a reason, replay and log, PR #802, 1.685.0
- 2026-12-21 Fix (not a plan step, ahead of D4): the accountant's customer payments typed on the Cashflow screen lower the live debt everywhere until the Excel shows the money, never twice (owner: "the debt balance doesn't change at all"), PR #803, server only (app 1.685.0)
- 2026-12-21 C5 net cost always computed from the cost model: website sync, pivot Net cost and Stock value, duplicates list; Excel net_cost_amd no longer read; no landing cost = cost unknown (owner: "1. yes 2. computed 3. no need it"), PR #804, 1.686.0
- 2026-12-21 C6 purchase extra costs linked to the Cashflow rows that paid them, typed once on either screen, a correction updates both and recalculates the landed cost, delete asks (both / unlink), PR #819, 1.687.0
- 2026-12-22 D1a customer channel history (dated, kept by a database trigger), one rep per channel per period (database rule, "share" refused, blocking periods can be ended in one tap), "To sort out" API, PR #820, 1.688.0
- 2026-12-22 D1a follow-up: the accountant may also end a blocking channel period on Staff (owner), and the channel history records who made a customer-card or approved edit-request change (migration 264, Codex review of #820), PR #821, 1.689.0
- 2026-12-23 D1b Channels & reps screen (#/channels): cards with the rep now and customers, give to a rep from a day, move customers, rename (code too, Excel warning), merge, close / reopen, remove only when never used, To sort out list; `sales_channel_changes` log (migration 265); also a deleted manager's tasks never go to another manager deleted at the same moment (taskHandover lock), PR #822, 1.690.0
- 2026-12-24 X1 Excel stopped: the stop's clock for stock and debt (after the stop counts for good), no Excel row = debt 0, no false "not in Excel" / Excel-age alarms, workbook push once per file, one-off review of 25.11..09.12 deliveries (migration 266), PR #826, 1.691.0
- 2026-12-24 X2 pay and commission without Excel (recorded app orders on the delivery day, returns in their month, collected = Cashflow only) and the automatic Cashflow row of an approved payment (migration 267), PR #827, 1.694.0
- 2026-12-25 X3 debt chasing, payment history and the customer card from the app (overdue by the order's own term, one payment history, KAD OS not confirmed = unrecorded deliveries + pending payments), PR #829, 1.696.0
- 2026-12-26 X3b ERP code required: no Submit or Confirm without a code (409 erp_id_required, the reason and "Give a code" next to the button); while the Excel is stopped the next free 5-digit code is offered after an order (give / type another / later), while it runs the Excel's code is typed; codes are 5 digits or known to the Excel (create, edit, give); giving a code submits the waiting drafts the giver could submit by hand (credit never self-approved; other placers told), the office is told once a day when a rep cannot give one; "No Excel code" on the card; every code given or changed logged (migration 268), PR #830, 1.697.0
- 2026-12-26 X4 the opening stock count sets the stock (Apply by admin / CEO / accountant, recount above the limits, logged; migration 269) and demand from app deliveries while Excel is stopped, PR #831, 1.698.0
- 2026-12-27 X5a team results from app data (plan vs actual, month close with Excel / app parts, my progress, Ask KAD plan_vs_actual on the recorded basis as pay; pending sales and pending rep payments apart; Home collected from the Cashflow; migration 270), PR #836, 1.707.0
- 2026-12-27 X5b management reports from app data while the Excel is stopped (overhead 1 Jan run does not wait, expense watch, Products & litres, Monday brief KPI, Sales vs budget, Brand volume / brand litres, Today / This week, dead stock, win-back, Ask KAD sales / lapsed; delivered basis, collected from the Cashflow), PR #845, 1.711.0
- 2026-12-27 X5c-B screens from app data while the Excel is stopped (Vaghinak funnel + one-time repair of false moves, usual order delivered only, customer sales history, margin, product card, volume potential, pivot; customer-scoped app sales), PR #850, 1.713.0
- 2026-12-27 X5c-A money from app data while the Excel is stopped (credit-limit suggestion, debt as of a date, Payments report by kind, legacy balances, last payment / last order), PR #851, 1.720.0
- 2026-12-28 D1c1 owner by channel: rule (migration 281, one definition for the rep of a customer on a day), preview card and Switch on / off for admin and CEO on Channels & reps, visibility through customerAccess.js for every reader of a rep's own customers (and the rep-scoped reports), channel_required for a rep's new customer when on, Switch on held back until D1c4 (409 owner_live_not_ready), PR #863, 1.726.0
- 2026-12-28 D1c3 rep on that day: payment and delivery snapshots (delivery cash, bank payments by line / by hand / customer changed, replacement order owner) and anti-fraud (cash gap, customer complaint) take the rep who held the customer's channel on the payment / delivery day by the dated periods (migration 282, item (h)) when owner by channel is on (off unchanged), a payment counts in the cash gap only for its own rep, and a held channel given without a day starts tomorrow (plan item (a)), PR #871, 1.731.0
- 2026-12-28 X4 follow-up (owner): products not counted by the opening month's last working day are counted in the next month's first 7 working days ("Left from January") and applied as opening counts; the last-day recount uses the same window; late offline and Sunday counts close and apply; February plans none of them twice (Excel stopped only), PR #867, 1.727.0
- 2026-12-28 D1c2 readers that act for a customer's rep read the owner rule (one helper `repOfCustomerSql`, joined once per query: 3.8 s -> 30 ms on 20k customers): debt and reorder tasks, data chaser, funnel, KAD OS order / cancel / wish / overdue-document notices and tasks, the KAD OS contact, a new customer's route plan, market-gap tasks, the "no owner" checks; off = as before, PR #868, no client change
- 2026-12-29 D1c4 reach (plan item (d)): a rep is refused on another rep's customer on every write and read that takes a customer id (orders, payments, wishes, edit requests, customer documents, far attempts, price check, documents for signature), owner by channel on or off; money is taken for a customer who is not his now only if he was its rep on the payment day (7 days back; owner 2026-12-30) and marked for the approver, other refused money is told to the office once and never recorded twice (migration 284); an id like "1_2" no longer opens a card; other roles, offices, own older orders and resends unchanged, 1.736.0, PR #876
- 2026-12-30 D1c4 moves: a customer move or merge out of a held channel starts tomorrow (planned, applied just after midnight with the chosen day in the history, seen and cancelled on Channels & reps and the customer card; migration 283), and open automatic tasks follow the customer's rep while owner by channel is on and when the switch is turned, PR #874, 1.735.0
