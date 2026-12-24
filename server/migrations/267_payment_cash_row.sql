-- Plan step X2 (docs/data-simplification-plan.md, Phase X; owner decisions 2026-12-24): pay and commission without the Excel, and the
-- automatic Cashflow row of a rep's payment. ONE rule for the app (money/paymentCashRow.js calls payment_cash_row_ensure) and for the
-- one-off backfill at the end of this file.
-- 1. cash_entries.customer_id: the customer of an app-made row (a customer without an ERP id has no erp_customer_id to name it).
--    origin 'app': a row the app made from a payment (every reader that treats manual rows as "not the Excel's" tests origin <> 'excel').
-- 2. payment_cash_links: which Cashflow rows record which app payment, and how much of each row ("app" = the row made for it, "adopted" =
--    the accountant's own identical row, "confirmed" = she said "already in Cashflow": several rows for one payment, or one row for several
--    payments). The live debt pairs a payment with its rows through these links first; a linked row is read-only on the Cashflow screen.
-- 3. payment_cash_checks: a payment whose Cashflow record cannot be decided without guessing (the customer has other unlinked rows the
--    accountant typed herself around its day) waits on the "Check with Cashflow" list for her answer. Until then nothing is created: her
--    rows count for pay, and the live debt's old pairing decides the money once.
ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS cash_entries_customer_id_idx ON cash_entries (customer_id, entry_date) WHERE customer_id IS NOT NULL;
ALTER TABLE cash_entries DROP CONSTRAINT IF EXISTS cash_entries_origin_check;
ALTER TABLE cash_entries ADD CONSTRAINT cash_entries_origin_check CHECK (origin = ANY (ARRAY['excel'::text, 'manual'::text, 'bank'::text, 'app'::text]));

CREATE TABLE IF NOT EXISTS payment_cash_links (
  payment_id    INTEGER NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  cash_entry_id INTEGER NOT NULL REFERENCES cash_entries(id) ON DELETE CASCADE,
  amount_amd    NUMERIC(16,2) NOT NULL CHECK (amount_amd > 0),
  how           TEXT NOT NULL CHECK (how IN ('app', 'adopted', 'confirmed')),
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (payment_id, cash_entry_id)
);
CREATE INDEX IF NOT EXISTS payment_cash_links_entry_idx ON payment_cash_links (cash_entry_id);
-- one row made by the app per payment, whatever runs at the same moment (an approval and a backfill)
CREATE UNIQUE INDEX IF NOT EXISTS payment_cash_links_app_uq ON payment_cash_links (payment_id) WHERE how = 'app';

CREATE TABLE IF NOT EXISTS payment_cash_checks (
  payment_id INTEGER PRIMARY KEY REFERENCES payments(id) ON DELETE CASCADE,
  held_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- before_stop: approved before the Excel stopped (eligible only through the 14 days before it): the Excel may already hold it
  reason     TEXT,
  decision   TEXT CHECK (decision IN ('in_cashflow', 'add_row', 'in_excel')),
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ
);

-- The Cashflow "Source" of a channel: the direction's own setting (sales_channels.cash_source, Admin), else the central "Cash" -- the same
-- answer as shared/salesChannelRules.js cashSourceOf once the rules are read from the table (test payWithoutExcel compares them).
CREATE OR REPLACE FUNCTION payment_cash_source(p_channel TEXT) RETURNS TEXT AS $$
  SELECT COALESCE((SELECT NULLIF(btrim(sc.cash_source), '') FROM sales_channels sc WHERE sc.code = p_channel), 'Cash')
$$ LANGUAGE sql STABLE;

-- Does the payment need its own Cashflow record from the app? Only while the Excel is stopped, and only money the Excel never got: made
-- after the stop, or approved after it -- or in the last 14 days before it (the Excel's last workbook may never have got it) -- and not
-- in the Excel: not approved by the Excel sync, its books-track copy not booked with an Excel row (a booking with an app row is not the
-- Excel's, nor one whose row is gone: a payment taken back and approved again), and no Excel cashflow line of the same customer and
-- amount within 5 days (money/paymentExcelMatch.js OLD_RULE_IN_EXCEL_SQL).
CREATE OR REPLACE FUNCTION payment_cash_eligible(p_payment INTEGER) RETURNS BOOLEAN AS $$
  SELECT COALESCE((
    SELECT p.status = 'approved' AND (
             p.payment_date > s.excel_stopped_at
             OR (COALESCE(p.approved_at, now()) > s.excel_stopped_at - interval '14 days' AND NOT COALESCE(p.approved_from_erp, false)
                 AND NOT EXISTS (SELECT 1 FROM customer_payments bk JOIN payment_book_links bl ON bl.payment_id = bk.id
                                  WHERE bk.legacy_payment_id = p.id AND bk.voided_at IS NULL AND bk.books_state <> 'open' AND bl.excel_row IS NOT NULL)
                 AND NOT (p.erp_customer_id_snapshot IS NOT NULL AND EXISTS (
                   SELECT 1 FROM erp_cashflow_lines cf WHERE cf.erp_customer_id = p.erp_customer_id_snapshot AND cf.amount_amd > 0
                      AND round(cf.amount_amd) = round(p.amount_amd)
                      AND cf.cashflow_date BETWEEN (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date - 5 AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date + 5))))
      FROM payments p, app_settings s WHERE p.id = p_payment AND s.id = 1 AND s.excel_stopped_at IS NOT NULL), false)
$$ LANGUAGE sql STABLE;

-- THE rule of the automatic row, inside the approving transaction. -> 'not_eligible' | 'exists' | 'held' | 'adopted' | 'created' | 'no_category'
--   a) her own row for exactly this money, typed by hand after the payment existed: same customer, same amount, dated on the payment day
--      up to 5 days later, no part of it linked yet -- ONE such row only -> adopted (linked). A bank row is never adopted;
--   b) any other row of the customer made in the app around the day (5 days either side) with a part still free (amount above what its
--      links hold), or two exact rows -> held: the payment waits on the "Check with Cashflow" list (nothing is guessed);
--   c) otherwise -> a new row: the payment's Yerevan day and amount, "Oil order", the cash desk of the customer's channel that day,
--      Sales Rep = that channel, Info "<rep> · app <id>".
-- p_force (her "Add a row" answer): c) straight away.
CREATE OR REPLACE FUNCTION payment_cash_row_ensure(p_payment INTEGER, p_actor INTEGER, p_force BOOLEAN DEFAULT false) RETURNS TEXT AS $$
DECLARE
  p RECORD;
  v_day DATE;
  v_erp TEXT;
  v_cat INTEGER;
  v_exact INTEGER[];
  v_entry INTEGER;
  v_channel TEXT;
  v_source TEXT;
  v_account INTEGER;
  v_check RECORD;
BEGIN
  -- the payment locked first (an approval, a backfill and a take-back never cross), and still approved
  PERFORM 1 FROM payments WHERE id = p_payment AND status = 'approved' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_eligible'; END IF;
  IF NOT payment_cash_eligible(p_payment) THEN RETURN 'not_eligible'; END IF;
  SELECT py.*, NULLIF(btrim(c.erp_customer_id), '') AS erp, COALESCE(u.name, py.sales_manager_name_snapshot) AS rep_name,
         NOT (py.payment_date > s.excel_stopped_at OR COALESCE(py.approved_at, now()) > s.excel_stopped_at) AS before_stop INTO p
    FROM payments py JOIN customers c ON c.id = py.customer_id LEFT JOIN users u ON u.id = py.sales_manager_id, app_settings s
   WHERE py.id = p_payment AND s.id = 1;
  IF EXISTS (SELECT 1 FROM payment_cash_links WHERE payment_id = p_payment) THEN RETURN 'exists'; END IF;
  SELECT * INTO v_check FROM payment_cash_checks WHERE payment_id = p_payment;
  IF v_check.decision = 'in_excel' THEN RETURN 'in_excel'; END IF;
  IF v_check.payment_id IS NOT NULL AND v_check.decision IS NULL AND NOT p_force THEN RETURN 'held'; END IF;
  -- approved before the stop (eligible only through the 14 days before it): the Excel may hold it under another amount, a later day or
  -- without the customer -- never made or adopted by itself, always her decision (third review 1)
  IF p.before_stop AND NOT p_force AND v_check.payment_id IS NULL THEN
    INSERT INTO payment_cash_checks (payment_id, reason) VALUES (p_payment, 'before_stop') ON CONFLICT (payment_id) DO NOTHING;
    RETURN 'held';
  END IF;
  SELECT id INTO v_cat FROM cash_categories WHERE lower(name) = 'oil order' ORDER BY id LIMIT 1;
  IF v_cat IS NULL THEN RETURN 'no_category'; END IF;
  v_day := (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date;
  v_erp := p.erp;
  IF NOT p_force AND v_check.decision IS DISTINCT FROM 'add_row' THEN
    SELECT array_agg(e.id ORDER BY e.id) INTO v_exact
      FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND lower(k.name) = 'oil order'
     WHERE e.entry_date BETWEEN v_day AND v_day + 5 AND e.origin = 'manual' AND e.amount_amd > 0
       AND round(e.amount_amd) = round(p.amount_amd) AND e.created_at >= p.created_at
       AND (e.customer_id = p.customer_id OR (e.customer_id IS NULL AND v_erp IS NOT NULL AND btrim(e.erp_customer_id) = v_erp))
       AND NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.cash_entry_id = e.id);
    IF cardinality(v_exact) = 1 THEN
      PERFORM 1 FROM cash_entries WHERE id = v_exact[1] FOR UPDATE;
      IF NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.cash_entry_id = v_exact[1]) THEN
        INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how, created_by) VALUES (p_payment, v_exact[1], p.amount_amd, 'adopted', p_actor);
        UPDATE cash_entries SET customer_id = COALESCE(customer_id, p.customer_id), updated_at = now() WHERE id = v_exact[1];
        INSERT INTO cash_entry_log (entry_id, action, user_id, note) VALUES (v_exact[1], 'update', p_actor, 'Linked to app payment ' || p_payment);
        RETURN 'adopted';
      END IF;
    END IF;
    IF cardinality(v_exact) > 0 OR EXISTS (
        SELECT 1 FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND lower(k.name) = 'oil order'
         WHERE e.entry_date BETWEEN v_day - 5 AND v_day + 5 AND e.origin <> 'excel' AND e.amount_amd > 0
           AND (e.customer_id = p.customer_id OR (e.customer_id IS NULL AND v_erp IS NOT NULL AND btrim(e.erp_customer_id) = v_erp))
           AND round(e.amount_amd) > round(COALESCE((SELECT SUM(l.amount_amd) FROM payment_cash_links l WHERE l.cash_entry_id = e.id), 0))) THEN
      INSERT INTO payment_cash_checks (payment_id) VALUES (p_payment) ON CONFLICT (payment_id) DO NOTHING;
      RETURN 'held';
    END IF;
  END IF;
  v_channel := COALESCE(customer_channel_on(p.customer_id, v_day), NULLIF(btrim(p.sales_channel), ''));
  v_source := payment_cash_source(v_channel);
  SELECT a.id INTO v_account FROM cash_accounts a
   WHERE lower(a.name) = lower(v_source) OR lower(v_source) = ANY (SELECT lower(x) FROM unnest(a.excel_aliases) x) OR lower(a.name) = 'cash' OR a.kind = 'cash'
   ORDER BY a.active DESC, (lower(a.name) = lower(v_source) OR lower(v_source) = ANY (SELECT lower(x) FROM unnest(a.excel_aliases) x)) DESC,
            (lower(a.name) = 'cash') DESC, a.sort_order, a.name
   LIMIT 1;
  INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, info, sales_rep, origin, customer_id, created_by)
  VALUES (v_day, p.amount_amd, 'AMD', p.amount_amd, v_cat, v_account, v_erp, concat_ws(' · ', p.rep_name, 'app ' || p_payment), v_channel, 'app',
          p.customer_id, p_actor)
  RETURNING id INTO v_entry;
  INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how, created_by) VALUES (p_payment, v_entry, p.amount_amd, 'app', p_actor);
  INSERT INTO cash_entry_log (entry_id, action, user_id, after, note)
  SELECT v_entry, 'create', p_actor, to_jsonb(e), 'From app payment ' || p_payment FROM cash_entries e WHERE e.id = v_entry;
  RETURN 'created';
END $$ LANGUAGE plpgsql;

-- The backfill: every approved payment that needs a record and has none, oldest first (unclear ones go to the check list). Run once
-- below, and again whenever the Excel stop is set (erp/excelStopped.js setExcelStopped, in the same transaction): a stop set later than
-- its moment leaves the payments approved in between without a row. Running it again changes nothing. -> how many payments it decided.
CREATE OR REPLACE FUNCTION payment_cash_backfill() RETURNS INTEGER AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
  v_stop TIMESTAMPTZ;
BEGIN
  SELECT excel_stopped_at INTO v_stop FROM app_settings WHERE id = 1;
  IF v_stop IS NULL THEN RETURN 0; END IF;
  -- only the payments the rule can take (made or approved after the stop, or approved in the 14 days before it), by the stop as a value
  -- (indexes); the rule itself per payment (third review 4: 300,000 payments with nothing to do took 3.5 s when it ran on every one)
  FOR r IN SELECT p.id FROM payments p
            WHERE p.status = 'approved' AND (p.payment_date > v_stop OR p.approved_at > v_stop - interval '14 days')
              AND NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.payment_id = p.id)
              AND NOT EXISTS (SELECT 1 FROM payment_cash_checks k WHERE k.payment_id = p.id)
            ORDER BY p.payment_date, p.id
  LOOP
    IF payment_cash_eligible(r.id) THEN
      PERFORM payment_cash_row_ensure(r.id, NULL);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$ LANGUAGE plpgsql;
CREATE INDEX IF NOT EXISTS payments_approved_at_idx ON payments (approved_at) WHERE status = 'approved';

SELECT payment_cash_backfill();
