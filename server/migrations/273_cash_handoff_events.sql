-- The simple hand-over process (owner, 2026-12-27): the receiver approves or RETURNS it (cash_handoffs.status 'rejected' is that state: the
-- cash is with its sender); the sender may take it back while it waits, change it (payments, receiver, note) and send it again, or delete it.
-- Every step keeps its own line here, with the amount and the receiver of that moment; a deleted one stays in the database.
CREATE TABLE IF NOT EXISTS cash_handoff_events (
  id          SERIAL PRIMARY KEY,
  handoff_id  INTEGER NOT NULL REFERENCES cash_handoffs(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('sent', 'returned', 'taken_back', 'sent_again', 'approved', 'deleted')),
  amount_amd  NUMERIC(14, 2),
  payments    INTEGER,
  to_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  note        TEXT,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cash_handoff_events_handoff_idx ON cash_handoff_events (handoff_id, id);
ALTER TABLE cash_handoffs ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
