-- Private house links: a search sends each seeker a link per option instead of photos in the chat.
-- The token is long and random (never the Property ID), made for one seeker and one listing, and expires.
-- Choosing on the page shows the seeker the lister's contact; the lister is told only that someone chose it.
create table property_links (
  token text primary key,
  listing_id bigint not null references listings (id) on delete cascade,
  seeker_phone text not null references contacts (phone) on delete cascade,
  distance_m integer,                 -- from the seeker's search point, shown on the page
  created_at timestamptz not null,
  expires_at timestamptz not null,
  opened_at timestamptz,
  chosen_at timestamptz
);
create index property_links_seeker_idx on property_links (seeker_phone, listing_id);
