-- The product card's supplier (owner, 2026-12-10: "Supplier (optional)" on every product card): the company the product is normally bought
-- from. Optional; a product's real purchases still say who sold each lot (purchase_invoices.supplier_id).
ALTER TABLE products ADD COLUMN IF NOT EXISTS supplier_id integer REFERENCES suppliers(id) ON DELETE SET NULL;
