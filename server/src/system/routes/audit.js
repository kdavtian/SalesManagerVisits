// The audit library (system/auditLibrary.js): admin and CEO only (roles.js seesAudit).
import { Router } from "express";
import ExcelJS from "exceljs";
import { requireAuth } from "../../middleware/auth.js";
import { seesAudit } from "../../shared/roles.js";
import { AUDIT_AREAS, AUDIT_EXPORT_MAX, auditLines, auditPeople } from "../auditLibrary.js";
import { writeAuditQuietly } from "../auditTrail.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

export const auditRouter = Router();
auditRouter.use(requireAuth, (req, res, next) => (seesAudit(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

// a real day only (2026-02-30 is none)
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v ?? "") && !Number.isNaN(Date.parse(v)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v) ? v : null);
function filtersOf(q) {
  const userId = Number(q.user_id);
  return {
    area: AUDIT_AREAS.includes(q.area) ? q.area : null,
    userId: Number.isInteger(userId) && userId > 0 && userId < 2147483647 ? userId : null,
    from: day(q.from),
    to: day(q.to),
    q: String(q.q ?? "").replaceAll("\0", "").trim().slice(0, 100) || null,
    automatic: q.automatic === "1",
  };
}

auditRouter.get("/", async (req, res) => {
  let cursor = null;
  if (req.query.cursor) {
    try {
      const c = JSON.parse(String(req.query.cursor));
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/.test(c.at) || !/^[a-z_]+$/.test(c.key) || !/^\d{1,18}$/.test(c.id)) throw new Error("bad cursor");
      cursor = { at: c.at, key: c.key, id: c.id };
    } catch {
      return res.status(400).json({ error: "Invalid cursor" });
    }
  }
  res.json(await auditLines({ ...filtersOf(req.query), cursor }));
});
auditRouter.get("/people", async (req, res) => res.json(await auditPeople()));

const flat = (v) => (v ? Object.entries(v).map(([k, x]) => `${k}: ${x !== null && typeof x === "object" ? JSON.stringify(x) : x}`).join("; ").slice(0, 2000) : "");
auditRouter.get("/xlsx", async (req, res) => {
  const filters = filtersOf(req.query);
  const book = new ExcelJS.Workbook();
  const ws = book.addWorksheet("Audit", { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = [["When", 19], ["Who", 22], ["Area", 12], ["Action", 16], ["What", 14], ["Number", 10], ["About", 36], ["AMD", 14], ["Before", 50], ["After", 50], ["Note", 40]].map(([header, width], i) => ({ header, key: `c${i}`, width }));
  ws.getRow(1).font = { bold: true };
  ws.getColumn(8).numFmt = "#,##0";
  const when = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Yerevan", dateStyle: "short", timeStyle: "medium" });
  let cursor = null;
  let count = 0;
  do {
    const page = await auditLines({ ...filters, cursor, limit: 1000 });
    for (const r of page.rows) ws.addRow([when.format(new Date(r.at)), r.user_name ?? "", r.area, r.action, r.entity ?? "", r.entity_id ?? "", r.label ?? "", r.amount_amd, flat(r.before), flat(r.after), r.note ?? ""]);
    count += page.rows.length;
    cursor = page.next;
  } while (cursor && count < AUDIT_EXPORT_MAX);
  if (cursor) ws.addRow([`Only the newest ${count} lines are here: choose a shorter period for the rest`]).font = { bold: true };
  // taking the audit out of the app is itself a line of it
  writeAuditQuietly({ user: req.user, area: "security", action: "export", entity: "audit", label: "Audit", after: { rows: count, ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)) } });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="audit-${yerevanToday()}.xlsx"`);
  await book.xlsx.write(res);
  res.end();
});
