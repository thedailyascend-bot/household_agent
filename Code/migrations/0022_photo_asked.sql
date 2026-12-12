-- When a member without a profile photo was last asked for one (on tapping Available): at most every 3 days.
alter table members add column photo_asked_at timestamptz;
