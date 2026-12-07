-- Staff roadmap, step A (owner, 2026-12-06; docs/staff-roadmap.md points 2 and 3).
-- "All directions" becomes an explicit choice. Until now an empty list of counted directions meant the whole company, silently: a rep
--    saved with a blank list was paid the % of everything. Everybody who is paid that way today keeps it (the flag is set for them), so
--    no pay changes with this migration; from now on an empty list without the flag counts nothing and the form refuses to save it.
-- A person switched off without an end date stays as they are (on no month's list): the day they left is not known from the row. From
-- now on the form stores that day when somebody is switched off.
ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS commission_all_channels BOOLEAN NOT NULL DEFAULT false;
UPDATE staff_members SET commission_all_channels = true
 WHERE commission_basis <> 'none' AND COALESCE(cardinality(commission_channels), 0) = 0 AND NOT commission_all_channels;
