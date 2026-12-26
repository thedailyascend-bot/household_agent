-- The AI sees the last few messages of a chat, so it can talk like someone who remembers. Anything typed while
-- joining as a member (name, birth year, ID, references, company papers) must never be in it: after each message
-- handled there, the chat the AI may see starts again from this message id.
alter table contacts add column chat_from bigint not null default 0;
