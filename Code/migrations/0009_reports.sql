-- Phase 7: one row per member per month = the monthly earnings report (PDF p3). The row is also the
-- send claim: a month is sent once, even if the timer runs twice. It is the record the price is later
-- measured against (PDF p3: "the bill arrives attached to proof").
create table monthly_reports (
  id bigserial primary key,
  member_id bigint not null references members (id) on delete cascade,
  month text not null check (month ~ '^\d{4}-\d{2}$'),
  data jsonb not null,
  delivery text not null default 'pending',
  created_at timestamptz not null,
  unique (member_id, month)
);
create index monthly_reports_month_idx on monthly_reports (month);
