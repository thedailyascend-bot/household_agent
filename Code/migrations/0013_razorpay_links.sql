-- Razorpay Payment Links (test mode): the link id (plink_...) and its short URL (rzp.io/...).
-- A payment is credited only after the server fetches the link from Razorpay and sees it paid.
alter table payments add column provider_link_id text unique;
alter table payments add column checkout_url text;
