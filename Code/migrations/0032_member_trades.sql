-- A worker can do more than one kind of work. The first one stays on members.category_id (checked at joining);
-- each further one is a row here: their ID is not asked again, but the team looks at a proof before it counts.
create table member_trades (
  id bigserial primary key,
  member_id bigint not null references members (id) on delete cascade,
  category_id int not null references categories (id),
  status text not null default 'pending' check (status in ('pending', 'verified', 'rejected', 'removed')),
  experience_years int,
  about text,
  reason text,                 -- why it was not approved (a code)
  created_at timestamptz not null,
  decided_at timestamptz,
  decided_by text
);
create unique index member_trades_live_idx on member_trades (member_id, category_id) where status in ('pending', 'verified');
create index member_trades_pending_idx on member_trades (created_at) where status = 'pending';
alter table member_files add column trade_id bigint references member_trades (id) on delete cascade;
alter table member_files drop constraint if exists member_files_kind_check;
alter table member_files add constraint member_files_kind_check check (kind in ('id_photo', 'selfie', 'signboard', 'company_doc', 'trade_proof'));
