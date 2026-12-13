-- What a check-in photo shows (owner, 2026-12-13): the rep picks Shelf / Storefront / Other under each photo. Shelf photos feed the
-- customer's shelf page (field/shelfPage.js). Additive and nullable: photos taken before this, and photos sent by an older phone that does not
-- send a type, stay NULL and are read as "other".
ALTER TABLE checkin_photos ADD COLUMN IF NOT EXISTS photo_type TEXT CHECK (photo_type IN ('shelf', 'storefront', 'other'));
