-- Prompt caching: the fixed AI instructions are cached for 5 minutes (written at 1.25x the input price,
-- read back at 0.1x). Kept apart so the tracker shows what each call really cost.
alter table ai_calls add column cache_read_tokens int not null default 0;
alter table ai_calls add column cache_write_tokens int not null default 0;
