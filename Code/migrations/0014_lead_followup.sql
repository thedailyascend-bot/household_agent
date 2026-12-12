-- Broker leads get a 24-hour check-in like services: did you find a place, are you still looking,
-- did a broker cause a problem. A customer can now report a broker from a lead.
alter table leads add column followup_sent_at timestamptz;
alter table leads add column outcome text check (outcome in ('found', 'looking', 'problem'));
alter table leads add column outcome_at timestamptz;
alter table leads add column helped_member_id bigint references members (id) on delete set null;
-- The customer said this broker never contacted them.
alter table lead_recipients add column no_contact_at timestamptz;
alter table reports add column lead_id bigint references leads (id) on delete set null;
create unique index reports_lead_once on reports (lead_id, member_id, reporter_phone) where lead_id is not null;
