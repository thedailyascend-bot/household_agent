-- Phase 5: property listings (verified owners and brokers), sheets with QR, enquiries, broker leads.

create sequence property_seq start 1001;

create table listings (
  id bigserial primary key,
  ref text not null unique,                              -- job keys and the audit log
  property_id text not null unique,                      -- e.g. AMB-1001: on the sheet, in the QR, in chat
  member_id bigint not null references members (id) on delete cascade,
  purpose text not null check (purpose in ('rent', 'sale')),
  ptype text not null check (ptype in ('house', 'flat', 'plot', 'commercial')),
  bhk int,
  price bigint not null check (price > 0),               -- rupees: per month for rent, total for sale
  size_sqft int,
  description text,
  location geography(Point, 4326) not null,
  area text,                                             -- nearest locality: the only place shown before an enquiry
  status text not null check (status in ('active', 'expired', 'closed')),
  published_at timestamptz not null,
  expires_at timestamptz not null,                       -- 60 days (PDF p2, p8)
  closed_at timestamptz,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index listings_search_idx on listings (status, purpose, ptype);
create index listings_location_idx on listings using gist (location);

-- Listing photos and the PDF sheet: their own folder (not chat uploads), removed with the listing.
create table listing_files (
  id bigserial primary key,
  listing_id bigint not null references listings (id) on delete cascade,
  kind text not null check (kind in ('photo', 'sheet')),
  file text not null,
  created_at timestamptz not null
);

create table enquiries (
  id bigserial primary key,
  listing_id bigint not null references listings (id) on delete cascade,
  seeker_phone text references contacts (phone) on delete set null,
  delivery text not null,
  created_at timestamptz not null
);
create index enquiries_seeker_idx on enquiries (seeker_phone, created_at);

-- A seeker's opt-in "let nearby brokers contact me" (PDF p2: buyer and tenant leads).
create table leads (
  id bigserial primary key,
  ref text not null unique,
  seeker_phone text references contacts (phone) on delete set null,
  purpose text not null, ptype text, bhk int, budget bigint, area text,
  created_at timestamptz not null
);
create table lead_recipients (
  lead_id bigint not null references leads (id) on delete cascade,
  member_id bigint not null references members (id) on delete cascade,
  delivery text not null,
  primary key (lead_id, member_id)
);

-- Demand log now also records property searches that found nothing (no category for those).
alter table demand_log alter column category_id drop not null;
alter table demand_log drop constraint if exists demand_log_reason_check;
alter table demand_log add constraint demand_log_reason_check check (reason in ('no_supply', 'no_response', 'no_listing'));
alter table demand_log add column details jsonb;
