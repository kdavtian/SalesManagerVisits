// The shop's shelf page (owner, 2026-12-13): tapping "Products at this shop" on the customer card opens what the latest shelf check recorded
// -- our products (with their catalogue photo), Castrol / Lotos / Royal, the competitors -- who recorded it and when, the earlier checks, and
// the latest shelf photos. Rules only; the route is field/routes/shelf.js.
//
// A "shelf check" is a visit that recorded the shelf (shelfData.js shelfRecordedSql) or ticked the products it found (available_products).
// Who may open it: whoever reaches the customer (customers/customerAccess.js, checked by the route). Shelf data belongs to the shop, not to
// the rep (owner, 2026-12-13): a rep given a shop sees every shelf check and shelf photo of it, named, the previous rep's included. Other
// visit photos stay with the rep who took them (mayOpenCheckinPhoto, the rule of GET /api/checkins/photos/:id).
import { pool } from "../db/pool.js";
import { shelfRecordedSql } from "./shelfData.js";
import { seesAllActivity } from "../shared/roles.js";
import { mayReachCustomerRow } from "../customers/customerAccess.js";
import { NAME_KEY_SQL } from "../products/nameKeySql.js";

// What a check-in photo shows; an older phone sends no type (NULL, read as "other").
export const PHOTO_TYPES = ["shelf", "storefront", "other"];
const HISTORY_LIMIT = 30;
const PHOTOS_LIMIT = 12;

/** The photo_types field of a check-in (JSON array, one entry per uploaded photo, same order) -> one type or null per photo. */
export function parsePhotoTypes(raw, count) {
  let list = [];
  if (typeof raw === "string" && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  return Array.from({ length: count }, (_, i) => (PHOTO_TYPES.includes(list[i]) ? list[i] : null));
}

const shelfCheckSql = (alias) => `(${shelfRecordedSql(alias)} OR COALESCE(cardinality(${alias}.available_products), 0) > 0)`;

// "Castrol — EDGE 5W-30 4L" (how the check-in writes a product it found: brand — name) -> { brand, name }
function splitProductLabel(label) {
  const at = label.indexOf(" — ");
  return at > 0 ? { brand: label.slice(0, at), name: label.slice(at + 3) } : { brand: null, name: label };
}

// The catalogue product of each label (same name and brand, whatever the case or spacing), for its photo and size; a label no product has
// keeps its own text and gets no photo.
async function catalogueProducts(labels, db) {
  if (!labels.length) return [];
  const parts = labels.map(splitProductLabel);
  // The catalogue is keyed ONCE (name key + brand key, one regex per product) and joined to the labels by key -- not a scan of every
  // product per label (review 2026-12-13). One product per key: active first, then one with a photo, then the lowest id. A label without
  // a brand matches its name alone.
  const { rows } = await db.query(
    `WITH x AS (
       SELECT ord, ${NAME_KEY_SQL("name")} AS nk, ${NAME_KEY_SQL("brand")} AS bk
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u(brand, name, ord)
     ), cat AS (
       SELECT k.* FROM (
         SELECT ${NAME_KEY_SQL("p.name")} AS nk, ${NAME_KEY_SQL("p.brand")} AS bk, p.id, p.name, p.brand, p.unit, p.image_path, p.active FROM products p
       ) k
       WHERE k.nk IN (SELECT nk FROM x)
     ), by_brand AS (
       SELECT DISTINCT ON (nk, bk) * FROM cat WHERE bk IS NOT NULL ORDER BY nk, bk, active DESC, (image_path IS NOT NULL) DESC, id
     ), by_name AS (
       SELECT DISTINCT ON (nk) * FROM cat ORDER BY nk, active DESC, (image_path IS NOT NULL) DESC, id
     )
     SELECT x.ord::int AS ord, COALESCE(b.id, n.id) AS id, COALESCE(b.name, n.name) AS name, COALESCE(b.brand, n.brand) AS brand,
            COALESCE(b.unit, n.unit) AS unit, COALESCE(b.image_path, n.image_path) AS image_path
     FROM x
     LEFT JOIN by_brand b ON x.bk IS NOT NULL AND b.nk = x.nk AND b.bk = x.bk
     LEFT JOIN by_name n ON x.bk IS NULL AND n.nk = x.nk
     ORDER BY x.ord`,
    [parts.map((p) => p.brand), parts.map((p) => p.name)]
  );
  return rows.map((r, i) => ({
    label: labels[i],
    name: r.name ?? parts[i].name,
    brand: r.brand ?? parts[i].brand,
    unit: r.unit ?? null,
    product_id: r.id ?? null,
    image_v: r.image_path ?? null, // the cache key of /api/products/:id/image (null = no photo: the page draws a bottle outline)
  }));
}

// One check as the page draws it
function checkOf(row) {
  const bs = row.brand_status ?? {};
  const list = (k) => (Array.isArray(bs[k]) ? bs[k].filter((v) => typeof v === "string") : []);
  const packs = bs.competitor_packs && typeof bs.competitor_packs === "object" && !Array.isArray(bs.competitor_packs) ? bs.competitor_packs : {};
  const keys = [...new Set([...list("competitors"), ...Object.keys(packs)])];
  return {
    id: row.id,
    timestamp: row.timestamp,
    user_name: row.user_name,
    groups: { castrol: list("castrol"), lotos: list("lotos"), royal: list("royal") },
    // bottles / drum / ["none"] (not available); [] = on the shelf, the visit did not say how (visits before 2026-11-19)
    competitors: keys.map((key) => ({ key, packs: Array.isArray(packs[key]) ? packs[key] : [] })),
  };
}

/**
 * The shelf page of a customer the user reaches (the caller checks customerAccess first).
 * checkinId: one of the earlier checks; absent = the latest. Returns null when that check is not one of this customer's shelf checks.
 */
export async function loadShelfPage(user, customerId, checkinId = null, db = pool) {
  // Everyone who reaches the shop (the route checked customerAccess) sees all its shelf checks and shelf photos, named (owner, 2026-12-13).
  const params = [customerId];
  const COLUMNS = "ch.id, ch.timestamp, u.name AS user_name, ch.brand_status, ch.available_products";
  const FROM = "FROM checkins ch JOIN users u ON u.id = ch.user_id";
  const [{ rows: [customer] }, { rows: history }, { rows: photos }] = await Promise.all([
    db.query("SELECT id, name FROM customers WHERE id = $1", [customerId]),
    db.query(
      `SELECT ${COLUMNS} ${FROM}
       WHERE ch.customer_id = $1 AND ${shelfCheckSql("ch")}
       ORDER BY ch.timestamp DESC, ch.id DESC
       LIMIT ${HISTORY_LIMIT}`,
      params
    ),
    db.query(
      `SELECT cp.id, ch.id AS checkin_id, ch.timestamp, u.name AS user_name
       FROM checkin_photos cp JOIN checkins ch ON ch.id = cp.checkin_id JOIN users u ON u.id = ch.user_id
       WHERE ch.customer_id = $1 AND cp.photo_type = 'shelf'
       ORDER BY ch.timestamp DESC, cp.id
       LIMIT ${PHOTOS_LIMIT}`,
      params
    ),
  ]);
  if (!customer) return null;

  let selected = history[0] ?? null;
  if (checkinId != null) {
    selected = history.find((h) => h.id === checkinId) ?? null;
    if (!selected) {
      // an older check than the list holds: still one of this customer's shelf checks?
      const { rows } = await db.query(
        `SELECT ${COLUMNS} ${FROM}
         WHERE ch.customer_id = $1 AND ${shelfCheckSql("ch")} AND ch.id = $${params.length + 1}`,
        [...params, checkinId]
      );
      if (!rows[0]) return null;
      selected = rows[0];
    }
  }
  const check = selected ? { ...checkOf(selected), products: await catalogueProducts(selected.available_products ?? [], db) } : null;
  return {
    customer,
    check,
    history: history.map((h) => ({ id: h.id, timestamp: h.timestamp, user_name: h.user_name })),
    photos,
  };
}

/**
 * May the user open this check-in photo (GET /api/checkins/photos/:id)? The people who see all activity and the rep who took it; and a
 * SHELF photo, anyone who reaches the shop now (a rep given the shop sees its shelf history, owner 2026-12-13). Other photos stay private.
 * row: { user_id, photo_type, assigned_manager_id, sales_channel, checkin_for_all } (the photo's check-in and customer).
 */
export async function mayOpenCheckinPhoto(user, row) {
  if (seesAllActivity(user.role) || row.user_id === user.id) return true;
  return row.photo_type === "shelf" && mayReachCustomerRow(user, row);
}
