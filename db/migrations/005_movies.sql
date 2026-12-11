-- 005_movies: a separate learning playground for RAG over movie plots.
-- Data: CMU Movie Summary Corpus (Wikipedia plot summaries, CC BY-SA), loaded by scripts/movies/ingest.mjs.
-- Lives in its own schema so it never mixes with the shop's support knowledge base.

CREATE SCHEMA movies;

-- One row per film (metadata + the full plot as downloaded)
CREATE TABLE movies.films (
  id            int PRIMARY KEY,               -- Wikipedia page id
  freebase_id   text,
  title         text NOT NULL,
  release_date  text,                          -- as in the source: YYYY, YYYY-MM or YYYY-MM-DD
  release_year  int,
  revenue       bigint,                        -- box office, USD (often missing)
  runtime_min   numeric,
  languages     text[] NOT NULL DEFAULT '{}',
  countries     text[] NOT NULL DEFAULT '{}',
  genres        text[] NOT NULL DEFAULT '{}',
  plot          text NOT NULL,
  source_url    text GENERATED ALWAYS AS ('https://en.wikipedia.org/?curid=' || id) STORED,
  indexed_at    timestamptz                    -- set when the plot has been chunked and embedded
);
CREATE INDEX films_year   ON movies.films (release_year);
CREATE INDEX films_genres ON movies.films USING gin (genres);

-- Plot pieces that are searched. `context` is a short header (title, year, genres) that is
-- embedded together with the text so every chunk knows which film it belongs to.
CREATE TABLE movies.chunks (
  id               bigserial PRIMARY KEY,
  film_id          int  NOT NULL REFERENCES movies.films(id) ON DELETE CASCADE,
  chunk_index      int  NOT NULL,
  context          text NOT NULL,
  content          text NOT NULL,
  token_count      int,
  embedding        vector(1024) NOT NULL,
  embedding_model  text NOT NULL,
  tsv              tsvector GENERATED ALWAYS AS (to_tsvector('english', context || ' ' || content)) STORED,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (film_id, chunk_index)
);
CREATE INDEX chunks_embedding ON movies.chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX chunks_tsv       ON movies.chunks USING gin (tsv);

-- Hybrid search: vector similarity + full-text, merged with Reciprocal Rank Fusion (RRF).
-- Each list contributes 1 / (60 + rank); a chunk found by both lists rises to the top.
-- Optional filters: year range and genre (substring, case-insensitive, e.g. 'science fiction').
CREATE FUNCTION movies.search(
  p_embedding   vector(1024),
  p_query       text,
  p_k           int  DEFAULT 8,
  p_year_from   int  DEFAULT NULL,
  p_year_to     int  DEFAULT NULL,
  p_genre       text DEFAULT NULL,
  p_candidates  int  DEFAULT 40
)
RETURNS TABLE (
  chunk_id bigint, film_id int, title text, release_year int, genres text[], source_url text,
  content text, score double precision, vector_rank bigint, text_rank bigint, distance double precision
)
LANGUAGE sql STABLE
-- With filters, HNSW may return too few rows; iterative scan keeps walking the graph until enough match.
SET hnsw.iterative_scan = 'relaxed_order'
SET hnsw.ef_search = 100
AS $$
  WITH q AS (
    -- OR between words: a natural-language question rarely matches every word
    SELECT nullif(replace(plainto_tsquery('english', coalesce(p_query, ''))::text, '&', '|'), '')::tsquery AS tsq
  ),
  allowed AS (
    SELECT f.id FROM movies.films f
     WHERE (p_year_from IS NULL OR f.release_year >= p_year_from)
       AND (p_year_to   IS NULL OR f.release_year <= p_year_to)
       AND (p_genre IS NULL OR EXISTS (SELECT 1 FROM unnest(f.genres) g WHERE g ILIKE '%' || p_genre || '%'))
  ),
  vec AS (
    SELECT id, dist, row_number() OVER (ORDER BY dist) AS r FROM (
      SELECT c.id, c.embedding <=> p_embedding AS dist
        FROM movies.chunks c
       WHERE c.film_id IN (SELECT id FROM allowed)
       ORDER BY c.embedding <=> p_embedding
       LIMIT p_candidates) s
  ),
  txt AS (
    SELECT id, row_number() OVER (ORDER BY rank DESC) AS r FROM (
      SELECT c.id, ts_rank_cd(c.tsv, q.tsq) AS rank
        FROM movies.chunks c, q
       WHERE q.tsq IS NOT NULL AND c.tsv @@ q.tsq
         AND c.film_id IN (SELECT id FROM allowed)
       ORDER BY rank DESC
       LIMIT p_candidates) s
  ),
  fused AS (
    SELECT coalesce(vec.id, txt.id) AS id,
           coalesce(1.0 / (60 + vec.r), 0) + coalesce(1.0 / (60 + txt.r), 0) AS score,
           vec.r AS vr, txt.r AS tr, vec.dist
      FROM vec FULL JOIN txt ON txt.id = vec.id
  )
  SELECT c.id, f.id, f.title, f.release_year, f.genres, f.source_url, c.content,
         fu.score, fu.vr, fu.tr, fu.dist
    FROM fused fu
    JOIN movies.chunks c ON c.id = fu.id
    JOIN movies.films  f ON f.id = c.film_id
   ORDER BY fu.score DESC
   LIMIT p_k;
$$;

GRANT USAGE ON SCHEMA movies TO support_app, support_agent, support_ui;
GRANT SELECT ON ALL TABLES IN SCHEMA movies TO support_app, support_agent, support_ui;
REVOKE EXECUTE ON FUNCTION movies.search(vector, text, int, int, int, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION movies.search(vector, text, int, int, int, text, int) TO support_app, support_agent;
