-- New products right from New purchase (owner, 2026-12-10: "brand new products ... add them right from the new purchase page").
-- products.purchase_supplier = the supplier this product is ordered from while no received purchase says otherwise: a product never bought
-- (created on the New purchase page) or one now bought from another supplier shows in that supplier's New purchase list. A received
-- purchase after purchase_supplier_at wins again (products/purchaseSuggestionsData.js). Additive.
ALTER TABLE products ADD COLUMN IF NOT EXISTS purchase_supplier TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS purchase_supplier_at TIMESTAMPTZ;

-- the task "set the selling price" when goods arrive for a product that has none yet (products/supplierProducts.js)
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_auto_kind_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_auto_kind_check CHECK (auto_kind IN
  ('debt_collection', 'reorder_followup', 'dead_stock', 'fx_review', 'excel_upload', 'data_quality', 'data_missing', 'order_waiting', 'downpayment',
   'cash_handoff_unconfirmed', 'cash_sheet_not_recorded', 'cash_discrepancy', 'order_not_in_excel', 'document_unsigned', 'cancel_putback', 'sales_step',
   'cash_balance_check', 'purchase_difference', 'purchase_late', 'product_price_missing'));
