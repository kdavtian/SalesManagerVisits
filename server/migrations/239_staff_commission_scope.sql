-- Staff roadmap, step A (owner, 2026-12-06; docs/staff-roadmap.md points 2 and 3).
-- 1. "All directions" becomes an explicit choice. Until now an empty list of counted directions meant the whole company, silently: a rep
--    saved with a blank list was paid the % of everything. Everybody who is paid that way today keeps it (the flag is set for them), so
--    no pay changes with this migration; from now on an empty list without the flag counts nothing and the form refuses to save it.
ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS commission_all_channels BOOLEAN NOT NULL DEFAULT false;
UPDATE staff_members SET commission_all_channels = true
 WHERE commission_basis <> 'none' AND COALESCE(cardinality(commission_channels), 0) = 0 AND NOT commission_all_channels;

-- 2. A person switched off without an end date was on no month's Payroll list, the months they worked included. The day they were
--    switched off (the row's last change) becomes the end date; never before the start date.
UPDATE staff_members SET end_date = GREATEST((updated_at AT TIME ZONE 'Asia/Yerevan')::date, COALESCE(start_date, '2000-01-01'))
 WHERE active = false AND end_date IS NULL;
