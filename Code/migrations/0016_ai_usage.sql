-- Every call to the AI (Anthropic, Haiku only), for the usage tracker and the spending limits on the
-- Settings page. Never the message text or a phone number: only who (contact ref), what for, tokens and cost.
create table ai_calls (
  id bigserial primary key,
  at timestamptz not null,
  purpose text not null,                 -- reader (reads a request) | guide (answers a question) | answer | test
  model text not null,
  contact_ref text,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  cost_usd numeric(14, 8) not null default 0,
  status text not null check (status in ('ok', 'error', 'blocked')),
  note text,                             -- why it was blocked, or the error
  ms int
);
create index ai_calls_at_idx on ai_calls (at);
create index ai_calls_contact_idx on ai_calls (contact_ref, at);
