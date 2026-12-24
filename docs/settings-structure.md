# Settings structure (1.405.0)

Owner brief (2026-10-24): "rearrange settings and admin part from 0 ... Apple iOS and macOS styles and structure".

## Structure
Two tabs (only people with an admin-type role see the second): **Personal** | **Administration**.

| Tab | Page id | What it holds |
|---|---|---|
| Personal | `p-account` | profile card, phone, change password, sessions, (log out) |
| Personal | `p-appearance` | dark mode, language, efficiency mode, text size |
| Personal | `p-notifications` | push on/off + per-type preferences |
| Personal | `p-data` | sync status, refresh, offline storage, map tile cache |
| Personal | `p-about` | version, check for updates, user guide |
| Administration | `a-team` | Team management, notification defaults, Home quick actions |
| Administration | `a-sales` | plan approvals, edit requests, check-in limit / distance / visit frequency / skip-recent, channel owners, pin review, driver arrival |
| Administration | `a-finance` | reports management, product catalog, company profile, landing-cost switch, the company cost model (row "Cost model": admin, CEO, accountant; the same editor as the calculator's rates sheet, with who changed it last and the history; plan step B1, 1.674.0, replaced the USD-rate and landing-rates forms), "Landed cost from purchases" (the cost ledger switch, same roles, plan step C2, 1.683.0), financial exports |
| Administration | `a-bonuses` | bonuses on/off + message, challenges, reward claims, points closeout |
| Administration | `a-integrations` | Excel sync (the 17 switches, admin / CEO), KAD AI (Ask KAD) on/off + monthly cap, KAD OS perks and campaigns |
| Administration | `a-security` | app lock code, calculator disguise, session management, emergency disconnect |
| Administration | `a-system` | system health (Excel sync, AI test), data quality, notification delivery log, client error log |

A category is listed only when the user's role may use something in it (`PAGES[].show` in `client/public/js/views/settings.js`).

## Behaviour
- Phone: Personal is one scrolling list of pages. Administration is a list of categories; a tap opens `#/settings?section=<page id>` (its own route: Back / swipe-back returns to the list). The search box (top) searches every page; a result opens the page and flashes the row.
- Computer (>= 1024 px): sidebar (search, tabs, pages) + the selected page. A row that opens its own screen (Team management, ...) replaces the page with a Back button named after the page. The page you were on is kept across theme/language changes.
- Explanations are never printed under a field: a small "!" on the label toggles them (`hintIcon(textId)` + hidden paragraph).
- Old links keep working: `section=plan-approvals` -> Sales & customers (scrolled to the list), `section=system-health` -> System & health (row opened).

## Counts
`GET /api/settings/admin-counts` (`server/src/system/adminCounts.js`) returns what is waiting for the signed-in user, per category: `a-sales` (route plans waiting for approval + customer edit requests), `a-bonuses` (reward claims awaiting validation or payout), `a-system` (1 when the Excel sync or file is stale). The Settings list shows them as red counts beside the category and as a total on the Administration tab; they refresh when plans / edit requests change. A role gets only the keys it can act on.

## For developers
- Every page is rendered into the DOM at once and `applyState()` only toggles `hidden`; the handlers below the template find elements by id, so **ids must not change**.
- A new setting goes into the page whose category fits; add its label to the page so the search finds it (rows need `.settings-row-label` / `.settings-form-label`).
- Tests: `server/test/e2e/settings-structure.spec.mjs`; other specs open an admin page with `/#/settings?section=a-...`.

## Sales channel sets the rep (1.407.0)
In Account settings on the customer card, choosing a sales channel selects that channel's owner (Sales channel owners) as the assigned rep; the rep can still be changed by hand before saving.

## Today's planned visits - three states (1.408.0)
The map button and the pin key share one state: Off, Highlight (ring in the planning rep's colour + that rep's stop number on the pin) and Only today (Highlight + the other pins hidden). Per user, default off.

## Excel sync (1.671.0)
Integrations & AI > **Excel sync** (`client/public/js/views/settings/excelSync.js`, admin and CEO = `canPauseErpSync`): one switch per kind of
data the Excel sync writes, in three groups (Products, Customers, Raw Excel data). Each row: name, what Excel stops updating, "N differ from
Excel" (a tap opens the differences sheet, see below), who changed it last and when. Every change asks first: turning OFF says
what stops (a red warning and a red button for the raw data and the stock: the app cannot yet replace them); turning ON says how many records
Excel will change. Debt, sales lines, payments, the Cashflow sheet and the stock are **linked** (each is calculated from the others): the row
says so, the question for any of them lists all five and why, the server switches all five together and the five rows repaint; the warning
says that while they are off debt and stock continue from the app's own orders and payments only. "Retail price from Excel" and "Tier prices from Excel" moved here from Finance (keys `product_retail`, `product_prices`):
one place for each switch. An older app still saves them through `PATCH /api/settings`, which writes the same store and the same log.
Server rules and API: `server/src/erp/excelSwitches.js`, `docs/erp-sync-contract.md`.
Next to it, **Excel stopped** (`views/settings/excelStopped.js`, admin and CEO = `canSetExcelStopped`, plan X1): "Excel is live" or "Since <day>"; a tap asks first, then stops the Excel for good from the last sync the app holds, or makes it live again.

**Differences sheet (1.673.0, plan step A3;** `client/public/js/views/settings/excelDifferences.js`**).** "N differ from Excel" on any of the
eight comparable switches (product names, tier prices, retail price, active / inactive, HC code and SKU, pack data, stock, customer tier)
opens one card per record: its name, per field the app's value → Excel's value, and "Take Excel's value". Taking applies Excel's stored value
to that record only (the same rules and side effects as turning the switch on), with the switch on or off, and never changes the switch; the
card leaves the list and the counts update. The stock has no button: it follows Excel only as a whole (its switch), because stock, debt,
sales and payments are calculated from each other. Server: `GET /api/settings/excel-sync/:key/differences`, `POST .../:key/take-excel`.
