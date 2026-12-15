-- 011_bot_conversation: the bot remembers the last few questions of a user; /new starts over.
-- The conversation itself is read from movies.bot_requests.
ALTER TABLE movies.bot_users ADD COLUMN context_since timestamptz;   -- earlier messages are forgotten
