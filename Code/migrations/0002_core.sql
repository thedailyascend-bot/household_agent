-- Phase 1 core: contacts, messages, conversation state, job queue, settings, audit log.
-- Phone numbers everywhere: digits only with country code, no '+' (e.g. 919876543210), same as Meta sends.
-- Time columns the app logic reads are written with the APP clock (time-skip aware), never default now().

create table contacts (
  phone text primary key check (phone ~ '^[0-9]{10,15}$'),
  ref text not null unique,                  -- pseudonymous id used in the audit log
  channel text not null check (channel in ('whatsapp', 'sim')),
  display_name text,
  lang text not null default 'en' check (lang in ('en', 'ta')),
  last_inbound_real_at timestamptz,          -- real wall clock: Meta's 24-hour window (real phones)
  last_inbound_app_at timestamptz,           -- app clock: 24-hour window for simulated phones
  created_at timestamptz not null
);

-- Personal content: erased with the contact (DELETE MY DATA).
create table messages (
  id bigserial primary key,
  phone text not null references contacts (phone) on delete cascade,
  direction text not null check (direction in ('in', 'out')),
  channel text not null,
  kind text not null,
  body jsonb not null,
  external_id text unique,                   -- Meta message id (dedupes webhook retries)
  status text not null check (status in ('received', 'sent', 'failed', 'blocked_window')),
  error text,
  created_at timestamptz not null
);
create index messages_phone_idx on messages (phone, id);

create table conversation_state (
  phone text primary key references contacts (phone) on delete cascade,
  flow text,
  step text,
  data jsonb not null default '{}',
  updated_at timestamptz not null
);

create table jobs (
  id bigserial primary key,
  type text not null,
  key text,                                  -- lets a pending job be cancelled (e.g. a 3-minute round timer)
  run_at timestamptz not null,
  payload jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed', 'cancelled')),
  attempts int not null default 0,
  last_error text,
  created_at timestamptz not null,
  finished_at timestamptz
);
create index jobs_due_idx on jobs (status, run_at, id);
create index jobs_key_idx on jobs (key) where key is not null;

create table settings (
  key text primary key,
  value jsonb not null
);

-- Legal record (PDF p4, gate 5). Append-only. NO foreign key to contacts so it survives
-- DELETE MY DATA; holds only pseudonymous refs and reasons, never phone numbers or message text.
create table audit_log (
  id bigserial primary key,
  at timestamptz not null,                   -- app clock
  real_at timestamptz not null default now(),
  actor text not null,                       -- 'system', 'admin:<name>', or a contact ref
  action text not null,
  subject_ref text,
  reason text,
  data jsonb not null default '{}'
);
create index audit_subject_idx on audit_log (subject_ref);
