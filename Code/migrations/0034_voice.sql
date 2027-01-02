-- Every call to the speech service (Sarvam AI): voice notes written down, and replies spoken. For the daily limit and the
-- AI usage page. Never the words or a phone number: only who (contact ref), how much and what it cost, in rupees.
create table voice_calls (
  id bigserial primary key,
  at timestamptz not null,
  kind text not null check (kind in ('listen', 'speak')),
  contact_ref text,
  units numeric(12, 2) not null default 0,     -- listen: seconds of sound; speak: letters
  cost_inr numeric(12, 4) not null default 0,
  status text not null check (status in ('ok', 'error', 'blocked')),
  note text,
  ms int
);
create index voice_calls_at_idx on voice_calls (at);
