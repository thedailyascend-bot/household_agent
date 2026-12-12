-- Phase 10: named admins. The dashboard, simulator, clock, live events and file routes need a signed-in
-- admin. There is no bypass: with no admin yet, everything stays locked until one is created with
-- `npm run admin -- add <name>` (the password is typed by that person, in their own terminal).
create table admins (
  id bigserial primary key,
  name text not null unique check (name ~ '^[a-z][a-z0-9._-]{1,30}$'),
  password_hash text not null,                      -- scrypt, salted
  phone text check (phone ~ '^[0-9]{10,15}$'),     -- optional: WhatsApp alerts for urgent reviews
  created_at timestamptz not null,
  disabled_at timestamptz
);

create table admin_sessions (
  token_hash text primary key,                      -- sha256 of the cookie value; the value itself is never stored
  admin_id bigint not null references admins (id) on delete cascade,
  created_at timestamptz not null,
  expires_at timestamptz not null
);
