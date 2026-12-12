-- Photos and documents kept in the database as well as on disk, for the live (Vercel) site:
-- its disk is wiped between runs, so each instance restores files from here and saves new ones back.
-- Locally files stay on disk only and this table stays empty.
create table if not exists stored_files (
  dir text not null check (dir in ('files', 'private', 'uploads')),
  name text not null,
  bytes bytea not null,
  created_at timestamptz not null default now(),
  primary key (dir, name)
);
create index if not exists stored_files_created on stored_files (created_at);
