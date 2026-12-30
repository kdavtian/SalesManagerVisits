# Isolated tests

`isolated-tests.txt` lists the test files that change or read state EVERY other test can see:
- the single `app_settings.bonuses_enabled` switch (ten bonus files: search `setBonusesEnabled` / `bonuses_enabled`),
- lockdown (locks every request), the ERP sync (TRUNCATEs `erp_customer_data`), the route-plan sets (one global active plan rewrites every
  rep's rules), Vaghinak's engine tick (scans the whole database),
- company-wide totals read as a before/after difference (`dashboardKpis.test.js`: the Home KPIs sum every order line of the month, so
  another file adding a line at the same moment changed the difference; CI 2026-10-28).
- the automatic-task runs over the whole database (`taskAutoComplete.test.js`: its debt task is created with the OLDEST sales director as
  creator, which can be another file's temporary user; `tasks.creator_id` is ON DELETE CASCADE, so that file's clean-up deleted the task
  and the test found none; local CI 2026-10-29). `debtCollectionTasks.test.js` the same way: its tasks go to "the sales director" of the
  whole database, which can be another file's temporary user deleted mid-run (`tasks_creator_id_fkey` errors, CI on PR #519).
- `orderReturns.test.js`: a cancelled packed order gives its put-back task to the OLDEST active warehouse manager of the whole database, which
  can be another file's temporary user; `tasks.assignee_id` is ON DELETE CASCADE, so that file's clean-up deleted the task and the test
  waited for it in vain ("condition not met in time", CI on PR #787; reproduced by deleting such a user mid-run).
- `excelDifferences.test.js` (plan step A3): turns the company-wide Excel sync switches on and off (like `excelSwitches.test.js` and
  `excelLock.test.js`) and compares the differences list's totals with counts over every product and customer of the database.
- `excelBalanceHandoffs.test.js`: switches the one `app_settings.excel_balance_mode` and moves `payments_cutover`, which every payments test reads.
- `costModel.test.js` (plan step B1): saves the company cost model (`app_settings.cost_model`, one row for the whole database); every save
  recalculates the landing cost of every product and changes the net cost that every discount check and special-price review reads.
- `productCostCard.test.js` (plan step B3): saves the company cost model (every product's landing cost moves), turns the Excel sync
  switches on and off and runs Excel syncs (which replace whole Excel mirror tables), to check the product cost history on each path.
- `salesStrategy.test.js`: writes this week's Sales Expert pick, the strategy reports and runs (one per week for the whole database), which the
  weekly-picks test of `salesFunnel.test.js` counts as "already picked this week".
- `speedBudget.test.js` (step 12): fills its database with 4,000 customers and 60,000 order lines to time the busiest endpoints; the
  data would change other files' counts and slow them down.
- `ownerByChannel.test.js` (plan step D1c1) and `ownerSnapshots.test.js` (D1c3): switch `app_settings.channel_owner_live`, the one setting that decides whose customers every
  sales manager sees; another file's rep would see a different list while it is on.
- `customerReach.test.js` and `lateMoney.test.js` (plan step D1c4, item (d)): switch the same `channel_owner_live` on and off.
- `ownerReaders.test.js` (plan step D1c2): switches the same `channel_owner_live` and runs the whole-database jobs (debt and reorder tasks,
  Vaghinak's data chaser, the data scorecard) whose counts it checks exactly.

They never share a database with other files: `scripts/run-isolated.sh` gives EACH listed file a fresh database of its own (migrated, dropped
again after a pass, kept after a failure) and runs five at a time, so they neither disturb nor wait for anybody; the time is that of the slowest
file. The test code is unchanged. CI (`.github/workflows/ci.yml`, job `isolated`) and `scripts/local-ci.sh` both read this one list, and the shards
run every test file that is NOT in it.

Adding a test that does one of these things? Put it in the list. A failure that appears in only ONE place, with a foreign-key error or a wrong
count that no other run shows, is almost always this: find what global state it touches and list the file; never skip the test.
