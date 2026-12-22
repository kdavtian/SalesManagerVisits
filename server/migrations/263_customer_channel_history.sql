-- Plan step D1a (docs/data-simplification-plan.md, Phase D; owner decisions 2026-12-22): a customer's sales channel gets a dated
-- history, and a channel has ONE rep per period. Foundations only: nothing reads the history yet (D1c/D1d), no screen changes.
-- Additive only: no column is dropped or renamed, customers.sales_channel and staff_assignments keep every value they have today.

-- ---- 1. customer -> channel, by date ---------------------------------------------------------------------------------------------
-- A row = the customer was in channel_code from from_date to to_date (NULL = still). Per customer: at most one open row, periods never
-- overlap. channel_code is the customer's value exactly as stored (free text before 2026-11-12: a value that is no active
-- sales_channels code is kept as it is and shown on the "To sort out" list, never rewritten here).
CREATE TABLE IF NOT EXISTS customer_channel_history (
  id            SERIAL PRIMARY KEY,
  customer_id   INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  channel_code  TEXT NOT NULL CHECK (btrim(channel_code) <> ''),
  from_date     DATE NOT NULL,
  to_date       DATE,
  reason        TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (to_date IS NULL OR to_date >= from_date)
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_channel_history_open_uq ON customer_channel_history (customer_id) WHERE to_date IS NULL;
CREATE INDEX IF NOT EXISTS customer_channel_history_customer_idx ON customer_channel_history (customer_id, from_date);

-- Every change, append-only (the rows above are trimmed and replaced when a change is backdated: this keeps what was done, by whom, why).
CREATE TABLE IF NOT EXISTS customer_channel_log (
  id            SERIAL PRIMARY KEY,
  customer_id   INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  old_channel   TEXT,          -- the channel on from_date before the change
  new_channel   TEXT,          -- NULL = no channel from from_date
  from_date     DATE NOT NULL,
  reason        TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_channel_log_customer_idx ON customer_channel_log (customer_id, created_at);

-- THE comparison rule for channel text (server/src/customers/channelHistoryRules.js sameChannelKey is the same in JavaScript): runs of
-- whitespace become one space, outer spaces go, case is ignored ("SM YVN " = "sm  yvn"). Stored values are never rewritten with it.
CREATE OR REPLACE FUNCTION channel_key(p TEXT) RETURNS TEXT AS $$
  SELECT lower(btrim(regexp_replace(COALESCE(p, ''), '\s+', ' ', 'g')))
$$ LANGUAGE sql IMMUTABLE;

-- Periods of one customer never overlap (a trigger, not an EXCLUDE constraint: btree_gist may not be installed).
CREATE OR REPLACE FUNCTION customer_channel_history_no_overlap() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM customer_channel_history o
     WHERE o.customer_id = NEW.customer_id AND o.id <> NEW.id
       AND o.from_date <= COALESCE(NEW.to_date, 'infinity'::date) AND COALESCE(o.to_date, 'infinity'::date) >= NEW.from_date
  ) THEN
    RAISE EXCEPTION 'customer % already has a channel on some of the days % to %', NEW.customer_id, NEW.from_date, COALESCE(NEW.to_date::text, 'open')
      USING ERRCODE = 'KD002';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS customer_channel_history_no_overlap ON customer_channel_history;
CREATE TRIGGER customer_channel_history_no_overlap BEFORE INSERT OR UPDATE ON customer_channel_history
  FOR EACH ROW EXECUTE FUNCTION customer_channel_history_no_overlap();

-- The customer's channel on a day (NULL = none). For the reports of D1d: "the channel that owned the customer on the document's date".
-- One customer at a time (a card, a check). A plain SQL function, but it is NOT inlined when called in a SELECT list, so calling it per row
-- of a big report is slow: reports (D1d) join customer_channel_history by range instead (LATERAL / from_date <= day AND (to_date IS NULL
-- OR to_date >= day)).
CREATE OR REPLACE FUNCTION customer_channel_on(p_customer INTEGER, p_day DATE) RETURNS TEXT AS $$
  SELECT channel_code FROM customer_channel_history
   WHERE customer_id = p_customer AND from_date <= p_day AND (to_date IS NULL OR to_date >= p_day)
   LIMIT 1
$$ LANGUAGE sql STABLE;

-- THE one way the history changes: "from p_from on, the customer is in p_code" (NULL / blank = in no channel). Everything from p_from on
-- is replaced: the row covering p_from ends the day before, later rows go, the new row is open. A customer's FIRST channel covers its
-- whole past (from the opening day 2000-01-01, as the backfill below), so a document older than the customer's card still finds it.
-- Does NOT write customers.sales_channel (server/src/customers/channelHistory.js does, in the same transaction). -> true when changed.
CREATE OR REPLACE FUNCTION customer_channel_set(p_customer INTEGER, p_code TEXT, p_from DATE, p_reason TEXT, p_actor INTEGER)
RETURNS BOOLEAN AS $$
DECLARE
  v_code TEXT := CASE WHEN btrim(COALESCE(p_code, '')) = '' THEN NULL ELSE p_code END;
  v_old TEXT;
  v_open DATE;
  v_found BOOLEAN;
  v_today DATE;
  v_fresh_id INTEGER;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM customer_channel_history WHERE customer_id = p_customer) THEN
    IF v_code IS NULL THEN RETURN false; END IF;
    INSERT INTO customer_channel_history (customer_id, channel_code, from_date, reason, created_by)
    VALUES (p_customer, v_code, DATE '2000-01-01', p_reason, p_actor);
    INSERT INTO customer_channel_log (customer_id, old_channel, new_channel, from_date, reason, created_by)
    VALUES (p_customer, NULL, v_code, DATE '2000-01-01', p_reason, p_actor);
    RETURN true;
  END IF;
  -- A card's first channel corrected on the day it was given (a new card made with PA at 10:00, PB at 10:05; or an old card without a
  -- channel given PA, then PB the same day): the opening row takes the new channel (or goes, for "no channel"), so the whole past reads
  -- the corrected channel, as if the card had been made with it. Never for a backfilled ('opening') row, never on another day.
  v_today := (now() AT TIME ZONE 'Asia/Yerevan')::date;
  IF p_from = v_today THEN
    SELECT h.id, h.channel_code INTO v_fresh_id, v_old
      FROM customer_channel_history h JOIN customers c ON c.id = h.customer_id
     WHERE h.customer_id = p_customer AND h.from_date = DATE '2000-01-01' AND h.to_date IS NULL
       AND h.reason IS DISTINCT FROM 'opening'
       AND ((h.created_at AT TIME ZONE 'Asia/Yerevan')::date = v_today OR (c.created_at AT TIME ZONE 'Asia/Yerevan')::date = v_today)
       AND NOT EXISTS (SELECT 1 FROM customer_channel_history o WHERE o.customer_id = p_customer AND o.id <> h.id);
    IF v_fresh_id IS NOT NULL THEN
      IF v_code IS NOT DISTINCT FROM v_old THEN RETURN false; END IF;
      IF v_code IS NULL THEN
        DELETE FROM customer_channel_history WHERE id = v_fresh_id;
      ELSE
        UPDATE customer_channel_history SET channel_code = v_code, reason = p_reason, created_by = COALESCE(p_actor, created_by) WHERE id = v_fresh_id;
      END IF;
      INSERT INTO customer_channel_log (customer_id, old_channel, new_channel, from_date, reason, created_by)
      VALUES (p_customer, v_old, v_code, DATE '2000-01-01', p_reason, p_actor);
      RETURN true;
    END IF;
  END IF;
  SELECT channel_code, to_date, true INTO v_old, v_open, v_found FROM customer_channel_history
   WHERE customer_id = p_customer AND from_date <= p_from AND (to_date IS NULL OR to_date >= p_from);
  -- already so from that day on: nothing to do
  IF NOT EXISTS (SELECT 1 FROM customer_channel_history WHERE customer_id = p_customer AND from_date > p_from) THEN
    IF v_code IS NULL AND v_found IS NULL THEN RETURN false; END IF;
    IF v_code IS NOT NULL AND v_old = v_code AND v_open IS NULL THEN RETURN false; END IF;
  END IF;
  DELETE FROM customer_channel_history WHERE customer_id = p_customer AND from_date >= p_from;
  UPDATE customer_channel_history SET to_date = p_from - 1
   WHERE customer_id = p_customer AND from_date < p_from AND (to_date IS NULL OR to_date >= p_from);
  IF v_code IS NOT NULL THEN
    -- the period just before is the same channel: it simply goes on
    UPDATE customer_channel_history SET to_date = NULL
     WHERE customer_id = p_customer AND to_date = p_from - 1 AND channel_code = v_code;
    IF NOT FOUND THEN
      INSERT INTO customer_channel_history (customer_id, channel_code, from_date, reason, created_by)
      VALUES (p_customer, v_code, p_from, p_reason, p_actor);
    END IF;
  END IF;
  INSERT INTO customer_channel_log (customer_id, old_channel, new_channel, from_date, reason, created_by)
  VALUES (p_customer, v_old, v_code, p_from, p_reason, p_actor);
  RETURN true;
END;
$$ LANGUAGE plpgsql;

-- Backfill: every customer with a channel today has had it since the opening day (nothing kept the history before; a document of any
-- date finds today's channel, which is what every report shows today). The value exactly as stored.
INSERT INTO customer_channel_history (customer_id, channel_code, from_date, reason)
SELECT c.id, c.sales_channel, DATE '2000-01-01', 'opening'
  FROM customers c
 WHERE btrim(COALESCE(c.sales_channel, '')) <> ''
   AND NOT EXISTS (SELECT 1 FROM customer_channel_history h WHERE h.customer_id = c.id);

-- Every writer of customers.sales_channel keeps the history in step (create, edit, edit-request approval, raw SQL, the demo seed ...):
-- a change from somewhere that did not go through customer_channel_set starts on today's Yerevan date. When the history already says
-- the new value for today (customer_channel_set ran first), nothing happens.
CREATE OR REPLACE FUNCTION customers_channel_history_sync() RETURNS trigger AS $$
DECLARE
  v_today DATE := (now() AT TIME ZONE 'Asia/Yerevan')::date;
  v_new TEXT := CASE WHEN btrim(COALESCE(NEW.sales_channel, '')) = '' THEN NULL ELSE NEW.sales_channel END;
BEGIN
  IF customer_channel_on(NEW.id, v_today) IS NOT DISTINCT FROM v_new THEN RETURN NULL; END IF;
  PERFORM customer_channel_set(NEW.id, v_new, v_today, CASE TG_OP WHEN 'INSERT' THEN 'created' ELSE 'edited' END,
                               CASE TG_OP WHEN 'INSERT' THEN NEW.created_by ELSE NULL END);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS customers_channel_history_ins ON customers;
CREATE TRIGGER customers_channel_history_ins AFTER INSERT ON customers
  FOR EACH ROW WHEN (btrim(COALESCE(NEW.sales_channel, '')) <> '') EXECUTE FUNCTION customers_channel_history_sync();
DROP TRIGGER IF EXISTS customers_channel_history_upd ON customers;
CREATE TRIGGER customers_channel_history_upd AFTER UPDATE OF sales_channel ON customers
  FOR EACH ROW WHEN (NEW.sales_channel IS DISTINCT FROM OLD.sales_channel) EXECUTE FUNCTION customers_channel_history_sync();

-- ---- 2. one rep per channel per period -------------------------------------------------------------------------------------------
-- A channel row of staff_assignments may not share a day with another row of the same channel (case and spaces ignored, to_date NULL =
-- open; channel_key). Overlaps that exist today are left as they are (the "To sort out" list shows them); a write may not create or lengthen one.
-- Editing a row only to shorten or end it always works: on UPDATE only the days ADDED to the row are checked.
CREATE OR REPLACE FUNCTION staff_assignments_one_rep() RETURNS trigger AS $$
DECLARE
  v_key TEXT;
  v_new daterange;
  v_add daterange[];
  v_seg daterange;
  v_hit RECORD;
BEGIN
  IF NEW.channel_code IS NULL THEN RETURN NEW; END IF;
  v_key := channel_key(NEW.channel_code);
  -- two writers of one channel at once go one after the other, so the second one sees the first one's row
  PERFORM pg_advisory_xact_lock(hashtext('staff_assignments_channel:' || v_key));
  v_new := daterange(NEW.from_date, NEW.to_date + 1, '[)');
  IF TG_OP = 'UPDATE' AND OLD.channel_code IS NOT NULL AND channel_key(OLD.channel_code) = v_key THEN
    v_add := ARRAY[]::daterange[];
    IF NEW.from_date < OLD.from_date THEN v_add := v_add || (daterange(NEW.from_date, OLD.from_date, '[)') * v_new); END IF;
    IF OLD.to_date IS NOT NULL AND (NEW.to_date IS NULL OR NEW.to_date > OLD.to_date) THEN
      v_add := v_add || (daterange(OLD.to_date + 1, NEW.to_date + 1, '[)') * v_new);
    END IF;
  ELSE
    v_add := ARRAY[v_new];
  END IF;
  FOREACH v_seg IN ARRAY v_add LOOP
    CONTINUE WHEN isempty(v_seg);
    SELECT o.from_date, o.to_date, s.name INTO v_hit
      FROM staff_assignments o LEFT JOIN staff_members s ON s.id = o.staff_id
     WHERE o.id <> NEW.id AND o.channel_code IS NOT NULL AND channel_key(o.channel_code) = v_key
       AND daterange(o.from_date, o.to_date + 1, '[)') && v_seg
     ORDER BY o.from_date LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'One rep per channel: % already has % from % to %', COALESCE(v_hit.name, '?'), NEW.channel_code, v_hit.from_date,
        COALESCE(v_hit.to_date::text, 'open') USING ERRCODE = 'KD001';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS staff_assignments_one_rep ON staff_assignments;
CREATE TRIGGER staff_assignments_one_rep BEFORE INSERT OR UPDATE ON staff_assignments
  FOR EACH ROW EXECUTE FUNCTION staff_assignments_one_rep();
