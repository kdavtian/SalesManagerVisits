// Plan step C6 (owner 2026-12-21): an extra cost of a purchase and the Cashflow row that paid it, typed once and kept equal.
// - Purchase side: a cost is "Not paid yet", "Paid now from" (account + date: the Cashflow expense row is made in the mapped category), or
//   linked to an existing app row of Goods & import ("Link a Cashflow row").
// - Cashflow side: an expense under Goods & import with "For purchase" makes the cost on that purchase.
// - A correction on either side changes both in the same transaction, with a line in both histories; the purchase replays its landed cost
//   exactly as an edit on the purchase screen does (products/purchaseCosts.js writeCostIn / removeCostIn -> costLayers.js postPurchase,
//   reasons cost_added / cost_edited / cost_removed; the purchase history line names the Cashflow row).
// - Deleting one: "delete" removes the partner too, anything else (an old client) only unlinks.
// Locks, one order on every path: the purchase row (onInvoice) -> its cost -> the Cashflow row. The rules: purchaseCashLinkRules.js.
import { pool } from "../db/pool.js";
import { withTxRetry } from "../db/txRetry.js";
import {
  PurchaseCostError, cleanCost, costRef, insertCostIn, lockedCost, loggedCost, oneCost, onInvoice, refUsed, removeCostIn, writeCostIn,
} from "../products/purchaseCosts.js";
import { ENTRY_COLS, changeIn, changeRight, insertEntry, logEntry, rowOf } from "./cashEntryStore.js";
import { excelHasSame, markTwinChecked } from "./cashTwins.js";
import { CASH_EDIT_WINDOW_DAYS } from "../shared/roles.js";
import {
  GOODS_GROUP, KIND_CATEGORY, LINK_WINDOW_DAYS, cashMoneyOfCost, costMoneyFromCash, defaultKindFor, isCostKind, isLinkableOrigin, linkNote, mayLink, partnerMode,
} from "./purchaseCashLinkRules.js";

const fail = (message, status = 409, code = null, field = null) => new PurchaseCostError(message, { status, code, field });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_INT = 2147483647;
const idOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= MAX_INT ? n : null;
};
const needBoth = (user) => {
  if (!mayLink(user.role)) throw fail("Not allowed: paying a purchase cost from Cashflow needs both the Cashflow and the purchase-cost rights", 403, "link_not_allowed");
};
// The row was linked or unlinked by someone else between reading its link and locking it: the transaction is run once more from the start
// (changeCash / runLinkTx), so the second run takes the right path with the locks in order (purchase -> cost -> Cashflow row).
const linkChanged = () => fail("This Cashflow row was just linked or unlinked on a purchase: open it again and repeat the change", 409, "link_changed");
const tooOld = (entryId) =>
  fail(`Cashflow row #${entryId} is older than ${CASH_EDIT_WINDOW_DAYS} days: it changes only through a request to management on the Cashflow screen`, 409, "needs_request");

// ---- reading ----------------------------------------------------------------------------------------------------------------------------

const GOODS_LEAVES = `SELECT c.id, c.name, c.active FROM cash_categories c
  JOIN cash_categories g ON g.id = c.parent_id AND g.is_group AND lower(g.name) = '${GOODS_GROUP}'
 WHERE NOT c.is_group`;

/** The Cashflow categories that pay purchase costs (the leaves under Goods & import) and the kind each starts with in "For purchase". */
export async function linkMeta(db = pool) {
  const { rows } = await db.query(`${GOODS_LEAVES} ORDER BY c.sort_order, c.name`);
  return { category_ids: rows.map((r) => r.id), default_kind: Object.fromEntries(rows.map((r) => [r.id, defaultKindFor(r.name)])) };
}

/**
 * The Cashflow category a cost kind is paid from: its mapped name (or alias), else any active leaf -- always a leaf under Goods & import (a
 * "Customs" elsewhere in the tree is not picked: the row could not be linked); null if there is none.
 */
export async function categoryForKind(db, kind) {
  const name = KIND_CATEGORY[kind] ?? "purchase";
  const { rows: [hit] } = await db.query(
    `SELECT id FROM (
       SELECT g.id, 1 AS pick FROM (${GOODS_LEAVES}) g WHERE lower(g.name) = $1 AND g.active
       UNION ALL
       SELECT g.id, 2 FROM cash_category_aliases a JOIN (${GOODS_LEAVES}) g ON g.id = a.category_id WHERE a.name = $1 AND g.active
       UNION ALL
       SELECT x.id, 3 FROM (${GOODS_LEAVES} AND c.active ORDER BY c.sort_order, c.id LIMIT 1) x
     ) t ORDER BY pick LIMIT 1`,
    [name]
  );
  return hit?.id ?? null;
}

async function isGoodsCategory(db, categoryId) {
  const { rowCount } = await db.query(`${GOODS_LEAVES} AND c.id = $1`, [categoryId]);
  return rowCount > 0;
}

/** How many Cashflow rows paying a purchase cost sit in this category (a leaf) or in its subcategories (a group). */
export async function linkedRowsIn(db, categoryId) {
  const { rows: [{ n }] } = await db.query(
    `SELECT count(*)::int AS n FROM purchase_costs pc JOIN cash_entries e ON e.id = pc.cash_entry_id JOIN cash_categories c ON c.id = e.category_id
      WHERE c.id = $1 OR c.parent_id = $1`,
    [categoryId]
  );
  return n;
}

/**
 * A change to a Cashflow category that would take rows paying purchase costs out of Goods & import (a leaf moved under another group,
 * the group renamed, a removal that moves its rows outside): the refusal { status, error, code, rows }, else null. cat = the category as
 * stored; change = { parentId, name } for an edit, { moveTo } (the target category row, or null) for a removal.
 */
export async function categoryChangeRefusal(db, cat, change) {
  const n = await linkedRowsIn(db, cat.id);
  if (!n) return null;
  let leaves;
  if (change.remove) leaves = cat.is_group || !change.moveTo || !(await isGoodsCategory(db, change.moveTo.id));
  else if (cat.is_group) leaves = cat.name.toLowerCase() === GOODS_GROUP && String(change.name ?? cat.name).trim().toLowerCase() !== GOODS_GROUP;
  else {
    const { rowCount } = change.parentId
      ? await db.query("SELECT 1 FROM cash_categories WHERE id = $1 AND is_group AND lower(name) = $2", [change.parentId, GOODS_GROUP])
      : { rowCount: 0 };
    leaves = !rowCount;
  }
  if (!leaves) return null;
  return {
    status: 409, code: "linked_rows", rows: n,
    error: `${n} Cashflow row(s) here pay purchase costs: they stay under Goods & import (unlink them on the purchases first)`,
  };
}

/** The cost a Cashflow row pays: { cost_id, invoice_id, invoice_no, kind } or null. */
export async function linkOfEntry(db, entryId) {
  const { rows: [l] } = await db.query(
    `SELECT pc.id AS cost_id, pc.invoice_id, pc.kind, i.invoice_no FROM purchase_costs pc JOIN purchase_invoices i ON i.id = pc.invoice_id WHERE pc.cash_entry_id = $1`,
    [entryId]
  );
  return l ?? null;
}

/** "For purchase" on the Cashflow screen: the purchases, newest first, by number or supplier. */
export async function purchasesToLink(q = "", db = pool) {
  const text = String(q ?? "").trim().slice(0, 60);
  const { rows } = await db.query(
    `SELECT i.id, i.invoice_no, i.invoice_date::text AS date, s.name AS supplier, i.status
       FROM purchase_invoices i JOIN suppliers s ON s.id = i.supplier_id
      WHERE $1 = '' OR i.invoice_no ILIKE $2 OR s.name ILIKE $2 OR i.id::text = $1
      ORDER BY i.invoice_date DESC, i.id DESC LIMIT 30`,
    [text, `%${text.replace(/[%_\\]/g, "\\$&")}%`]
  );
  return rows;
}

/**
 * "Link a Cashflow row" on a purchase: the app rows (manual / bank) of money out under Goods & import, dated within LINK_WINDOW_DAYS of the
 * purchase, not paying another cost; the amount closest to `amountAmd` first, then the closest date. null when the purchase is not there.
 */
export async function cashCandidates(invoiceId, { amountAmd = null } = {}, db = pool) {
  const { rowCount } = await db.query("SELECT 1 FROM purchase_invoices WHERE id = $1", [invoiceId]);
  if (!rowCount) return null;
  const target = Number(amountAmd) > 0 ? Number(amountAmd) : null;
  const { rows } = await db.query(
    `SELECT e.id, e.entry_date::text AS date, e.amount::float8 AS amount, e.currency, e.amount_amd::float8 AS amount_amd, e.info, e.ref,
            a.name AS account, c.name AS category
       FROM purchase_invoices i
       JOIN cash_entries e ON e.entry_date BETWEEN i.invoice_date - $3::int AND i.invoice_date + $3::int
       JOIN (${GOODS_LEAVES}) c ON c.id = e.category_id
       LEFT JOIN cash_accounts a ON a.id = e.account_id
      WHERE i.id = $1 AND e.origin IN ('manual', 'bank') AND e.amount < 0
        AND NOT EXISTS (SELECT 1 FROM purchase_costs pc WHERE pc.cash_entry_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM cash_expenses x WHERE x.cash_entry_id = e.id)
      ORDER BY CASE WHEN $2::numeric IS NULL THEN 0 ELSE abs(-e.amount_amd - $2::numeric) END, abs(e.entry_date - i.invoice_date), e.id DESC
      LIMIT 30`,
    [invoiceId, target, LINK_WINDOW_DAYS]
  );
  return rows;
}

// ---- inside a purchase's transaction ------------------------------------------------------------------------------------------------

async function invoiceHead(client, invoiceId) {
  const { rows: [h] } = await client.query(
    "SELECT i.id, i.invoice_no, s.name AS supplier FROM purchase_invoices i JOIN suppliers s ON s.id = i.supplier_id WHERE i.id = $1",
    [invoiceId]
  );
  return h;
}
async function lockInvoice(client, invoiceId) {
  const { rowCount } = await client.query("SELECT id FROM purchase_invoices WHERE id = $1 FOR UPDATE", [invoiceId]);
  return rowCount > 0;
}

// A row the person wants to link: made in the app, money out, under Goods & import, paying nothing else (locked by the caller).
async function assertLinkable(client, row) {
  if (!row) throw fail("Cashflow row not found", 404, "cash_not_found");
  if (!isLinkableOrigin(row.origin)) {
    throw fail("This Cashflow row comes from Excel and is replaced at every Excel sync: only rows made in the app can be linked", 409, "excel_row");
  }
  if (!(row.amount < 0)) throw fail("Only money out can pay a purchase cost", 409, "not_expense");
  if (!(await isGoodsCategory(client, row.category_id))) throw fail("Choose a row under Goods & import (Purchase, Customs, Transportation ...)", 409, "not_goods");
  if (await linkOfEntry(client, row.id)) throw fail("This Cashflow row already pays another cost", 409, "already_linked");
  if (row.expense_id) throw fail("This Cashflow row records a cash expense", 409, "already_linked");
}

// The Cashflow row of a cost paid now: money out of `paid.account_id` on `paid.date` in the category mapped from the kind.
async function newEntryValue(client, cost, paid, head) {
  if (!DATE_RE.test(String(paid?.date ?? ""))) throw fail("Choose the date it was paid", 400, null, "paid_date");
  const accountId = idOf(paid?.account_id);
  const { rowCount } = accountId ? await client.query("SELECT 1 FROM cash_accounts WHERE id = $1", [accountId]) : { rowCount: 0 };
  if (!rowCount) throw fail("Choose the account it was paid from", 400, null, "paid_account");
  const categoryId = await categoryForKind(client, cost.kind);
  if (!categoryId) throw fail("Cashflow has no category under Goods & import: add one first", 409, "no_category");
  const m = cashMoneyOfCost(cost);
  const info = [`Purchase ${head.invoice_no}`, head.supplier, cost.note].filter(Boolean).join(" · ").slice(0, 300);
  return {
    entry_date: paid.date, amount: -m.amount, currency: m.currency, fx_rate: m.fx_rate, amount_amd: -m.amount_amd, category_id: categoryId,
    account_id: accountId, erp_customer_id: null, ref: String(head.invoice_no ?? "").slice(0, 100) || null, info, sales_rep: null,
  };
}

// "Paid now": the row, its twin check (Excel already has the same movement: said once, saved when the person confirms), its "create" line.
async function payNow(client, cost, paid, head, user) {
  const value = await newEntryValue(client, cost, paid, head);
  const twin = await excelHasSame(value, client);
  if (twin && paid?.confirm_twin !== true) throw fail("Excel already has this movement (same day, amount and account)", 409, "excel_twin");
  const entryId = await insertEntry(client, value, user.id, { note: linkNote({ what: "paid", invoiceNo: head.invoice_no, invoiceId: head.id, kind: cost.kind }) });
  if (twin) await markTwinChecked(client, entryId, user.id);
  return entryId;
}

// The Cashflow row's fields as cleanEntry gives them, from a stored row (to rewrite its money only)
const valueOfRow = (row) => Object.fromEntries(ENTRY_COLS.map((k) => [k, k === "entry_date" ? row.date : row[k] ?? null]));

// The cost's money changed: its Cashflow row follows (date, account, category, note stay the row's own). The person needs the row's
// right "now" (the accountant's window), else the change goes through a request on the Cashflow screen.
async function followOnCash(client, row, cost, user, head) {
  const m = cashMoneyOfCost(cost);
  if (row.currency === m.currency && Math.abs(row.amount) === m.amount && (m.currency !== "USD" || row.fx_rate === m.fx_rate)) return false;
  needBoth(user);
  if (changeRight(user, row) !== "now") throw tooOld(row.id);
  const value = { ...valueOfRow(row), amount: -m.amount, currency: m.currency, fx_rate: m.fx_rate, amount_amd: -m.amount_amd };
  await changeIn(client, row.id, "update", value, user.id, "update", linkNote({ what: "cost changed", invoiceNo: head.invoice_no, invoiceId: head.id, kind: cost.kind }));
  return true;
}

const uniqueLink = (err) => {
  if (err?.code === "23505" && String(err.constraint ?? "").includes("cash_entry")) throw fail("This Cashflow row already pays another cost", 409, "already_linked");
  throw err;
};

// ---- purchase side --------------------------------------------------------------------------------------------------------------------

/**
 * Adds a cost with its payment: body.paid = { mode: "now", account_id, date, confirm_twin } or { mode: "link", cash_entry_id }. A repeated
 * client_ref returns the pair it already made. Returns { cost, created, cashChanged }.
 */
export async function addCostPaid(invoiceId, body, user, db = pool) {
  needBoth(user);
  const cost0 = cleanCost(body, null);
  const ref = costRef(body);
  const paid = body.paid;
  return onInvoice(invoiceId, async (client) => {
    if (ref) {
      const { rows: [had] } = await client.query("SELECT id, invoice_id FROM purchase_costs WHERE client_ref = $1", [ref]);
      if (had && had.invoice_id !== invoiceId) throw refUsed();
      if (had) return { cost: await oneCost(client, had.id), created: false, cashChanged: false };
    }
    const head = await invoiceHead(client, invoiceId);
    let cost = cost0;
    let entryId;
    if (paid.mode === "now") entryId = await payNow(client, cost, paid, head, user);
    else {
      const row = await rowOf(client, idOf(paid.cash_entry_id) ?? 0, { lock: true });
      await assertLinkable(client, row);
      // the row is what was paid: the cost takes its money (the sheet fills it in from the row the person picked)
      cost = { ...cost, ...(costMoneyFromCash(row, cost) ?? {}) };
      entryId = row.id;
      await logEntry(client, row.id, "update", user.id, { note: linkNote({ what: "linked", invoiceNo: head.invoice_no, invoiceId, kind: cost.kind }) });
    }
    const costId = await insertCostIn(client, invoiceId, cost, ref, user, { cashEntryId: entryId, link: { cash_entry_id: entryId, how: paid.mode === "now" ? "paid_now" : "linked" } })
      .catch(uniqueLink);
    return { cost: await oneCost(client, costId), created: true, cashChanged: paid.mode === "now" };
  }, db);
}

/**
 * Changes a cost and keeps its Cashflow row equal. body.paid (optional): { mode: "none" } unlinks, "now" / "link" pay an unpaid cost.
 * Returns { cost, cashChanged }.
 */
export async function updateCostPaid(invoiceId, costId, body, user, db = pool) {
  return onInvoice(invoiceId, async (client) => {
    const old = await lockedCost(client, invoiceId, costId);
    if (!old) throw new PurchaseCostError("Cost not found", { status: 404 });
    const sent = { ...(body ?? {}) };
    delete sent.client_ref;
    const paid = sent.paid ?? null;
    delete sent.paid;
    let cost = cleanCost(sent, old);
    const head = await invoiceHead(client, invoiceId);
    let cashChanged = false;
    if (old.cash_entry_id) {
      const row = await rowOf(client, old.cash_entry_id, { lock: true });
      if (paid?.mode === "none") {
        needBoth(user);
        await writeCostIn(client, invoiceId, old, cost, user, { cashEntryId: null, link: { cash_entry_id: old.cash_entry_id, how: "unlinked" } });
        await logEntry(client, old.cash_entry_id, "update", user.id, { note: linkNote({ what: "unlinked", invoiceNo: head.invoice_no, invoiceId, kind: old.kind }) });
      } else {
        cashChanged = row ? await followOnCash(client, row, cost, user, head) : false;
        await writeCostIn(client, invoiceId, old, cost, user, cashChanged ? { link: { cash_entry_id: old.cash_entry_id, how: "both_changed" } } : {});
      }
    } else if (paid?.mode === "now" || paid?.mode === "link") {
      needBoth(user);
      let entryId;
      if (paid.mode === "now") {
        entryId = await payNow(client, cost, paid, head, user);
        cashChanged = true;
      } else {
        const row = await rowOf(client, idOf(paid.cash_entry_id) ?? 0, { lock: true });
        await assertLinkable(client, row);
        cost = { ...cost, ...(costMoneyFromCash(row, cost) ?? {}) };
        entryId = row.id;
        await logEntry(client, row.id, "update", user.id, { note: linkNote({ what: "linked", invoiceNo: head.invoice_no, invoiceId, kind: cost.kind }) });
      }
      await writeCostIn(client, invoiceId, old, cost, user, { cashEntryId: entryId, link: { cash_entry_id: entryId, how: paid.mode === "now" ? "paid_now" : "linked" } })
        .catch(uniqueLink);
    } else await writeCostIn(client, invoiceId, old, cost, user);
    return { cost: await oneCost(client, costId), cashChanged };
  }, db);
}

/** Removes a cost; its Cashflow row too when partner = "delete", else the row stays, unlinked. Returns { cashChanged }. */
export async function deleteCostPaid(invoiceId, costId, user, partner, db = pool) {
  return onInvoice(invoiceId, async (client) => {
    const old = await lockedCost(client, invoiceId, costId);
    if (!old) throw new PurchaseCostError("Cost not found", { status: 404 });
    if (!old.cash_entry_id) {
      await removeCostIn(client, invoiceId, costId, user);
      return { cashChanged: false };
    }
    const head = await invoiceHead(client, invoiceId);
    const row = await rowOf(client, old.cash_entry_id, { lock: true });
    if (partnerMode(partner) === "delete" && row) {
      needBoth(user);
      if (changeRight(user, row) !== "now") throw tooOld(row.id);
      await removeCostIn(client, invoiceId, costId, user, { link: { cash_entry_id: row.id, how: "deleted_both" } });
      await changeIn(client, row.id, "delete", null, user.id, "delete", linkNote({ what: "deleted with its cost", invoiceNo: head.invoice_no, invoiceId, kind: old.kind }));
      return { cashChanged: true };
    }
    await removeCostIn(client, invoiceId, costId, user, { link: { cash_entry_id: old.cash_entry_id, how: "unlinked" } });
    if (row) await logEntry(client, row.id, "update", user.id, { note: linkNote({ what: "unlinked: its cost was removed", invoiceNo: head.invoice_no, invoiceId, kind: old.kind }) });
    return { cashChanged: false };
  }, db);
}

/**
 * A purchase is being deleted (products/routes/purchases.js, inside its transaction, the purchase locked): its costs go with it (cascade)
 * and the Cashflow rows that paid them stay -- the money was really paid -- unlinked, each with a line in its history. Returns their count.
 */
export async function unlinkPurchaseCashIn(client, invoiceId, user) {
  const { rows } = await client.query(
    `SELECT pc.cash_entry_id, pc.kind, i.invoice_no FROM purchase_costs pc JOIN purchase_invoices i ON i.id = pc.invoice_id
      WHERE pc.invoice_id = $1 AND pc.cash_entry_id IS NOT NULL ORDER BY pc.id`,
    [invoiceId]
  );
  for (const r of rows) {
    await logEntry(client, r.cash_entry_id, "update", user.id, { note: linkNote({ what: "unlinked: purchase deleted", invoiceNo: r.invoice_no, invoiceId, kind: r.kind }) });
  }
  return rows.length;
}

// ---- Cashflow side --------------------------------------------------------------------------------------------------------------------

// the cost a Cashflow row makes (cleanCost refuses a bad one with the purchase screen's own 400)
const costOfEntry = (value, purchase, kind) =>
  cleanCost({ kind, amount: Math.abs(value.amount), currency: value.currency, rate: value.currency === "USD" ? value.fx_rate : null, distribution: purchase.distribution ?? null, note: value.info }, null);

async function checkForPurchase(db, value, purchase) {
  if (!(value.amount < 0)) throw fail("A purchase cost is money out", 400, "not_expense");
  const { rows: [cat] } = await db.query(`${GOODS_LEAVES} AND c.id = $1`, [value.category_id]);
  if (!cat) throw fail("For purchase: choose a category under Goods & import", 400, "not_goods");
  const invoiceId = idOf(purchase.invoice_id);
  if (!invoiceId) throw fail("Choose the purchase", 400, null, "purchase");
  return { invoiceId, kind: isCostKind(purchase.kind) ? purchase.kind : defaultKindFor(cat.name) };
}

/**
 * A Cashflow expense typed with "For purchase" ({ invoice_id, kind, distribution, client_ref }): the row and the cost, linked, in one
 * transaction; `twin` = the person confirmed Excel's same movement. A repeated client_ref returns the pair it made. Returns
 * { id (the row), cost_id, created }.
 */
export async function addCashWithCost(value, purchase, user, { twin = false } = {}, db = pool) {
  needBoth(user);
  const { invoiceId, kind } = await checkForPurchase(db, value, purchase);
  const cost = costOfEntry(value, purchase, kind);
  const ref = costRef(purchase);
  return onInvoice(invoiceId, async (client) => {
    if (ref) {
      const { rows: [had] } = await client.query("SELECT id, invoice_id, cash_entry_id FROM purchase_costs WHERE client_ref = $1", [ref]);
      if (had && had.invoice_id !== invoiceId) throw refUsed();
      if (had && !had.cash_entry_id) {
        // a retry after the row was deleted or unlinked in between: there is no row to answer with
        throw fail("This cost was saved before, but its Cashflow row is no longer linked to it: check the purchase's Extra costs", 409, "cash_gone");
      }
      if (had) return { id: had.cash_entry_id, cost_id: had.id, created: false };
    }
    const head = await invoiceHead(client, invoiceId);
    const entryId = await insertEntry(client, value, user.id, { note: linkNote({ what: "pays", invoiceNo: head.invoice_no, invoiceId, kind }) });
    if (twin) await markTwinChecked(client, entryId, user.id);
    const costId = await insertCostIn(client, invoiceId, cost, ref, user, { cashEntryId: entryId, link: { cash_entry_id: entryId, how: "from_cashflow" } });
    return { id: entryId, cost_id: costId, created: true };
  }, db);
}

/**
 * Inside the caller's transaction (a direct change or an approved request): updates / deletes a Cashflow row and keeps its cost equal.
 * purchase: link an unlinked row to a purchase on this update ("For purchase" on an edit). partner: "delete" removes the cost with a
 * deleted row; anything else unlinks it. Returns false when the row is gone, else true.
 */
export async function changeCashIn(client, entryId, action, value, user, { partner = null, note = null, logAction = action, purchase = null, guardTwin = false } = {}) {
  const guard = { guardTwin }; // the row lock and its payment-link check are changeIn's (cashEntryStore.js)
  const link = await linkOfEntry(client, entryId);
  if (!link) {
    if (!(action === "update" && purchase?.invoice_id)) {
      // the row is locked, then its link read again: a "Link a Cashflow row" that won the race makes the cost take this row's money, so
      // changing it here would leave the two sides different. The purchase cannot be locked now (it comes before the row), so: run again.
      if (!(await rowOf(client, entryId, { lock: true }))) return false;
      if (await linkOfEntry(client, entryId)) throw linkChanged();
      return changeIn(client, entryId, action, value, user.id, logAction, note, guard);
    }
    // an unlinked row edited with "For purchase": the cost is made on that purchase, linked
    needBoth(user);
    const { invoiceId, kind } = await checkForPurchase(client, value, purchase);
    if (!(await lockInvoice(client, invoiceId))) throw fail("Purchase not found", 404);
    const row = await rowOf(client, entryId, { lock: true });
    if (!row) return false;
    if (await linkOfEntry(client, entryId)) throw linkChanged();
    if (!isLinkableOrigin(row.origin)) throw fail("This Cashflow row comes from Excel: only rows made in the app can be linked", 409, "excel_row");
    const head = await invoiceHead(client, invoiceId);
    await changeIn(client, entryId, "update", value, user.id, logAction, [note, linkNote({ what: "pays", invoiceNo: head.invoice_no, invoiceId, kind })].filter(Boolean).join(" · "), guard);
    await insertCostIn(client, invoiceId, costOfEntry(value, purchase, kind), costRef(purchase), user, { cashEntryId: entryId, link: { cash_entry_id: entryId, how: "from_cashflow" } })
      .catch(uniqueLink);
    return true;
  }
  needBoth(user);
  // the purchase was deleted or the cost unlinked while its lock was waited for: run again (the row may be free, or linked elsewhere by now)
  if (!(await lockInvoice(client, link.invoice_id))) throw linkChanged();
  const old = await lockedCost(client, link.invoice_id, link.cost_id);
  if (!old || old.cash_entry_id !== entryId) throw linkChanged();
  const tag = (what) => [note, linkNote({ what, invoiceNo: link.invoice_no, invoiceId: link.invoice_id, kind: old.kind })].filter(Boolean).join(" · ");
  if (action === "update") {
    if (!(value.amount < 0)) throw fail("This row pays a purchase cost: it stays money out (unlink it on the purchase first)", 409, "not_expense");
    if (!(await isGoodsCategory(client, value.category_id))) {
      throw fail("This row pays a purchase cost: its category stays under Goods & import (unlink it on the purchase first)", 409, "not_goods");
    }
    if (!(await changeIn(client, entryId, "update", value, user.id, logAction, tag("cost follows"), guard))) return false;
    const money = costMoneyFromCash(value, old);
    if (money) {
      await writeCostIn(client, link.invoice_id, old, cleanCost(money, loggedCost(old)), user, { link: { cash_entry_id: entryId, how: "cash_changed" } });
    }
    return true;
  }
  if (partnerMode(partner) === "delete") await removeCostIn(client, link.invoice_id, old.id, user, { link: { cash_entry_id: entryId, how: "deleted_both" } });
  else await writeCostIn(client, link.invoice_id, old, loggedCost(old), user, { cashEntryId: null, link: { cash_entry_id: entryId, how: "unlinked" } });
  return changeIn(client, entryId, "delete", null, user.id, logAction, tag(partnerMode(partner) === "delete" ? "deleted with its cost" : "deleted, its cost stays unpaid"));
}

/**
 * Runs attempt() (one whole transaction) like withTxRetry (a lost deadlock runs it once more), and once more when the Cashflow row's link
 * changed under it (link_changed): the second run reads the link afresh and locks in order.
 */
export async function runLinkTx(attempt) {
  try {
    return await withTxRetry(attempt);
  } catch (err) {
    if (err?.code !== "link_changed") throw err;
    return withTxRetry(attempt);
  }
}

/** changeCashIn in its own transaction (runLinkTx: a lost deadlock or a link changed meanwhile runs it once more). */
export function changeCash(entryId, action, value, user, opts = {}, db = pool) {
  return runLinkTx(async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const out = await changeCashIn(client, entryId, action, value, user, opts);
      await client.query(out ? "COMMIT" : "ROLLBACK");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}
