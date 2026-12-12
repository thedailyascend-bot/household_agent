-- Phase 2: consent, categories, members (workers, shops, brokers, owners) and their verification files.
-- Customers need only consent + 18+ confirmation (no member row). There is deliberately NO column for
-- any ID number (Aadhaar etc.): only the RESULT of the check is kept (PDF p4, "minimum data").

alter table contacts add column consent_version text;
alter table contacts add column consented_at timestamptz;

create table categories (
  id serial primary key,
  module text not null check (module in ('service', 'shop')),
  slug text not null unique,
  name_en text not null,
  name_ta text not null,
  sort int not null default 0
);

insert into categories (module, slug, name_en, name_ta, sort) values
  ('service', 'plumber',     'Plumber',          'பிளம்பர்',             1),
  ('service', 'electrician', 'Electrician',      'எலக்ட்ரீஷியன்',        2),
  ('service', 'ac',          'AC mechanic',      'ஏசி மெக்கானிக்',       3),
  ('service', 'carpenter',   'Carpenter',        'தச்சர்',               4),
  ('service', 'painter',     'Painter',          'பெயிண்டர்',            5),
  ('shop',    'hardware',    'Hardware shop',    'ஹார்டுவேர் கடை',       1),
  ('shop',    'electrical',  'Electrical shop',  'எலக்ட்ரிக்கல் கடை',    2),
  ('shop',    'stationery',  'Stationery shop',  'ஸ்டேஷனரி கடை',         3),
  ('shop',    'medical',     'Medical shop',     'மருந்தகம்',            4);

create table members (
  id bigserial primary key,
  ref text not null unique,                       -- pseudonymous id for the audit log and job keys
  phone text not null references contacts (phone) on delete cascade,
  role text not null check (role in ('worker', 'shop', 'broker', 'owner')),
  status text not null default 'draft' check (status in ('draft', 'pending_review', 'verified', 'rejected', 'suspended')),
  full_name text,
  birth_year int,
  business_name text,                             -- shop name / broker agency
  category_id int references categories (id),
  location geography(Point, 4326),
  location_name text,
  reference_name text,                            -- workers: someone who knows their work
  reference_phone text,
  id_method text check (id_method in ('manual', 'digilocker_mock', 'digilocker')),
  id_doc_type text,                               -- e.g. 'aadhaar_masked', 'voter_id' (type only, never the number)
  id_name text,                                   -- name as on the ID / from the provider
  id_provider_ref text,                           -- provider's transaction reference (mock or real)
  name_match text check (name_match in ('match', 'partial', 'mismatch')),
  age_confirmed boolean not null default false,   -- reviewer ticked "18+ per ID"
  liveness_code int,                              -- fingers to hold up in the selfie
  decision_reason text,                           -- reviewer's free text (may contain names: NOT copied to the audit log)
  reviewed_by text,
  reviewed_at timestamptz,
  submitted_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (phone, role)
);
create index members_status_idx on members (status, role);
create index members_location_idx on members using gist (location);

-- Verification photos live in a separate private folder (not the chat uploads), served only through
-- the admin route, and are deleted automatically (delete_after).
create table member_files (
  id bigserial primary key,
  member_id bigint not null references members (id) on delete cascade,
  kind text not null check (kind in ('id_photo', 'selfie', 'signboard')),
  file text not null,
  created_at timestamptz not null,
  delete_after timestamptz
);
create index member_files_delete_idx on member_files (delete_after) where delete_after is not null;
