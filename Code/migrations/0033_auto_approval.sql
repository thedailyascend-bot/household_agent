-- Automatic approval of workers and shops (members/autoApprove.ts). Off until the team switches it on.
-- They were told, before sending, that AI checks their photos first (null or false: only a person checks).
alter table members add column ai_check_ok boolean not null default false;
-- An earlier application of theirs was rejected or needed a person (that row is deleted when they join again).
alter table members add column needs_person boolean not null default false;
create table member_auto_checks (
  id bigserial primary key,
  member_id bigint not null references members (id) on delete cascade,
  submitted_at timestamptz not null,           -- which sending of the application this check was for
  outcome text not null check (outcome in ('approved', 'again', 'person')),
  reason text,                                 -- code of the rule that decided it (null when approved)
  rules jsonb not null default '[]',           -- [{code, ok}] every rule looked at: codes only, no names
  id_name text,                                -- name read from the ID, for the reviewer; cleared when decided
  photo_hashes text[] not null default '{}',   -- to notice the same photo sent by someone else
  created_at timestamptz not null,
  unique (member_id, submitted_at)
);
create index member_auto_checks_at_idx on member_auto_checks (created_at desc);
