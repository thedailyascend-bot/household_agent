-- Simulated checkout that follows Razorpay's test-mode flow: an order per payment, a payment id on
-- success, a signature the server checks before crediting, and an event log (order.created,
-- payment.failed, payment.captured, order.paid). Still provider 'test': no real money, no real keys.
alter table payments add column order_id text unique;
alter table payments add column method text;              -- upi | card | netbanking | wallet
alter table payments add column method_detail text;       -- masked: "success@razorpay", "•••• 1111", bank or wallet name
alter table payments add column attempts int not null default 0;
alter table payments add column last_error text;          -- the last failed attempt, in plain words

create table payment_events (
  id bigserial primary key,
  payment_id bigint not null references payments (id) on delete cascade,
  event text not null,                                    -- order.created | payment.failed | payment.authorized | payment.captured | order.paid
  data jsonb not null default '{}',
  created_at timestamptz not null
);
create index payment_events_payment on payment_events (payment_id, id);
