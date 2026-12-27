-- Record / unrecord a payment in Cashflow, and desks that follow the cash (docs/money-plan.md M2; owner's answers 2026-12-28: 1a, 2b, 3b).
-- 1. A payment is recorded by hand at any time (accountant, CEO, admin), also while the rep still holds the cash; approving its cash records
--    it by itself as before. Its row stands on the desk of whoever HOLDS the cash (it stood on the desk of the customer's sales channel).
-- 2. An approved hand-over of recorded cash moves it from desk to desk: a pair of "Transfer" rows (internal: never income or expense) per
--    hand-over (cash_desk_moves), with the payments it carries, so correcting or undoing the hand-over corrects the pair.
-- 3. Taken out of Cashflow by a person (payment_cash_off): nothing puts it back by itself while the payment stays approved.
ALTER TABLE payment_cash_links ADD COLUMN IF NOT EXISTS by_hand BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS payment_cash_off (
  payment_id INTEGER PRIMARY KEY REFERENCES payments(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  by_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The payments of a hand-over (or of a direct approval: no hand-over) that stood on from_account, now on to_account.
CREATE TABLE IF NOT EXISTS cash_desk_moves (
  id           SERIAL PRIMARY KEY,
  handoff_id   INTEGER REFERENCES cash_handoffs(id) ON DELETE SET NULL,
  from_account INTEGER NOT NULL REFERENCES cash_accounts(id) ON DELETE RESTRICT,
  to_account   INTEGER NOT NULL REFERENCES cash_accounts(id) ON DELETE RESTRICT,
  amount_amd   NUMERIC(16,2) NOT NULL CHECK (amount_amd > 0),
  out_entry_id INTEGER NOT NULL REFERENCES cash_entries(id) ON DELETE RESTRICT,
  in_entry_id  INTEGER NOT NULL REFERENCES cash_entries(id) ON DELETE RESTRICT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_account <> to_account)
);
CREATE INDEX IF NOT EXISTS cash_desk_moves_handoff_idx ON cash_desk_moves (handoff_id);
CREATE UNIQUE INDEX IF NOT EXISTS cash_desk_moves_out_uq ON cash_desk_moves (out_entry_id);
CREATE UNIQUE INDEX IF NOT EXISTS cash_desk_moves_in_uq ON cash_desk_moves (in_entry_id);
CREATE TABLE IF NOT EXISTS cash_desk_move_items (
  move_id    INTEGER NOT NULL REFERENCES cash_desk_moves(id) ON DELETE CASCADE,
  payment_id INTEGER NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  amount_amd NUMERIC(16,2) NOT NULL,
  PRIMARY KEY (move_id, payment_id)
);
CREATE INDEX IF NOT EXISTS cash_desk_move_items_payment_idx ON cash_desk_move_items (payment_id, move_id);

-- The cash desk a person's cash stands on: the one they hold (payments2/desks.js deskMap: the first by its order); an office person without
-- one: the central "Cash"; anybody else gets a desk of their own the first time, as every rep does ("SM <name> desk"). NULL = no such person.
CREATE OR REPLACE FUNCTION cash_desk_of(p_user INTEGER) RETURNS INTEGER AS $$
DECLARE
  u RECORD;
  v_id INTEGER;
  v_base TEXT;
  v_name TEXT;
  n INTEGER := 1;
BEGIN
  SELECT id, name, role INTO u FROM users WHERE id = p_user;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.id INTO v_id FROM cash_desk_holders h JOIN cash_accounts a ON a.id = h.account_id
   WHERE h.user_id = p_user AND a.kind = 'cash' AND a.active ORDER BY a.sort_order, a.id LIMIT 1;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  IF u.role IN ('accountant', 'ceo', 'admin') THEN
    SELECT a.id INTO v_id FROM cash_accounts a WHERE a.kind = 'cash' OR lower(a.name) = 'cash'
     ORDER BY a.active DESC, (lower(a.name) = 'cash') DESC, (a.auto_for_user_id IS NULL) DESC, a.sort_order, a.id LIMIT 1;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cash_desk_of'));
  SELECT a.id INTO v_id FROM cash_accounts a WHERE a.auto_for_user_id = p_user AND a.kind = 'cash' ORDER BY a.id LIMIT 1;
  IF v_id IS NOT NULL THEN
    UPDATE cash_accounts SET active = true WHERE id = v_id;
  ELSE
    v_base := left(btrim(CASE WHEN u.role = 'sales_manager' THEN 'SM ' ELSE '' END || u.name || ' desk'), 60);
    v_name := v_base;
    WHILE EXISTS (SELECT 1 FROM cash_accounts a WHERE lower(a.name) = lower(v_name) OR lower(v_name) = ANY (SELECT lower(x) FROM unnest(a.excel_aliases) x)) LOOP
      n := n + 1;
      v_name := v_base || ' ' || n;
    END LOOP;
    INSERT INTO cash_accounts (name, kind, auto_for_user_id) VALUES (v_name, 'cash', p_user) RETURNING id INTO v_id;
  END IF;
  INSERT INTO cash_desk_holders (account_id, user_id) VALUES (v_id, p_user) ON CONFLICT DO NOTHING;
  RETURN v_id;
END $$ LANGUAGE plpgsql;

-- Does the payment need its own Cashflow record (migration 267)? The same rule; a payment still waiting for approval can be recorded too.
CREATE OR REPLACE FUNCTION payment_cash_eligible(p_payment INTEGER) RETURNS BOOLEAN AS $$
  SELECT COALESCE((
    SELECT p.status <> 'rejected' AND (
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

-- Recorded by a person: any age (2b), as long as the Excel does not hold the money by the same three signs the rule above looks at.
CREATE OR REPLACE FUNCTION payment_cash_by_hand_ok(p_payment INTEGER) RETURNS BOOLEAN AS $$
  SELECT COALESCE((
    SELECT p.status <> 'rejected' AND (p.payment_date > s.excel_stopped_at OR (
             NOT COALESCE(p.approved_from_erp, false)
             AND NOT EXISTS (SELECT 1 FROM customer_payments bk JOIN payment_book_links bl ON bl.payment_id = bk.id
                              WHERE bk.legacy_payment_id = p.id AND bk.voided_at IS NULL AND bk.books_state <> 'open' AND bl.excel_row IS NOT NULL)
             AND NOT (p.erp_customer_id_snapshot IS NOT NULL AND EXISTS (
               SELECT 1 FROM erp_cashflow_lines cf WHERE cf.erp_customer_id = p.erp_customer_id_snapshot AND cf.amount_amd > 0
                  AND round(cf.amount_amd) = round(p.amount_amd)
                  AND cf.cashflow_date BETWEEN (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date - 5 AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date + 5))))
      FROM payments p, app_settings s WHERE p.id = p_payment AND s.id = 1 AND s.excel_stopped_at IS NOT NULL), false)
$$ LANGUAGE sql STABLE;

-- Migration 267's rule of a payment's row, with: the holder's desk, p_by_hand (a person records it: a waiting payment too), and what a person
-- took out stays out. The old three-argument form goes; a call with three arguments (the app before this release) reaches this one.
DROP FUNCTION IF EXISTS payment_cash_row_ensure(INTEGER, INTEGER, BOOLEAN);
CREATE OR REPLACE FUNCTION payment_cash_row_ensure(p_payment INTEGER, p_actor INTEGER, p_force BOOLEAN DEFAULT false, p_by_hand BOOLEAN DEFAULT false) RETURNS TEXT AS $$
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
  PERFORM 1 FROM payments WHERE id = p_payment AND (status = 'approved' OR (p_by_hand AND status = 'pending')) FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_eligible'; END IF;
  IF NOT payment_cash_eligible(p_payment) AND NOT (p_by_hand AND payment_cash_by_hand_ok(p_payment)) THEN RETURN 'not_eligible'; END IF;
  SELECT py.*, NULLIF(btrim(c.erp_customer_id), '') AS erp, COALESCE(u.name, py.sales_manager_name_snapshot) AS rep_name,
         NOT (py.payment_date > s.excel_stopped_at OR COALESCE(py.approved_at, now()) > s.excel_stopped_at) AS before_stop INTO p
    FROM payments py JOIN customers c ON c.id = py.customer_id LEFT JOIN users u ON u.id = py.sales_manager_id, app_settings s
   WHERE py.id = p_payment AND s.id = 1;
  IF EXISTS (SELECT 1 FROM payment_cash_links WHERE payment_id = p_payment) THEN RETURN 'exists'; END IF;
  -- a person took it out of Cashflow: only a person puts it back
  IF NOT p_by_hand AND EXISTS (SELECT 1 FROM payment_cash_off WHERE payment_id = p_payment) THEN RETURN 'unrecorded'; END IF;
  SELECT * INTO v_check FROM payment_cash_checks WHERE payment_id = p_payment;
  IF v_check.decision = 'in_excel' THEN RETURN 'in_excel'; END IF;
  IF v_check.payment_id IS NOT NULL AND v_check.decision IS NULL AND NOT p_force THEN RETURN 'held'; END IF;
  -- approved before the stop (eligible only through the 14 days before it): the Excel may hold it under another amount, a later day or
  -- without the customer -- never made or adopted by itself, always her decision (third review 1)
  -- (by hand: the person was shown the Excel's rows around the day and answered, paymentRecording.js)
  IF p.before_stop AND NOT p_force AND NOT p_by_hand AND v_check.payment_id IS NULL THEN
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
        INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how, created_by, by_hand) VALUES (p_payment, v_exact[1], p.amount_amd, 'adopted', p_actor, p_by_hand);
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
  -- the desk of whoever holds the cash; nobody known: the old answer, the cash desk of the customer's channel
  v_account := cash_desk_of(COALESCE(p.current_holder_id, p.sales_manager_id));
  v_source := payment_cash_source(v_channel);
  IF v_account IS NULL THEN SELECT a.id INTO v_account FROM cash_accounts a
   WHERE lower(a.name) = lower(v_source) OR lower(v_source) = ANY (SELECT lower(x) FROM unnest(a.excel_aliases) x) OR lower(a.name) = 'cash' OR a.kind = 'cash'
   ORDER BY a.active DESC, (lower(a.name) = lower(v_source) OR lower(v_source) = ANY (SELECT lower(x) FROM unnest(a.excel_aliases) x)) DESC,
            (lower(a.name) = 'cash') DESC, a.sort_order, a.name
   LIMIT 1;
  END IF;
  INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, erp_customer_id, info, sales_rep, origin, customer_id, created_by)
  VALUES (v_day, p.amount_amd, 'AMD', p.amount_amd, v_cat, v_account, v_erp, concat_ws(' · ', p.rep_name, 'app ' || p_payment), v_channel, 'app',
          p.customer_id, p_actor)
  RETURNING id INTO v_entry;
  INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how, created_by, by_hand) VALUES (p_payment, v_entry, p.amount_amd, 'app', p_actor, p_by_hand);
  INSERT INTO cash_entry_log (entry_id, action, user_id, after, note)
  SELECT v_entry, 'create', p_actor, to_jsonb(e), 'From app payment ' || p_payment FROM cash_entries e WHERE e.id = v_entry;
  RETURN 'created';
END $$ LANGUAGE plpgsql;
