// Customer search on the server, in both scripts with one typo allowed in words of 5+ letters (shared/searchKey.js; owner,
// 2026-10-29): the Customers list, the desktop top-bar search and the Orders search find "Ջրվեժ" from "jrvej".
import { pool } from "../db/pool.js";
import { foldText, matchKind, prepareSearchText } from "../shared/searchKey.js";
import { exactErpId } from "../shared/searchQuery.js";

// The ids of every customer matching `search`, best match first (as typed, then the other script, then one letter off). The prepared
// search text of each customer is kept between searches and made again only when its fields change. A 5-digit search is an ERP ID
// (shared/searchQuery.js, owner 2026-12-13): only the customer with exactly that ID, never a phone, TIN or name hit. The rule is for a
// WHOLE query: a caller matching one word of a longer search ("10001 castrol", the Orders search) passes { exactId: false } so the word
// is searched as before, exactly as the Customers list searches the whole "10001 castrol".
const preparedCustomers = new Map(); // id -> { text, prepared }
export async function customerIdsMatching(search, { exactId = true } = {}) {
  const erpId = exactId ? exactErpId(search) : null;
  if (erpId) {
    const { rows } = await pool.query("SELECT id FROM customers WHERE btrim(erp_customer_id) = $1 ORDER BY id", [erpId]);
    return rows.map((r) => r.id);
  }
  const { rows } = await pool.query(
    `SELECT id, phone, erp_customer_id, tin, concat_ws(' ', name, erp_customer_id, tin, legal_name, address, region, subregion, instagram_username, facebook_url, email, website) AS text
     FROM customers`
  );
  const words = foldText(search).split(/\s+/).filter(Boolean).slice(0, 8);
  const wholeDigits = /^[\d\s+()-]+$/.test(search.trim()) ? search.replace(/\D/g, "").replace(/^374/, "").replace(/^0+/, "") : "";
  const wholePhone = wholeDigits.length >= 3 ? wholeDigits : "";
  // the Excel ID or TIN typed exactly ("10174") is the best match there is (owner, 2026-11-07)
  const exact = search.trim().toLowerCase();
  const hits = [];
  const seen = new Set();
  for (const r of rows) {
    seen.add(r.id);
    let entry = preparedCustomers.get(r.id);
    if (!entry || entry.text !== r.text) {
      entry = { text: r.text, prepared: prepareSearchText(r.text) };
      preparedCustomers.set(r.id, entry);
    }
    if (exact && (String(r.erp_customer_id ?? "").trim().toLowerCase() === exact || String(r.tin ?? "").trim() === exact)) {
      hits.push({ id: r.id, kind: 4 });
      continue;
    }
    const phone = String(r.phone ?? "").replace(/\D/g, "").replace(/^374/, "").replace(/^0+/, "");
    // a phone number typed with spaces ("091 007 019") is one number, not three words
    if (wholePhone && phone.includes(wholePhone)) {
      hits.push({ id: r.id, kind: 3 });
      continue;
    }
    let kind = 3;
    for (const w of words) {
      const k = matchKind(entry.prepared, w.replace(/^@/, ""));
      if (k) {
        kind = Math.min(kind, k);
        continue;
      }
      const digits = w.replace(/\D/g, "").replace(/^374/, "").replace(/^0+/, "");
      if (!(digits.length >= 3 && phone.includes(digits))) {
        kind = 0;
        break;
      }
    }
    if (kind) hits.push({ id: r.id, kind });
  }
  for (const id of preparedCustomers.keys()) if (!seen.has(id)) preparedCustomers.delete(id); // deleted customers
  return hits.sort((a, b) => b.kind - a.kind).map((h) => h.id);
}
