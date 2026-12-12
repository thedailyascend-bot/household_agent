-- What happened to each person lately (appeal decided with a warning, a report, a strike, a rating, what a shop
-- had), in one plain line each, so the AI's replies fit their situation. Gone with DELETE MY DATA (cascade).
create table contact_memory (
  id bigserial primary key,
  phone text not null references contacts (phone) on delete cascade,
  note text not null,
  created_at timestamptz not null
);
create index contact_memory_phone_idx on contact_memory (phone, created_at desc);
