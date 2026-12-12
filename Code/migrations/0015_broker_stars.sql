-- Brokers get stars too: after "Found a place", the customer rates the broker who helped (1-5).
alter table lead_recipients add column rating int check (rating between 1 and 5);
alter table lead_recipients add column rated_at timestamptz;
