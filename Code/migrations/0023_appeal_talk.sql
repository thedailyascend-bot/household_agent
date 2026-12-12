-- Appeals as a short conversation: the team can ask the member for more before deciding, and grant with a warning.
create table appeal_messages (
  id bigserial primary key,
  appeal_id bigint not null references appeals (id) on delete cascade,
  sender text not null check (sender in ('team', 'member')),
  body text not null,
  created_by text,                  -- the team member who asked (null for the member's reply)
  created_at timestamptz not null
);
create index appeal_messages_idx on appeal_messages (appeal_id, id);
alter table appeals add column waiting_member boolean not null default false; -- the team asked; no reply yet
alter table appeals add column with_warning boolean not null default false;   -- granted, with a warning note
