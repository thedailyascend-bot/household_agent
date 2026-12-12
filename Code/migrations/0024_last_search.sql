-- A person's last property search, so "same house around Chennai" or "cheaper ones" changes it without questions.
alter table contacts add column last_property_search jsonb;
