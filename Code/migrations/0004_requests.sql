-- Phase 3: requests (services now, shops in Phase 4), the alerts sent for them, and the demand log.

-- Messages that describe ANOTHER person (match details: their name, number, pin) carry that person's
-- contact ref, so deleting that person can blank them in the other side's chat too.
alter table messages add column about_ref text;
create index messages_about_idx on messages (about_ref) where about_ref is not null;

create table requests (
  id bigserial primary key,
  ref text not null unique,                              -- used in job keys and the audit log
  module text not null check (module in ('service', 'shop')),
  -- When the customer deletes their data the request is ANONYMISED, not removed (no link, no text,
  -- location rounded to ~1 km), so the worker's job history and the switch-on numbers survive.
  seeker_phone text references contacts (phone) on delete set null,
  category_id int not null references categories (id),
  description text,                                      -- one line, capped
  urgency text not null check (urgency in ('now', 'today', 'flexible')),
  location geography(Point, 4326) not null,
  location_name text,
  status text not null check (status in ('searching', 'offered', 'assigned', 'unanswered', 'cancelled')),
  round int not null default 0,
  first_response_at timestamptz,                         -- first "Available": starts the 3-minute pick window
  assigned_member_id bigint references members (id) on delete set null,
  assigned_alert_id bigint,
  assigned_at timestamptz,
  auto_assigned boolean not null default false,
  closed_reason text,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index requests_status_idx on requests (status, created_at);
create index requests_seeker_idx on requests (seeker_phone);
create index requests_assigned_idx on requests (assigned_member_id) where assigned_member_id is not null;

create table alerts (
  id bigserial primary key,
  request_id bigint not null references requests (id) on delete cascade,
  member_id bigint not null references members (id) on delete cascade,
  round int not null,
  slot text not null check (slot in ('ranked', 'new')),  -- 2 ranked + 1 new (PDF p5-6)
  distance_m int not null,
  rank_score numeric not null,                           -- the score used for this alert (ranking changes in Phase 6)
  sent_at timestamptz not null,
  delivery text not null default 'pending',              -- sent | failed | blocked_window
  response text check (response in ('available', 'declined', 'late')),
  responded_at timestamptz,
  unique (request_id, member_id)
);
create index alerts_member_idx on alerts (member_id, sent_at);

-- Unanswered demand (PDF p3, "the hidden asset"). No link to any person: category, coarse area
-- (about 1 km grid) and a reason code only. Kept when people delete their data.
create table demand_log (
  id bigserial primary key,
  module text not null,
  category_id int not null references categories (id),
  area text,
  grid_lat numeric(6, 2),
  grid_lng numeric(6, 2),
  reason text not null check (reason in ('no_supply', 'no_response')),
  rounds int not null,
  created_at timestamptz not null
);
