-- Phase 4: shop referrals. One follow-up per matched request (24 h, PDF p4); for shops it asks
-- whether the item was there. A false "Available" costs a small, capped, reversible point loss
-- (PDF p6); strikes and the full score come in Phase 6.
alter table requests add column followup_sent_at timestamptz;
alter table requests add column stock_feedback text check (stock_feedback in ('had_it', 'not_in_stock', 'did_not_go'));

create table member_penalties (
  id bigserial primary key,
  member_id bigint not null references members (id) on delete cascade,
  request_id bigint references requests (id) on delete set null,
  kind text not null check (kind in ('false_available')),
  points int not null,
  status text not null default 'active' check (status in ('active', 'reversed')),
  created_at timestamptz not null,
  reversed_at timestamptz,
  reversed_by text,
  unique (request_id, kind)
);
create index member_penalties_member_idx on member_penalties (member_id, created_at);
