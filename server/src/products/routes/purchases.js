// /api/purchases -- the Purchases module (products/purchases.js): supplier invoices typed in the app and compared with the Excel
// Purchase_IN rows. Costs are in it: admin, CEO, operations and sales directors and the accountant (canManagePurchases).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Router } from "express";
import { refuseWhileExcelStopped } from "../../erp/excelStopped.js";
import multer from "multer";
import ExcelJS from "exceljs";
import { uploadDirPath } from "../../shared/upload.js";
import { matchesDeclaredImageType } from "../../utils/imageSniff.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { requireAuth } from "../../middleware/auth.js";
import { canManagePurchases, canDeletePurchases, canManageProducts, canEditPurchaseCosts } from "../../shared/roles.js";
import { pool, runLongWork } from "../../db/pool.js";
import { savePurchase, listPurchases, getPurchase, listSuppliers, getExcelInvoice, excelStatus, productHistory, applyExcelPurchases, PurchaseError, invoiceFacts, logPurchase, exportPurchaseRows } from "../purchases.js";
import { parsePurchaseWorkbook } from "../purchaseExcel.js";
import { refuseWhenSwitchedOff } from "../../erp/excelSwitches.js";
import { listPriceAlerts, resolvePriceAlert, invoiceKey, PriceAlertError } from "../purchasePriceAlerts.js";
import { buildPurchaseSuggestions } from "../purchaseSuggestionsData.js";
import { buildSupplierScorecard } from "../supplierScorecard.js";
import { cleanDraft, cleanChanges, listDrafts, getDraft, saveDraft, changeLines, listChanges, deleteDraft, userName, DraftError, DraftConflict } from "../suggestionDrafts.js";
import { markHere, forgetDraft } from "../draftPresence.js";
import { purchaseCostsRouter } from "./purchaseCosts.js";
import { postPurchase } from "../costLayers.js";
import { withTxRetry } from "../../db/txRetry.js";
import { unlinkPurchaseCashIn } from "../../money/purchaseCashLink.js";

export const purchasesRouter = Router();
purchasesRouter.use(requireAuth);
purchasesRouter.use((req, res, next) => (canManagePurchases(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

// the extra costs of a purchase and its landed-cost preview (plan step C1): /:id/costs, /:id/landed-preview
purchasesRouter.use(purchaseCostsRouter);

const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : null);
const fail = (res, err) => {
  // the same supplier's same invoice number and date again: 409 with the one that exists (the form shows "open it" and "Save anyway")
  if (err instanceof PurchaseError && err.code === "duplicate") return res.status(409).json({ error: err.message, code: "duplicate", existing_id: err.existingId });
  // a line id the purchase no longer has: someone saved it meanwhile; nothing was saved, the form keeps the typing (1.682.0)
  if (err instanceof PurchaseError && err.code === "purchase_changed") return res.status(409).json({ error: err.message, code: "purchase_changed" });
  if (err instanceof PurchaseError) return res.status(400).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
  throw err;
};
const workbookUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1 } });

// The paper of an invoice (owner plan P3, 2026-11-20): photos or a PDF, at most 5 at once, 15 MB each, kept under uploads/purchases.
const PURCHASE_FILE_MIME = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };
const purchaseFilesDir = path.join(uploadDirPath, "purchases");
fs.mkdirSync(purchaseFilesDir, { recursive: true });
const purchaseFileUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, purchaseFilesDir),
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}.${PURCHASE_FILE_MIME[file.mimetype] || "bin"}`),
  }),
  limits: { fileSize: 15 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => (PURCHASE_FILE_MIME[file.mimetype] ? cb(null, true) : cb(new PurchaseError("Only a photo (JPEG, PNG, WebP) or a PDF"))),
});
const dropFile = (name) => fs.unlink(path.join(purchaseFilesDir, path.basename(String(name))), () => {});
// the bytes are what the type says (the declared type is only the client's word): a photo by its signature, a PDF by "%PDF-"
function realFile(f) {
  try {
    if (f.mimetype !== "application/pdf") return matchesDeclaredImageType(f.path, f.mimetype);
    const fd = fs.openSync(f.path, "r");
    try {
      const head = Buffer.alloc(5);
      fs.readSync(fd, head, 0, 5, 0);
      return head.toString("latin1") === "%PDF-";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}
const MAX_INT = 2147483647;

// Excel export of the period (owner plan P3): one row per line, app and Excel-only invoices
purchasesRouter.get("/export.xlsx", async (req, res) => {
  const rows = await exportPurchaseRows({ from: day(req.query.from), to: day(req.query.to) });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Purchases");
  ws.columns = [
    { header: "Date", key: "date", width: 12 },
    { header: "Invoice", key: "invoice_no", width: 14 },
    { header: "Supplier", key: "supplier", width: 22 },
    { header: "Status", key: "status", width: 12 },
    { header: "SKU", key: "sku", width: 12 },
    { header: "Brand", key: "brand", width: 12 },
    { header: "Product", key: "product", width: 36 },
    { header: "Size, L", key: "size_l", width: 9 },
    { header: "Pcs per box", key: "pack_size", width: 12 },
    { header: "Qty, pcs", key: "qty", width: 9 },
    { header: "USD per piece", key: "cost_usd", width: 13 },
    { header: "USD", key: "usd", width: 13 },
    { header: "Liters", key: "liters", width: 10 },
    { header: "USD rate", key: "usd_rate", width: 10 },
    // P5: ordered / in_transit / arrived, last so the columns people already read keep their place
    { header: "Flow", key: "flow", width: 11 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  for (const r of rows) ws.addRow(r);
  for (const k of ["cost_usd", "usd"]) ws.getColumn(k).numFmt = "#,##0.00";
  ws.getColumn("qty").numFmt = "General";
  const name = `purchases_${day(req.query.from) ?? "all"}_${day(req.query.to) ?? yerevanToday()}.xlsx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.end(Buffer.from(await wb.xlsx.writeBuffer()));
});

// one file of an invoice, shown in the browser (a photo or the PDF)
purchasesRouter.get("/files/:fileId", async (req, res) => {
  const { rows: [f] } = await pool.query("SELECT file_path, mime, original_name FROM purchase_files WHERE id = $1", [Number(req.params.fileId) || 0]);
  if (!f) return res.status(404).json({ error: "File not found" });
  const full = path.join(purchaseFilesDir, path.basename(f.file_path));
  if (!fs.existsSync(full)) return res.status(404).json({ error: "File not found" });
  res.setHeader("Content-Type", f.mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", `inline; filename="${path.basename(f.file_path)}"; filename*=UTF-8''${encodeURIComponent(f.original_name || path.basename(f.file_path))}`);
  res.setHeader("Cache-Control", "private, max-age=86400");
  fs.createReadStream(full).pipe(res);
});

// add photos / a PDF to an invoice
purchasesRouter.post("/:id/files", (req, res, next) =>
  purchaseFileUpload.array("files", 5)(req, res, (err) => {
    if (err) return res.status(400).json({ error: err instanceof PurchaseError ? err.message : err.code === "LIMIT_FILE_SIZE" ? "A file is larger than 15 MB" : "Could not read the file" });
    next();
  }),
  async (req, res) => {
    const id = Number(req.params.id);
    const files = req.files ?? [];
    const dropAll = () => files.forEach((f) => dropFile(f.filename));
    if (!Number.isInteger(id) || id <= 0 || id > MAX_INT) {
      dropAll();
      return res.status(404).json({ error: "Purchase not found" });
    }
    if (!files.length) return res.status(400).json({ error: "Choose a photo or a PDF" });
    if (!files.every(realFile)) {
      dropAll();
      return res.status(400).json({ error: "Only a photo (JPEG, PNG, WebP) or a PDF" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const facts = await invoiceFacts(client, id);
      if (!facts) {
        await client.query("ROLLBACK");
        dropAll();
        return res.status(404).json({ error: "Purchase not found" });
      }
      for (const f of files) {
        await client.query(
          "INSERT INTO purchase_files (invoice_id, file_path, mime, size_bytes, original_name, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
          [id, f.filename, f.mimetype, f.size, String(f.originalname ?? "").slice(0, 200) || null, req.user.id]
        );
      }
      await logPurchase(client, { invoiceId: id, action: "file_add", userId: req.user.id, facts, details: { files: files.map((f) => String(f.originalname ?? "").slice(0, 200)) } });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      dropAll();
      throw err;
    } finally {
      client.release();
    }
    res.status(201).json(await getPurchase(id));
  }
);

purchasesRouter.delete("/files/:fileId", async (req, res) => {
  const fileId = Number(req.params.fileId);
  if (!Number.isInteger(fileId) || fileId <= 0 || fileId > MAX_INT) return res.status(404).json({ error: "File not found" });
  const client = await pool.connect();
  let removed;
  try {
    await client.query("BEGIN");
    const { rows: [f] } = await client.query("SELECT invoice_id, file_path, original_name, created_by FROM purchase_files WHERE id = $1 FOR UPDATE", [fileId]);
    if (!f) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "File not found" });
    }
    // the paper is evidence: whoever added it may take it back; anyone else's only the admin / CEO (who may delete a whole invoice)
    if (f.created_by !== req.user.id && !canDeletePurchases(req.user.role)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Only the person who added it, the admin or the CEO can remove it" });
    }
    await client.query("DELETE FROM purchase_files WHERE id = $1", [fileId]);
    await logPurchase(client, { invoiceId: f.invoice_id, action: "file_delete", userId: req.user.id, facts: await invoiceFacts(client, f.invoice_id), details: { files: [f.original_name] } });
    await client.query("COMMIT");
    removed = f;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  dropFile(removed.file_path); // only after the row is gone for good
  res.status(204).end();
});

purchasesRouter.get("/", async (req, res) => {
  const supplierId = Number(req.query.supplier_id) || null;
  res.json(await listPurchases({ from: day(req.query.from), to: day(req.query.to), supplierId }));
});

purchasesRouter.get("/suppliers", async (_req, res) => {
  res.json(await listSuppliers());
});

purchasesRouter.post("/suppliers", async (req, res) => {
  const name = String(req.body?.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "The supplier name is required" });
  const { rows } = await pool.query(
    `INSERT INTO suppliers (name, brands) VALUES ($1, $2)
     ON CONFLICT (lower(name)) DO UPDATE SET brands = COALESCE(EXCLUDED.brands, suppliers.brands), active = true RETURNING *`,
    [name.slice(0, 120), req.body?.brands ? String(req.body.brands).slice(0, 200) : null]
  );
  res.status(201).json(rows[0]);
});

// The supplier scorecard over a chosen period (?months=3..36, default 12): delivery, receiving, price, volume, lead advice
// (products/supplierScorecard.js; owner 2026-12-10, idea 6)
purchasesRouter.get("/scorecard", async (req, res) => {
  res.json(await buildSupplierScorecard({ months: req.query.months }));
});

// Smart purchase suggestions (owner, 2026-11-25): what to order from each supplier, in whole steps, with stock now / after receiving and
// the days each lasts (products/purchaseSuggestionsData.js; the rules: client/public/js/shared/purchaseSuggestion.js).
purchasesRouter.get("/suggestions", async (req, res) => {
  // ?lead_days=&cover_days= (1..365): the screen's "what if"; anything else = the settings
  // ?all=1: every product of a supplier, also those needing nothing now; ?supplier=: only that supplier (the New purchase flow)
  res.json(
    await buildPurchaseSuggestions(undefined, undefined, {
      leadDays: req.query.lead_days, coverDays: req.query.cover_days, all: req.query.all === "1",
      supplier: typeof req.query.supplier === "string" ? req.query.supplier.slice(0, 200) : null,
    })
  );
});

// Drafts of the suggestions (owner, 2026-11-27): one per supplier, to open later (products/suggestionDrafts.js, migration 227).
purchasesRouter.get("/suggestion-drafts", async (_req, res) => {
  res.json({ drafts: await listDrafts() });
});
purchasesRouter.post("/suggestion-drafts", async (req, res) => {
  try {
    const draft = await saveDraft(cleanDraft(req.body), req.user.id);
    res.json(draft ? { ...draft, here: await markHere(draft.id, req.user, userName) } : draft);
  } catch (err) {
    if (err instanceof DraftConflict) return res.status(409).json({ error: err.message, code: "draft_exists" });
    if (err instanceof DraftError) return res.status(400).json({ error: err.message });
    throw err;
  }
});
// A shared draft (owner 2026-12-10): read it (?since=<version>: { unchanged: true } while nobody changed it), change some of its lines
// (two people on different products never undo each other), and its history (who changed what, old -> new).
const draftId = (req, res) => {
  const id = Number(req.params.id);
  if (Number.isInteger(id) && id > 0 && id <= 2147483647) return id;
  res.status(400).json({ error: "Bad id" });
  return null;
};
purchasesRouter.get("/suggestion-drafts/:id", async (req, res) => {
  const id = draftId(req, res);
  if (id == null) return;
  const since = /^\d{1,9}$/.test(String(req.query.since ?? "")) ? Number(req.query.since) : null;
  const draft = await getDraft(id, { since });
  if (!draft) return res.status(404).json({ error: "This draft is gone", code: "draft_gone" });
  // the screen asks every 15 s while the draft is open: that is also "I am here"; here = the others who have it open now (owner 2026-12-11)
  res.json({ ...draft, here: await markHere(id, req.user, userName) });
});
purchasesRouter.patch("/suggestion-drafts/:id/lines", async (req, res) => {
  const id = draftId(req, res);
  if (id == null) return;
  try {
    const draft = await changeLines(id, cleanChanges(req.body), req.user.id);
    if (!draft) return res.status(404).json({ error: "This draft is gone", code: "draft_gone" });
    res.json({ ...draft, here: await markHere(id, req.user, userName) });
  } catch (err) {
    if (err instanceof DraftError) return res.status(400).json({ error: err.message });
    throw err;
  }
});
purchasesRouter.get("/suggestion-drafts/:id/changes", async (req, res) => {
  const id = draftId(req, res);
  if (id == null) return;
  res.json({ changes: await listChanges(id) });
});
purchasesRouter.delete("/suggestion-drafts/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return res.status(400).json({ error: "Bad id" });
  // ?version=N: only when the draft is still that version (the screen that made a purchase from it; 409 when somebody changed it since)
  const version = req.query.version === undefined ? null : Number(req.query.version);
  if (version != null && (!Number.isInteger(version) || version < 0)) return res.status(400).json({ error: "Bad version" });
  const done = await deleteDraft(id, undefined, { version });
  if (done === "changed") return res.status(409).json({ error: "The draft was changed", code: "draft_changed" });
  if (done) forgetDraft(id);
  res.status(done ? 204 : 404).end();
});

// What the Excel copy holds and when it arrived (the screen says so, and offers the file import while it is empty).
purchasesRouter.get("/status", async (_req, res) => {
  res.json(await excelStatus());
});

// What was bought before, per product (?ids=1,2,3): last purchase, the one before, 12-month totals, stock now -- shown beside each form line.
purchasesRouter.get("/product-history", async (req, res) => {
  const ids = String(req.query.ids ?? "").split(",").map(Number).filter(Number.isInteger);
  // ?exclude_no=&exclude_date= leaves one invoice out (the one being edited or copied: its own lines are not "bought before")
  res.json(await productHistory(ids, { excludeNo: req.query.exclude_no ? String(req.query.exclude_no) : null, excludeDate: day(req.query.exclude_date) }));
});

// The Purchase_IN sheet from the Castrol workbook, uploaded by hand: replaces the Excel copy exactly as the bot's push does (owner, 2026-11-07).
// Refused (409) while the Excel sync switch "purchases" is off (erp/excelSwitches.js), like the bot's push is skipped.
purchasesRouter.post("/import-excel", refuseWhileExcelStopped, refuseWhenSwitchedOff("purchases"), (req, res, next) => { // Excel stopped (plan X1): 423
  workbookUpload.single("file")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 25 MB" : "The file could not be uploaded" });
    next();
  });
}, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose the Excel file" });
  try {
    const parsed = await parsePurchaseWorkbook(req.file.buffer);
    const stored = await runLongWork(() => applyExcelPurchases(parsed.rows));
    const status = await excelStatus();
    res.json({ ...stored, skipped: stored.skipped + parsed.skipped, sheet: parsed.sheet, invoices: status.excel_invoices, from: status.from, to: status.to });
  } catch (err) {
    fail(res, err);
  }
});

// One invoice as the Excel has it (?invoice_no=&date=): for an invoice that is only in the Excel, and for copying it into the app.
// Supplier price changes (purchasePriceAlerts.js, owner 2026-12-10): the open ones, or every one of an app invoice (?invoice_id=) or of an
// Excel invoice (?invoice_no=&date=)
purchasesRouter.get("/price-alerts", async (req, res) => {
  const id = Number(req.query.invoice_id);
  const invoiceId = Number.isInteger(id) && id > 0 && id <= MAX_INT ? id : null;
  const no = String(req.query.invoice_no ?? "").trim();
  const key = no && day(req.query.date) ? invoiceKey(no, day(req.query.date)) : null;
  res.json(await listPriceAlerts({ invoiceId, invoiceKey: key }));
});
// apply the suggested Silver price (canManageProducts: it changes the price list) or keep the price (whoever sees the purchases)
for (const [path, action] of [["apply", "applied"], ["keep", "kept"]]) purchasesRouter.post(`/price-alerts/:id/${path}`, (req, res) => resolveAlert(req, res, action));
async function resolveAlert(req, res, action) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > MAX_INT) return res.status(404).json({ error: "Alert not found" });
  if (action === "applied" && !canManageProducts(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  try {
    res.json(await resolvePriceAlert(id, action, req.user, undefined, { expected: req.body?.expected ?? null, price: req.body?.price ?? null }));
  } catch (err) {
    if (!(err instanceof PriceAlertError)) throw err;
    res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.fields ? { fields: err.fields } : {}), ...(err.silver_now_amd !== undefined ? { silver_now_amd: err.silver_now_amd } : {}) });
  }
}

purchasesRouter.get("/excel-invoice", async (req, res) => {
  const date = day(req.query.date);
  if (!date || !req.query.invoice_no) return res.status(400).json({ error: "invoice_no and date are required" });
  res.json(await getExcelInvoice(String(req.query.invoice_no), date, undefined, req.query.supplier ? String(req.query.supplier).slice(0, 120) : null));
});

purchasesRouter.get("/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
  const purchase = await getPurchase(id);
  if (!purchase) return res.status(404).json({ error: "Purchase not found" });
  res.json(purchase);
});

purchasesRouter.post("/", async (req, res) => {
  try {
    // line weights (plan step C1) only from those who type the purchase costs; anyone else's are ignored
    const id = await savePurchase(req.body, req.user.id, null, undefined, { weightsAllowed: canEditPurchaseCosts(req.user.role) });
    res.status(201).json(await getPurchase(id));
  } catch (err) {
    fail(res, err);
  }
});

purchasesRouter.put("/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
  try {
    await savePurchase(req.body, req.user.id, id, undefined, { weightsAllowed: canEditPurchaseCosts(req.user.role) });
    res.json(await getPurchase(id));
  } catch (err) {
    if (err instanceof PurchaseError && err.message === "Purchase not found") return res.status(404).json({ error: err.message });
    fail(res, err);
  }
});

// A mistaken invoice (typed twice, wrong supplier): only the admin / CEO delete one (canDeletePurchases).
purchasesRouter.delete("/:id", async (req, res) => {
  if (!canDeletePurchases(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > MAX_INT) return res.status(404).json({ error: "Purchase not found" });
  let files = [];
  // one whole transaction, once more if it lost a deadlock to another writer of the same products (txRetry.js; review of plan step C2)
  const found = await withTxRetry(async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: [locked] } = await client.query("SELECT id FROM purchase_invoices WHERE id = $1 FOR UPDATE", [id]);
      if (!locked) {
        await client.query("ROLLBACK");
        return false;
      }
      const facts = await invoiceFacts(client, id);
      // its layers leave the cost ledger first and every later average of its products is replayed (plan step C2)
      await postPurchase(client, id, { userId: req.user.id, reason: "purchase_deleted", removing: true });
      // its extra costs go with it; the Cashflow rows that paid them stay, unlinked, each with a history line (C6 review N3)
      const cashUnlinked = await unlinkPurchaseCashIn(client, id, req.user);
      ({ rows: files } = await client.query("DELETE FROM purchase_files WHERE invoice_id = $1 RETURNING file_path", [id]));
      await client.query("DELETE FROM purchase_invoices WHERE id = $1", [id]);
      // the history stays after the invoice is gone (purchase_log has no foreign key to it)
      await logPurchase(client, { invoiceId: id, action: "delete", userId: req.user.id, facts, details: { before: facts ? { lines: facts.lines, packs: facts.packs, usd: Math.round(facts.usd * 100) / 100 } : null, ...(cashUnlinked ? { cash_rows_unlinked: cashUnlinked } : {}) } });
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
  if (!found) return res.status(404).json({ error: "Purchase not found" });
  files.forEach((f) => dropFile(f.file_path)); // the disk only after the rows are gone for good
  res.status(204).end();
});
