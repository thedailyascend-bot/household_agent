-- 1. Requests are anonymised, not deleted, when the customer deletes their data (works whichever
--    version of 0004 a database already applied).
alter table requests alter column seeker_phone drop not null;
alter table requests drop constraint if exists requests_seeker_phone_fkey;
alter table requests add constraint requests_seeker_phone_fkey foreign key (seeker_phone) references contacts (phone) on delete set null;

-- 2. A tap or message that arrived while the person still had to (re-)accept the privacy notice is
--    kept for a few minutes and replayed after "I agree", so e.g. an "Available" tap is not lost.
alter table contacts add column pending_inbound jsonb;
