-- Improvement plan 1.7 (owner, 2026-11-29): bonus rounds and weekly personal bests count points by the WORK date, not by the day the
-- points were posted. A collection made on 31 Oct and approved on 2 Nov belongs to October (and still counts there while October's
-- round is inside its grace days). activity_at = when the work happened: the visit / collection / delivery time of the source
-- contribution, the office arrival for a cherry, the last moment of its round for a watermelon; a reversal keeps its original's time so
-- taking points back lowers the same period that earned them.
ALTER TABLE bonus_point_ledger ADD COLUMN IF NOT EXISTS activity_at timestamptz;

-- The ledger is append-only (076's UPDATE trigger): switched off for this one-time fill of the new column only, then on again.
ALTER TABLE bonus_point_ledger DISABLE TRIGGER bonus_point_ledger_immutable;

UPDATE bonus_point_ledger l SET activity_at = sc.occurrence_at
  FROM bonus_source_contributions sc
 WHERE l.source_contribution_id = sc.id AND l.activity_at IS NULL;

UPDATE bonus_point_ledger l SET activity_at = ar.occurrence_at
  FROM bonus_attendance_records ar
 WHERE l.attendance_id = ar.id AND l.activity_at IS NULL;

UPDATE bonus_point_ledger l SET activity_at = LEAST(l.created_at, r.end_at - interval '1 millisecond')
  FROM bonus_challenge_awards a JOIN bonus_challenge_rounds r ON r.id = a.round_id
 WHERE l.challenge_award_id = a.id AND l.activity_at IS NULL;

-- anything left (a link whose row is gone): the posting time, as before
UPDATE bonus_point_ledger SET activity_at = created_at WHERE activity_at IS NULL;

ALTER TABLE bonus_point_ledger ENABLE TRIGGER bonus_point_ledger_immutable;

-- A row inserted without a time (older code paths, tests) takes its posting time, so the column is never empty.
CREATE OR REPLACE FUNCTION bonus_point_ledger_default_activity_at() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.activity_at IS NULL THEN NEW.activity_at := COALESCE(NEW.created_at, now()); END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS bonus_point_ledger_activity_at ON bonus_point_ledger;
CREATE TRIGGER bonus_point_ledger_activity_at
  BEFORE INSERT ON bonus_point_ledger
  FOR EACH ROW EXECUTE FUNCTION bonus_point_ledger_default_activity_at();

ALTER TABLE bonus_point_ledger ALTER COLUMN activity_at SET NOT NULL;
CREATE INDEX IF NOT EXISTS bonus_point_ledger_user_activity_idx ON bonus_point_ledger (user_id, activity_at);
