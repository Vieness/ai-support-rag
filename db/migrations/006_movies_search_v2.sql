-- 006_movies_search_v2: fewer, better chunks per query (saves LLM tokens without losing the answer).
--   * relevance cut-off: every candidate (also text-only hits) is checked by cosine distance;
--     too far in absolute terms, or much further than the best hit -> dropped
--   * diversity: at most p_max_per_film chunks of one film
--   * returns chunk_index so the caller can put a film's chunks back in story order

-- Load pgvector in this session so its hnsw.* settings exist before CREATE FUNCTION ... SET checks them
SELECT '[1]'::vector;

DROP FUNCTION movies.search(vector, text, int, int, int, text, int);

CREATE FUNCTION movies.search(
  p_embedding     vector(1024),
  p_query         text,
  p_k             int    DEFAULT 6,
  p_year_from     int    DEFAULT NULL,
  p_year_to       int    DEFAULT NULL,
  p_genre         text   DEFAULT NULL,
  p_max_per_film  int    DEFAULT 3,
  p_max_distance  float8 DEFAULT 0.50,   -- bge-m3 cosine distance; good matches here are ~0.30-0.45
  p_margin        float8 DEFAULT 0.08,   -- keep only hits within this distance of the best one
  p_candidates    int    DEFAULT 40
)
RETURNS TABLE (
  chunk_id bigint, film_id int, chunk_index int, title text, release_year int, genres text[], source_url text,
  content text, score double precision, vector_rank bigint, text_rank bigint, distance double precision
)
LANGUAGE sql STABLE
SET hnsw.iterative_scan = 'relaxed_order'
SET hnsw.ef_search = 100
AS $$
  WITH q AS (
    SELECT nullif(replace(plainto_tsquery('english', coalesce(p_query, ''))::text, '&', '|'), '')::tsquery AS tsq
  ),
  allowed AS (
    SELECT f.id FROM movies.films f
     WHERE (p_year_from IS NULL OR f.release_year >= p_year_from)
       AND (p_year_to   IS NULL OR f.release_year <= p_year_to)
       AND (p_genre IS NULL OR EXISTS (SELECT 1 FROM unnest(f.genres) g WHERE g ILIKE '%' || p_genre || '%'))
  ),
  vec AS (
    SELECT id, row_number() OVER (ORDER BY dist) AS r FROM (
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
    SELECT c.id, c.film_id,
           coalesce(1.0 / (60 + vec.r), 0) + coalesce(1.0 / (60 + txt.r), 0) AS score,
           vec.r AS vr, txt.r AS tr,
           c.embedding <=> p_embedding AS dist          -- also for text-only hits
      FROM vec FULL JOIN txt ON txt.id = vec.id
      JOIN movies.chunks c ON c.id = coalesce(vec.id, txt.id)
  ),
  relevant AS (
    SELECT fu.*, row_number() OVER (PARTITION BY fu.film_id ORDER BY fu.score DESC) AS nth_in_film
      FROM fused fu
     WHERE fu.dist <= p_max_distance
       AND fu.dist <= (SELECT min(dist) FROM fused) + p_margin
  )
  SELECT c.id, f.id, c.chunk_index, f.title, f.release_year, f.genres, f.source_url, c.content,
         r.score, r.vr, r.tr, r.dist
    FROM relevant r
    JOIN movies.chunks c ON c.id = r.id
    JOIN movies.films  f ON f.id = r.film_id
   WHERE r.nth_in_film <= p_max_per_film
   ORDER BY r.score DESC
   LIMIT p_k;
$$;

REVOKE EXECUTE ON FUNCTION movies.search(vector, text, int, int, int, text, int, float8, float8, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION movies.search(vector, text, int, int, int, text, int, float8, float8, int)
  TO support_app, support_agent;
