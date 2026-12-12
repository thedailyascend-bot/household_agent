-- The shop had only some of the items ("got the 1.5 inch pipe only"): no point loss, the rest can be asked of other shops.
alter table requests drop constraint if exists requests_stock_feedback_check;
alter table requests add constraint requests_stock_feedback_check check (stock_feedback in ('had_it', 'partial', 'not_in_stock', 'did_not_go'));
