-- Saved AI answers: the same question (same words, language, chat step and instructions) gets the earlier
-- answer again without a new AI call, so it costs nothing. Kept 7 days. The question itself is not stored,
-- only a hash of it, and never who asked.
create table ai_answers (
  key text primary key,             -- sha256 of what was asked, where, in which language, and the instructions
  purpose text not null,            -- guide | answer
  reply text not null,              -- '' = the guide found it was not a question (also worth remembering)
  created_at timestamptz not null,
  hits int not null default 0,
  last_hit_at timestamptz
);
create index ai_answers_created_idx on ai_answers (created_at);

-- A reused answer is listed with the calls (cost 0), so the tracker shows what the saved answers saved.
alter table ai_calls drop constraint ai_calls_status_check;
alter table ai_calls add constraint ai_calls_status_check check (status in ('ok', 'error', 'blocked', 'reused'));
