// One lock order for the product rows (independent review of plan step C2): every writer that changes many products in one transaction
// takes them first in id order, FOR NO KEY UPDATE, so two writers wait for each other instead of deadlocking (the cost ledger holds two or
// more products at once; the Excel sync, applyLandingCosts and take-Excel change hundreds in heap order). NO KEY: a purchase or order line
// inserted in the same transaction holds FOR KEY SHARE on its product through the foreign key, which NO KEY UPDATE does not wait on.

/** Locks the products (null = every product) in id order inside the caller's transaction. */
export async function lockProductsInOrder(db, productIds = null) {
  if (Array.isArray(productIds) && !productIds.length) return;
  await db.query("SELECT id FROM products WHERE ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY id FOR NO KEY UPDATE", [productIds]);
}

/** The same for products named by their Excel id (the Excel sync and the switches). */
export async function lockErpProductsInOrder(db, erpIds) {
  if (!erpIds?.length) return;
  await db.query("SELECT id FROM products WHERE erp_product_id = ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE", [erpIds]);
}
