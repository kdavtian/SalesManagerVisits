# Cashflow module (owner, 2026-10-23)

The Excel **Cashflow** sheet (table `Cash`: one row per money movement) lives in the app too. Phase 1: Excel stays the source, the app mirrors it.

## Data
- `cash_accounts` (the sheet's `Source`: Cash, Cash YVN, EvocaBank AMD, ABB Bank USD, Evoca Credit Line ...; names compare case-insensitively, `Evocabank AMD` = `EvocaBank AMD`).
- `cash_categories` (the sheet's `For`) with a **kind**: `income` (Oil order), `expense` (Purchase, Customs, Tax, Salary, Fuel, ...), `owner` (Divident, Personal, Armen Loans, Investment), `internal` (To bank, Exchange, Transfer, Balance, Credit Line, Poxarutyun, Veradarcvox). **Internal moves are never counted as money in or out.** A category the sheet invents is created as `expense` until classified.
- `cash_entries`: signed `amount` in `currency` (AMD / USD), `fx_rate` (USD rows), `amount_amd`, `erp_customer_id` (Oil order rows) or `ref` (other rows: plate, model...), `info`, `sales_rep`, `transaction_id`, `origin` (`excel` | `manual` | `bank`).
- `cash_syncs`: every refresh (who / how many rows).

## How the ledger gets in (both replace ONLY the `origin = 'excel'` rows; manual rows stay)
1. **Bot**: after its usual Field Visits sync the bot (`work/sync_field_visits.py`, repo castrol_ceo_report) posts every sheet row to `POST /api/erp-sync/cashflow-ledger` (header `X-Sync-Key`, body `{ "rows": [{date, amount, currency, for, id, source, info, currency_rate, amount_amd, sales_rep, transaction_id, excel_row}] }`).
2. **Upload**: Cashflow -> "Import Excel" (admin / CEO / accountant) reads the workbook's `Cashflow` sheet (header row found by its labels).

## Balances
Per account and currency: `SUM(amount)` up to the chosen date. They match the sheet's own control-panel balances (`SUMIFS(Cash[Amount], Cash[Source], x, Cash[Currency], c)`): verified on the 2.1.1 workbook (10 of 11 sources exactly; Cash YVN differed by one 50,000 row, probably a stale cached value in the sheet).

## Who
Read: admin, CEO, operations director, accountant. Import / change: admin, CEO, accountant. (Salaries are in this ledger, so no sales roles.)

## Add / edit in the app (phase 2, 1.391.0)
Admin / CEO / accountant: **Add** on the Cashflow screen (direction In / Out + a positive amount, date, currency + USD rate, account, category, customer ID for "Oil order", sales channel, note; new accounts / categories can be created in the form). Tap a row made in the app to edit or delete it. Rows that came from Excel are read-only while Excel is the source (the next refresh replaces them); rows made in the app (`origin = 'manual'`) are never touched by a refresh. Salary: pick the Staff person and the month and the note becomes `<position> YYYY MON`, which is what Staff matches payments on.
Risk (shown behind the "!"): the same movement entered in both Excel and the app is counted twice, until Excel is switched off.

## Not yet (next phases, owner's list)
- Switching Excel off (stop the bot push / upload, Excel rows become editable) -- waits for the owner's decision, because customer debt and the CEO bot still read the workbook.
- Bank statements (CSV / Excel) from the Telegram group -> automatic entries (`origin = 'bank'`) with matching to customers and duplicate detection.

## Bank statements (phase 3a, 1.398.0, migration 146)
Excel stays the main ledger for now, so a bank line and its Excel row are the **same money**; the statement is reconciled, never added blindly.
* **Upload** (Cashflow -> Bank, accountant / CEO / admin): pick the bank account and the statement file (CSV with `,` `;` tab or `|`, UTF-8 / UTF-16 / Windows-1251, or `.xlsx`). The header row is found by its words (English, Armenian, Russian: Date, Amount or Debit / Credit, Description, Counterparty, Reference, Currency, Balance); when it is not recognised the sheet asks which column holds what. A preview shows the lines, the period and how many are already imported; nothing is saved until "Import".
* **No double import**: every line keeps a hash (account, date, amount, currency, reference, text, balance, and its order inside the file); importing the same or an overlapping statement again skips the lines already kept. Lines in another currency than AMD / USD are skipped and counted.
* **Reconciliation** (computed from the current ledger every time, because the Excel refresh replaces its rows): a line is **matched** when the ledger has a row of the same account, the same signed amount and currency within 3 days (nearest date first, every row used once). Matched ledger rows show a green "bank" mark. Lines with no row are **To check**: *Add to Cashflow* makes a manual row (origin `bank`; the category is chosen, the customer ID optional) or *Ignore* (can be reopened). If the Excel row arrives later, the line turns into a match by itself. The red number on "Bank" is the count of lines to check.
* API: `POST /api/cashflow/bank/preview|import`, `GET /bank/lines`, `POST /bank/lines/:id/add|ignore|reopen`.
* Phase 3b (next): the bot picks the statement up from the Telegram group and posts it to the same import (owner: "now upload in the app and then automatically to Telegram").

## Categories as a tree (1.527.0, migration 193, owner 2026-11-07)
Model: the direct-method cash flow statement (IAS 7). A row is **IN / OUT / Transfer -> category -> subcategory**.
* **Categories** (`cash_categories.is_group`): Customer payments, Other income (IN) · Goods & import, Taxes, Payroll, Running costs, Equipment (OUT) ·
  Loans & interest, Owner (IN and OUT) · Transfers between accounts (Transfer: never counted as money in or out). Each has a `direction`
  (in / out / both / transfer) and a cash flow `section` (operating / investing / financing / owner / internal); its subcategories follow both.
* **Subcategories** are the Excel "For" names (Oil order, Purchase, Customs, Fuel, Salary, ...), so the bot's ledger lands where it did. A name the
  Excel invents goes to **Unsorted** until the admin places it.
* **Admin / CEO** (`canManageCashCategories`, Cashflow -> Categories): add a category or subcategory, rename, note, move a subcategory, change a
  category's direction / section, remove. Removing a category with rows (or subcategories) asks where they go; the removed or old name is kept
  in `cash_category_aliases`, so the Excel rows that still carry it land in the new place. "Oil order" and "Salary" are read by the app
  (payments, commission, payroll): they can be moved and noted, not renamed or removed.
* **Add a row**: In / Out / Transfer (a transfer then asks: into this account or out of it) -> category -> subcategory (the list opens by
  itself when there is a choice; "New subcategory..." adds one under the chosen category).

### Excel clean-up proposal (owner decides)
1. Give the Cashflow sheet's `For` column a dropdown with exactly the subcategory names above (typos then cannot create new categories).
2. Rename the unclear names, in the app (the Excel keeps working through the aliases) and then in the Excel: `Divident` -> Dividend,
   `Poxarutyun` -> Loan received (short-term), `Veradarcvox` -> Refundable deposit, `Balance` -> Opening balance correction.
3. Keep the credit line as an account (`Evoca Credit Line`) and record drawdowns / repayments as transfers; interest as `Interest`.
4. Give `Source` a dropdown too (EvocaBank AMD / Evocabank AMD are the same account written two ways).

### Names in two languages (1.714.0, migration 275, owner 2026-12-27)
`cash_categories.name` stays the key and the English name (the Excel, payments, payroll and purchase costs read it); `name_hy` is what an
Armenian screen shows. The admin / CEO edits both in Cashflow -> Categories; "Oil order", "Salary" and "Goods & import" keep the English one.
Every answer with a category carries `category_names`; a screen words a category through `catName()` (`client/public/js/cashCategoryNames.js`).
The Pivot report still shows the English names (saved pivots filter by them).

### Tender deposits (1.716.0, migration 276, owner 2026-12-27)
A deposit paid for a tender comes back, so it is money to get back and never a cost. `tenders` holds the tender's ID, who holds the money, the
result (waiting / won / lost) and the return date (lost: 7 days, won: chosen); its Cashflow rows carry `tender_id`. Everything is done in
Cashflow -> Tenders (`views/tenders.js`, `money/tenders.js`, `/api/cashflow/tenders`): pay, returned (parts too), not coming back (moves what is
left to the expense "Lost tender deposit", on no account because no money moves; undone there, both rows together), a bank guarantee (no money moves, only its fee is an expense).
Owed = the rows of the category "Tender deposits" (kind internal). An existing row joins a tender by its category in Edit; an Excel row by "This
is a tender deposit", once the Excel stopped, by management. Job `tender-late`: a task for the accountant when the date passed, for the admin 7
days later, once per date.
