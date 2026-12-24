// Reading the cells of a workbook a person uploads (ExcelJS): the value behind formulas, rich text and typed-in dates and numbers.
// a cell's value: a formula's result, rich text as plain text, an error cell (#N/A) as nothing
export function plain(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    if ("result" in v) return plain(v.result);
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
    if ("error" in v) return null;
    if ("text" in v) return String(v.text);
    return null;
  }
  return v;
}
export const text = (v) => {
  const x = plain(v);
  if (x === null || x === "") return null;
  if (typeof x === "number" && Number.isInteger(x)) return String(x);
  return String(x instanceof Date ? x.toISOString().slice(0, 10) : x).trim() || null;
};
export const num = (v) => {
  const x = plain(v);
  if (x === null || x === "" || x instanceof Date) return null;
  const n = typeof x === "number" ? x : Number(String(x).replace(/[\s,]/g, ""));
  return Number.isFinite(n) ? n : null;
};
// a real calendar day or nothing (31.02.2026 and 2026-13-01 are not days: the row is skipped, the import goes on)
function real(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null;
}
export function day(v) {
  const x = plain(v);
  if (x instanceof Date && !Number.isNaN(x.getTime())) return real(x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate());
  if (typeof x === "number" && x > 20000 && x < 80000) {
    const t = new Date(Math.round((x - 25569) * 86400000)); // an Excel serial date
    return real(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  const m = String(x ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return real(Number(m[1]), Number(m[2]), Number(m[3]));
  const d = String(x ?? "").trim().match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/); // 17.09.2026 (day first, as the workbook writes it)
  return d ? real(Number(d[3]), Number(d[2]), Number(d[1])) : null;
}
