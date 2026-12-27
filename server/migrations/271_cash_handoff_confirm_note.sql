-- Admin may confirm a hand-over that he declared himself for somebody else, always with a note (owner, 2026-12-27): why he says both sides.
ALTER TABLE cash_handoffs ADD COLUMN IF NOT EXISTS confirm_note TEXT;
