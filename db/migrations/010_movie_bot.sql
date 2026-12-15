-- 010_movie_bot: Telegram bot for the movie agent — users, request log (limits and stats), answer cache.
-- The bot service connects as support_app; the agent's search itself still runs as support_agent.

SELECT '[1]'::vector;

-- Who may use the bot. New users are 'pending' until the admin approves them; only 'approved' reach the LLM.
CREATE TABLE movies.bot_users (
  tg_id        bigint PRIMARY KEY,
  username     text,
  first_name   text,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'banned')),
  reminded     boolean NOT NULL DEFAULT false,   -- a pending user got one "still under review" reply
  busy_since   timestamptz,                       -- a question of this user is being answered right now
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz,
  decided_by   bigint
);

-- Every question: what happened and what it cost. Drives the flood limits and the token budgets.
CREATE TABLE movies.bot_requests (
  id          bigserial PRIMARY KEY,
  tg_id       bigint NOT NULL REFERENCES movies.bot_users(tg_id) ON DELETE CASCADE,
  question    text NOT NULL,
  answer      text,
  outcome     text NOT NULL CHECK (outcome IN ('answered', 'cached', 'limited', 'budget', 'error')),
  tokens_in   int NOT NULL DEFAULT 0,
  tokens_out  int NOT NULL DEFAULT 0,
  ms          int,
  cache_id    bigint,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bot_requests_user_time ON movies.bot_requests (tg_id, created_at);
CREATE INDEX bot_requests_time ON movies.bot_requests (created_at);

-- Answers by question. agent_version changes with the prompt/tools/model, so old answers stop matching;
-- language is part of the key because the embedding treats a question and its translation as near-identical.
CREATE TABLE movies.answer_cache (
  id             bigserial PRIMARY KEY,
  agent_version  text NOT NULL,
  language       text NOT NULL,
  question_norm  text NOT NULL,
  embedding      vector(1024) NOT NULL,
  answer         text NOT NULL,
  films          text[] NOT NULL DEFAULT '{}',
  hits           int NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_hit_at    timestamptz,
  UNIQUE (agent_version, language, question_norm)
);
CREATE INDEX answer_cache_embedding ON movies.answer_cache USING hnsw (embedding vector_cosine_ops);

-- Small shared state, e.g. Groq's own daily limit: until when it refuses requests.
CREATE TABLE movies.bot_state (
  key         text PRIMARY KEY,
  value       text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON movies.bot_users, movies.bot_requests, movies.answer_cache, movies.bot_state TO support_app;
GRANT USAGE, SELECT ON SEQUENCE movies.bot_requests_id_seq, movies.answer_cache_id_seq TO support_app;
GRANT SELECT ON movies.bot_users, movies.bot_requests, movies.answer_cache TO support_ui;
