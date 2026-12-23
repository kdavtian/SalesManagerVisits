-- Plan step D1b (docs/data-simplification-plan.md, Phase D; owner decisions 2026-12-23): the "Channels & reps" screen.
-- 1. One log of what was done to a channel (create / rename / merge / close / reopen / delete / give to a rep / move customers): who,
--    when, from which day, why, and how many rows it changed. Append-only; no foreign key to sales_channels, so a removed channel's
--    log stays. customer_channel_log keeps logging each customer's own moves; a rename writes nothing there (a customer's periods keep
--    their dates, only the code's text changes).
-- 2. A rename rewrites staff_assignments.channel_code in place. The one-rep trigger (migration 263) would see each rewritten row as a
--    whole new period of the new code and refuse it when two old rows already overlap (from before the one-rep rule). The rename sets the
--    transaction-local setting app.channel_rename = '<old key>><new key>' (set_config(..., true): it ends with the transaction); an UPDATE
--    that only changes the code that way, dates untouched, adds no day and passes. Every other write is checked exactly as before.

CREATE TABLE IF NOT EXISTS sales_channel_changes (
  id          SERIAL PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('create', 'rename', 'merge', 'close', 'reopen', 'delete', 'give', 'move_customers')),
  channel_id  INTEGER,
  old_code    TEXT,
  new_code    TEXT,
  from_date   DATE,
  reason      TEXT,
  counts      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sales_channel_changes_kind_idx ON sales_channel_changes (kind, created_at);

CREATE OR REPLACE FUNCTION staff_assignments_one_rep() RETURNS trigger AS $$
DECLARE
  v_key TEXT;
  v_new daterange;
  v_add daterange[];
  v_seg daterange;
  v_hit RECORD;
BEGIN
  IF NEW.channel_code IS NULL THEN RETURN NEW; END IF;
  -- a channel rename (plan D1b): the same period under the channel's new code
  IF TG_OP = 'UPDATE' AND OLD.channel_code IS NOT NULL AND NEW.from_date = OLD.from_date AND NEW.to_date IS NOT DISTINCT FROM OLD.to_date
     AND NEW.staff_id = OLD.staff_id
     AND NULLIF(current_setting('app.channel_rename', true), '') = channel_key(OLD.channel_code) || '>' || channel_key(NEW.channel_code) THEN
    RETURN NEW;
  END IF;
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
