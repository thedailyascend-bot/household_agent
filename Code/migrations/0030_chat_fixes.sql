-- "Stop messaging me": from this time the chat sends no follow-ups, tips or news on its own (answers still work).
alter table contacts add column quiet_since timestamptz;
-- A second need said in the same message ("a plumber, and also a tap washer"): done after the first one.
alter table contacts add column later_need text;
alter table contacts add column later_need_at timestamptz;
-- When the worker says they can reach ("in 1 hour"), shown to the customer.
alter table alerts add column eta text;
-- The door number and street a customer typed: kept out of the job text, given only to the worker they choose.
alter table requests add column address_note text;
