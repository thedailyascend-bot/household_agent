-- Phase 8: billing, built but switched OFF. Nothing here charges anyone until BILLING_ENABLED=true in
-- .env AND a person switches a category on (with 30 days' notice to each member).

-- Per-category switch (one row per paying role). 'announced' = notices sent, charging from charging_from.
create table billing_categories (
  role text primary key check (role in ('worker', 'shop', 'broker', 'owner')),
  status text not null default 'off' check (status in ('off', 'announced', 'on')),
  announced_at timestamptz,
  charging_from timestamptz,
  changed_by text,
  updated_at timestamptz
);
insert into billing_categories (role) values ('worker'), ('shop'), ('broker'), ('owner');

-- Each member's own notice (PDF p8: 30 days' notice, sent with their earnings report).
create table billing_notices (
  member_id bigint not null references members (id) on delete cascade,
  role text not null,
  delivery text not null,
  delivered_at timestamptz,
  created_at timestamptz not null,
  primary key (member_id, role)
);

-- Monthly membership. price is what this member pays (intro price locked, early discount applied).
create table memberships (
  member_id bigint primary key references members (id) on delete cascade,
  price int not null check (price >= 0),
  price_locked_until timestamptz,
  early_member boolean not null default false,
  paid_until timestamptz,
  updated_at timestamptz not null
);

-- Payments through a provider (test checkout now; Razorpay later). Kept after deletion: money records.
create table payments (
  id bigserial primary key,
  ref text not null unique,
  member_id bigint references members (id) on delete set null,
  member_ref text not null,                         -- survives deletion (no personal data)
  purpose text not null check (purpose in ('topup', 'membership', 'listing')),
  amount int not null check (amount > 0),           -- whole rupees
  listing_id bigint references listings (id) on delete set null,
  provider text not null check (provider in ('test', 'razorpay')),
  provider_payment_id text unique,                  -- idempotency: a provider payment is credited once
  status text not null default 'created' check (status in ('created', 'paid', 'cancelled')),
  created_at timestamptz not null,
  paid_at timestamptz
);

-- Wallet ledger: append-only, whole rupees, never below zero, one charge per member per item.
-- member_ref survives DELETE MY DATA (money records); no FK cascade removes these rows.
create table wallet_ledger (
  id bigserial primary key,
  member_id bigint references members (id) on delete set null,
  member_ref text not null,
  kind text not null check (kind in ('topup', 'charge', 'adjustment')),
  amount int not null check (amount <> 0),          -- + credit, - debit
  item_key text,                                    -- e.g. 'req:123' / 'lead:9': a member is charged once per item
  payment_id bigint references payments (id),
  balance_after int not null check (balance_after >= 0),
  created_at timestamptz not null,
  unique (member_ref, item_key)
);
create index wallet_ledger_member_idx on wallet_ledger (member_ref, id);

-- Free-tier use (2 jobs / 2 referrals a week) and what each release cost.
create table releases (
  id bigserial primary key,
  member_id bigint references members (id) on delete set null,
  member_ref text not null,
  item_key text not null,
  mode text not null check (mode in ('grace', 'monthly', 'wallet', 'free_tier')),
  amount int not null default 0,
  created_at timestamptz not null,
  unique (member_ref, item_key)
);
create index releases_member_idx on releases (member_ref, created_at);

-- Owner listings can wait for the one-time fee when owner billing is on.
alter table listings drop constraint if exists listings_status_check;
alter table listings add constraint listings_status_check check (status in ('awaiting_payment', 'active', 'expired', 'closed'));

-- Broker leads: a wallet broker first gets a teaser; the contact is released when they unlock it.
alter table lead_recipients add column unlocked_at timestamptz;

-- PDF p1: "has already earned at least ten times the fee". Once a member crosses 10x it is recorded and
-- stays (a free-tier member's falling earnings must not put them back on free full access).
alter table members add column ten_x_reached_at timestamptz;
