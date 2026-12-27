-- An old hand-over nobody confirmed, closed by admin because the Excel already holds all of its payments (owner, 2026-12-27;
-- money/oldHandoffs.js). Not a count and not cash received that day: the money board and "received today" leave it out.
ALTER TABLE cash_handoffs ADD COLUMN IF NOT EXISTS closed_old BOOLEAN NOT NULL DEFAULT false;
-- What the closing itself changed on a payment of it ("the Excel holds it", and with that its approval): an undo takes exactly that back.
ALTER TABLE cash_handoff_items ADD COLUMN IF NOT EXISTS closing_flagged BOOLEAN NOT NULL DEFAULT false;
