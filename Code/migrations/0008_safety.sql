-- Phase 6: follow-up outcomes and ratings, reports, strikes, suspensions, appeals, silent signals,
-- and a block record that survives DELETE MY DATA (hash of the number only).

alter table members add column suspended_until timestamptz;         -- null with status 'suspended' = until a person decides
alter table members add column suspension_reason text check (suspension_reason in ('three_strikes', 'critical_report', 'admin'));
alter table members add column new_since timestamptz;               -- set when returning from a 3-strike suspension ("returns as New")

alter table requests add column outcome text check (outcome in ('completed', 'problem', 'no_show'));
alter table requests add column outcome_at timestamptz;
alter table requests add column rating int check (rating between 1 and 5);
alter table requests add column rated_at timestamptz;

create table reports (
  id bigserial primary key,
  ref text not null unique,
  request_id bigint references requests (id) on delete set null,
  member_id bigint not null references members (id) on delete cascade,
  reporter_phone text references contacts (phone) on delete set null,
  source text not null check (source in ('followup', 'report_button')),
  level text not null check (level in ('minor', 'major', 'critical')),
  reason text not null,
  -- confirmed = counts (minor/major from the matched customer); open = waiting for a person (critical, "other");
  -- dismissed = a person removed it (no effect).
  status text not null check (status in ('confirmed', 'open', 'dismissed')),
  points int not null default 0,
  created_at timestamptz not null,
  review_due_at timestamptz,
  reviewed_at timestamptz,
  reviewed_by text,
  review_note text,                                                -- the reviewer's words: kept here, never in the audit log
  unique (request_id, reporter_phone)
);
create index reports_member_idx on reports (member_id, created_at);

create table strikes (
  id bigserial primary key,
  member_id bigint not null references members (id) on delete cascade,
  report_id bigint references reports (id) on delete set null,
  status text not null check (status in ('active', 'reversed', 'spent')),  -- spent = used for a suspension, never counted again
  created_at timestamptz not null,
  expires_at timestamptz not null
);
create index strikes_member_idx on strikes (member_id, status, expires_at);

create table appeals (
  id bigserial primary key,
  ref text not null unique,
  member_id bigint not null references members (id) on delete cascade,
  kind text not null check (kind in ('report', 'suspension')),
  report_id bigint references reports (id) on delete set null,
  note text,                                                       -- the member's words (optional)
  status text not null check (status in ('open', 'granted', 'denied')),
  created_at timestamptz not null,
  due_at timestamptz not null,
  decided_at timestamptz,
  decided_by text,
  decision_reason text
);

create table signals (
  id bigserial primary key,
  member_id bigint references members (id) on delete cascade,
  kind text not null check (kind in ('no_show', 'false_available', 're_search', 'two_identities', 'single_reporter_strikes', 'reporter_many_members')),
  request_id bigint references requests (id) on delete set null,
  detail jsonb not null default '{}',
  status text not null default 'open' check (status in ('open', 'dismissed')),
  created_at timestamptz not null
);
create index signals_status_idx on signals (status, created_at);

-- A suspended member who deletes their data must not re-register clean. Only a keyed hash of the
-- number is kept (not the number), with a reason code and an end date. Lawyer to confirm.
create table blocked_numbers (
  phone_hash text primary key,
  reason text not null,
  until timestamptz not null,
  created_at timestamptz not null
);
