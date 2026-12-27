-- Tender deposits (owner, 2026-12-27): the security paid for a tender comes back (lost: within 7 days, won: up to a year), so it is money to
-- get back, not a cost. A tender has its ID, who holds the money and when it should return; its Cashflow rows carry tender_id. What is still
-- owed = the rows of the "Tender deposits" category (never counted as money in or out). A bank guarantee moves no money: only its fee is a
-- cost. Additive.
CREATE TABLE IF NOT EXISTS tenders (
  id              serial PRIMARY KEY,
  code            text NOT NULL,                       -- the tender's own ID
  holder          text,                                -- the customer that holds the deposit
  status          text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'won', 'lost')),
  due_date        date,                                -- when the deposit should be back
  guarantee_amd   numeric(16, 2),                      -- a bank guarantee instead of (or beside) money
  guarantee_until date,
  note            text,
  late_task_for   date,                                -- the due date the accountant's task was made for ...
  late_admin_for  date,                                -- ... and the admin's, 7 days later
  client_ref      text UNIQUE,                         -- one tap = one tender, also when it is sent again
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS tenders_code_uq ON tenders (lower(code));

ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS tender_id integer REFERENCES tenders(id) ON DELETE SET NULL;
ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS client_ref text;  -- one tap = one row, also when it is sent again
-- the two rows of a deposit that is not coming back (tenders.js): they live and go together, on no account, because no money moves
ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS tender_kept boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS cash_entries_tender_idx ON cash_entries (tender_id) WHERE tender_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cash_entries_client_ref_uq ON cash_entries (client_ref) WHERE client_ref IS NOT NULL;

INSERT INTO cash_categories (name, name_hy, kind, sort_order, is_group, direction, section)
SELECT 'Tender deposits', 'Տենդերի ապահովում', 'internal', 45, true, 'both', 'internal'
WHERE NOT EXISTS (SELECT 1 FROM cash_categories WHERE lower(name) = 'tender deposits');
INSERT INTO cash_categories (name, name_hy, kind, sort_order, parent_id, direction, section)
SELECT v.name, v.hy, 'expense', 95, (SELECT id FROM cash_categories WHERE lower(name) = 'running costs' AND is_group), 'out', 'operating'
FROM (VALUES ('Bank guarantee fee', 'Բանկային երաշխիքի վճար'), ('Lost tender deposit', 'Չվերադարձված տենդերի ապահովում')) AS v(name, hy)
WHERE NOT EXISTS (SELECT 1 FROM cash_categories c WHERE lower(c.name) = lower(v.name));

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_auto_kind_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_auto_kind_check CHECK (auto_kind IN
  ('debt_collection', 'reorder_followup', 'dead_stock', 'fx_review', 'excel_upload', 'data_quality', 'data_missing', 'order_waiting', 'downpayment',
   'cash_handoff_unconfirmed', 'cash_sheet_not_recorded', 'cash_discrepancy', 'order_not_in_excel', 'document_unsigned', 'cancel_putback', 'sales_step',
   'cash_balance_check', 'purchase_difference', 'purchase_late', 'tender_late'));
