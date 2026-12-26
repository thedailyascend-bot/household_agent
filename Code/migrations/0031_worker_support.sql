-- Worker support: a member writes to the team and a person answers, in its own window on the dashboard.
create table support_chats (
  id bigserial primary key,
  phone text not null references contacts (phone) on delete cascade,
  status text not null default 'open' check (status in ('open', 'closed')),
  waiting_team boolean not null default false,   -- the member wrote last: someone must answer
  created_at timestamptz not null,
  last_at timestamptz not null,
  closed_at timestamptz,
  closed_by text
);
create unique index support_chats_open_idx on support_chats (phone) where status = 'open'; -- one open chat a person
create index support_chats_last_idx on support_chats (last_at);
create table support_messages (
  id bigserial primary key,
  chat_id bigint not null references support_chats (id) on delete cascade,
  sender text not null check (sender in ('member', 'team')),
  body text not null,
  message_id bigint references messages (id) on delete set null, -- the chat message with the photo, if one was sent
  created_by text,                                               -- the team member (null for the member)
  created_at timestamptz not null
);
create index support_messages_idx on support_messages (chat_id, id);
