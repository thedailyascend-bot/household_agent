-- More things people can ask for (see conversation/actions.ts):
--  * members go off duty (OFF / ON); off_until 'infinity' = until they send ON
--  * a request can name a worker to ask first (book again), a set time, and a photo of the problem
--  * "notify me" when nobody was free; saved property searches; questions to shops that replied
--  * team alerts on the dashboard; weekly member summaries
alter table members add column off_until timestamptz;

alter table requests add column preferred_member_id bigint references members (id) on delete set null;
alter table requests add column preferred_time timestamptz;
alter table requests add column preferred_label text;
alter table requests add column photo text; -- file name in the files folder, shared only with the people alerted

create table waitlist (
  id bigserial primary key,
  seeker_phone text not null references contacts (phone) on delete cascade,
  module text not null check (module in ('service', 'shop')),
  category_id int not null references categories (id),
  description text,
  urgency text not null,
  location geography(Point, 4326) not null,
  location_name text,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  done_at timestamptz,
  done_reason text
);
create index waitlist_open on waitlist (category_id) where done_at is null;

create table property_alerts (
  id bigserial primary key,
  seeker_phone text not null references contacts (phone) on delete cascade,
  purpose text not null,
  ptype text,
  bhk int,
  budget int,
  location geography(Point, 4326) not null,
  area text not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  stopped_at timestamptz,
  sent int not null default 0
);
create table property_alert_hits (
  alert_id bigint not null references property_alerts (id) on delete cascade,
  listing_id bigint not null references listings (id) on delete cascade,
  created_at timestamptz not null,
  primary key (alert_id, listing_id)
);

create table request_questions (
  id bigserial primary key,
  request_id bigint not null references requests (id) on delete cascade,
  text text not null,
  created_at timestamptz not null
);
create table question_answers (
  question_id bigint not null references request_questions (id) on delete cascade,
  alert_id bigint not null references alerts (id) on delete cascade,
  answer text not null check (answer in ('yes', 'no')),
  created_at timestamptz not null,
  primary key (question_id, alert_id)
);

-- Things the team should look at (errors, failed sends, nobody free in an area). Counts and codes only.
create table team_alerts (
  id bigserial primary key,
  key text not null unique,
  kind text not null,
  title text not null,
  detail text,
  count int not null default 1,
  created_at timestamptz not null,
  last_at timestamptz not null,
  seen_at timestamptz,
  seen_by text
);

create table weekly_summaries (
  member_id bigint not null references members (id) on delete cascade,
  week text not null,
  delivery text,
  created_at timestamptz not null,
  primary key (member_id, week)
);
