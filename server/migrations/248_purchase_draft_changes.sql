-- Shared purchase drafts (owner, 2026-12-10: "ceo or admin and sales director work on purchase orders together ... both can work on the
-- same draft and track changes from other user"). The draft of a supplier (migration 227) becomes a live, shared one:
--   version     goes up by one on every change, so an open screen asks "anything new since version N?"
--   updated_by  who changed it last
-- and every change of a line (quantity, price) is written down: who, when, old -> new. A draft's line in `lines` may also carry the price
-- chosen for this order and who changed it last: { product_id, qty, cost_usd?, by?, by_name?, at?, prev? }.
ALTER TABLE purchase_suggestion_drafts
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
UPDATE purchase_suggestion_drafts SET updated_by = created_by WHERE updated_by IS NULL;

CREATE TABLE IF NOT EXISTS purchase_draft_changes (
  id          BIGSERIAL PRIMARY KEY,
  draft_id    INTEGER NOT NULL REFERENCES purchase_suggestion_drafts(id) ON DELETE CASCADE,
  product_id  INTEGER REFERENCES products(id) ON DELETE SET NULL,
  field       TEXT NOT NULL CHECK (field IN ('qty', 'price', 'created')),
  old_value   NUMERIC(14, 4),
  new_value   NUMERIC(14, 4),
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_name   TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS purchase_draft_changes_draft_idx ON purchase_draft_changes (draft_id, id DESC);
