-- 012_bot_model_calls: Groq limits requests per day, not only tokens, so each question records how many it made.
ALTER TABLE movies.bot_requests ADD COLUMN model_calls smallint NOT NULL DEFAULT 0;
