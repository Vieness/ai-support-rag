-- 007_movies_search_v3: film-level retrieval.
--   * films.plot_embedding: one vector for the whole plot. People describe a film as a whole
--     ("old man flies his house on balloons to South America"), while each chunk covers one part
--     of the story; on our test set whole-plot vectors found films that no chunk matched.
--   * chunks get release_year/genres copied from the film, so year/genre filters run inside the
--     HNSW scan (iterative scan) instead of a join that forced a full table scan.
--   * search v3 ranks FILMS from four signals (chunk vector, chunk full-text, plot vector, title
--     named in the question), keeps relevant films only, then returns each film's best chunks.

-- Load pgvector in this session so its hnsw.* settings exist before CREATE FUNCTION ... SET checks them
SELECT '[1]'::vector;

ALTER TABLE movies.films
  ADD COLUMN plot_embedding       vector(1024),
  ADD COLUMN plot_embedding_model text;
CREATE INDEX films_plot_embedding ON movies.films USING hnsw (plot_embedding vector_cosine_ops);

ALTER TABLE movies.chunks
  ADD COLUMN release_year int,
  ADD COLUMN genres       text[] NOT NULL DEFAULT '{}';
UPDATE movies.chunks c SET release_year = f.release_year, genres = f.genres
  FROM movies.films f WHERE f.id = c.film_id;
CREATE INDEX chunks_film ON movies.chunks (film_id);

-- Keep the copies in sync: new chunks take the film's values, film edits propagate.
CREATE FUNCTION movies.chunks_fill_film_meta() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT f.release_year, f.genres INTO NEW.release_year, NEW.genres FROM movies.films f WHERE f.id = NEW.film_id;
  RETURN NEW;
END $$;
CREATE TRIGGER chunks_fill_film_meta BEFORE INSERT ON movies.chunks
  FOR EACH ROW EXECUTE FUNCTION movies.chunks_fill_film_meta();

CREATE FUNCTION movies.films_sync_chunk_meta() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE movies.chunks SET release_year = NEW.release_year, genres = NEW.genres WHERE film_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER films_sync_chunk_meta AFTER UPDATE OF release_year, genres ON movies.films
  FOR EACH ROW WHEN (OLD.release_year IS DISTINCT FROM NEW.release_year OR OLD.genres IS DISTINCT FROM NEW.genres)
  EXECUTE FUNCTION movies.films_sync_chunk_meta();

DROP FUNCTION movies.search(vector, text, int, int, int, text, int, float8, float8, int);

CREATE FUNCTION movies.search(
  p_embedding          vector(1024),
  p_query              text,
  p_k                  int    DEFAULT 6,      -- max chunks returned
  p_year_from          int    DEFAULT NULL,
  p_year_to            int    DEFAULT NULL,
  p_genre              text   DEFAULT NULL,
  p_max_per_film       int    DEFAULT 3,
  p_max_distance       float8 DEFAULT 0.50,   -- best chunk of a film: absolute cut-off
  p_margin             float8 DEFAULT 0.08,   --   ... and at most this much worse than the best film's chunk
  p_max_plot_distance  float8 DEFAULT 0.55,   -- whole-plot vector: absolute cut-off
  p_plot_margin        float8 DEFAULT 0.06,   --   ... and relative to the best plot
  p_candidates         int    DEFAULT 40
)
RETURNS TABLE (
  chunk_id bigint, film_id int, chunk_index int, title text, release_year int, genres text[], source_url text,
  content text, score double precision, vector_rank bigint, text_rank bigint, plot_rank bigint,
  title_match boolean, distance double precision, plot_distance double precision
)
LANGUAGE sql STABLE
SET hnsw.iterative_scan = 'relaxed_order'
SET hnsw.ef_search = 100
AS $$
  WITH q AS (
    -- OR between words: a natural-language question rarely matches every word
    SELECT nullif(replace(plainto_tsquery('english', coalesce(p_query, ''))::text, '&', '|'), '')::tsquery AS tsq
  ),
  -- 1. nearest chunks (filters on the chunk's own columns keep the HNSW index usable)
  cvec AS (
    SELECT id, film_id, row_number() OVER (ORDER BY d) AS r FROM (
      SELECT c.id, c.film_id, c.embedding <=> p_embedding AS d
        FROM movies.chunks c
       WHERE (p_year_from IS NULL OR c.release_year >= p_year_from)
         AND (p_year_to   IS NULL OR c.release_year <= p_year_to)
         AND (p_genre IS NULL OR EXISTS (SELECT 1 FROM unnest(c.genres) g WHERE g ILIKE '%' || p_genre || '%'))
       ORDER BY c.embedding <=> p_embedding
       LIMIT p_candidates) s
  ),
  -- 2. full-text matches
  ctxt AS (
    SELECT id, film_id, row_number() OVER (ORDER BY rank DESC) AS r FROM (
      SELECT c.id, c.film_id, ts_rank_cd(c.tsv, q.tsq) AS rank
        FROM movies.chunks c, q
       WHERE q.tsq IS NOT NULL AND c.tsv @@ q.tsq
         AND (p_year_from IS NULL OR c.release_year >= p_year_from)
         AND (p_year_to   IS NULL OR c.release_year <= p_year_to)
         AND (p_genre IS NULL OR EXISTS (SELECT 1 FROM unnest(c.genres) g WHERE g ILIKE '%' || p_genre || '%'))
       ORDER BY rank DESC
       LIMIT p_candidates) s
  ),
  -- 3. nearest whole plots
  fplot AS (
    SELECT id AS film_id, row_number() OVER (ORDER BY d) AS r FROM (
      SELECT f.id, f.plot_embedding <=> p_embedding AS d
        FROM movies.films f
       WHERE f.plot_embedding IS NOT NULL
         AND (p_year_from IS NULL OR f.release_year >= p_year_from)
         AND (p_year_to   IS NULL OR f.release_year <= p_year_to)
         AND (p_genre IS NULL OR EXISTS (SELECT 1 FROM unnest(f.genres) g WHERE g ILIKE '%' || p_genre || '%'))
       ORDER BY f.plot_embedding <=> p_embedding
       LIMIT p_candidates) s
  ),
  -- 4. a title written in the question as a whole word, case-sensitive (people capitalise titles;
  --    plain words like "speed" or "up" in a description don't count). Longest title first,
  --    so "Spider-Man 2" beats "Spider-Man".
  ftitle AS (
    SELECT f.id AS film_id, row_number() OVER (ORDER BY length(f.title) DESC, f.revenue DESC NULLS LAST) AS r
      FROM movies.films f
     WHERE f.indexed_at IS NOT NULL
       AND length(f.title) >= 4
       AND strpos(p_query, f.title) > 0
       AND p_query ~ ('(^|[^[:alnum:]])' || regexp_replace(f.title, '([.*+?^${}()|\[\]\\])', '\\\1', 'g') || '($|[^[:alnum:]])')
       AND (p_year_from IS NULL OR f.release_year >= p_year_from)
       AND (p_year_to   IS NULL OR f.release_year <= p_year_to)
  ),
  candidates AS (
    SELECT cvec.film_id FROM cvec UNION SELECT ctxt.film_id FROM ctxt
    UNION SELECT fplot.film_id FROM fplot UNION SELECT ftitle.film_id FROM ftitle
  ),
  film_signals AS (
    SELECT fc.film_id,
           (SELECT min(cvec.r)  FROM cvec  WHERE cvec.film_id  = fc.film_id) AS vr,
           (SELECT min(ctxt.r)  FROM ctxt  WHERE ctxt.film_id  = fc.film_id) AS tr,
           (SELECT fplot.r      FROM fplot WHERE fplot.film_id = fc.film_id) AS pr,
           (SELECT ftitle.r     FROM ftitle WHERE ftitle.film_id = fc.film_id) AS ttr,
           (SELECT min(c.embedding <=> p_embedding) FROM movies.chunks c WHERE c.film_id = fc.film_id) AS cd,
           f.plot_embedding <=> p_embedding AS pd
      FROM candidates fc JOIN movies.films f ON f.id = fc.film_id
  ),
  -- Relevance gate: a film stays if its title was named, or its best chunk or its whole plot is
  -- close enough in absolute terms AND not much further than the best candidate.
  relevant AS (
    SELECT s.*,
           coalesce(1.0 / (60 + s.vr), 0) + coalesce(1.0 / (60 + s.tr), 0) + coalesce(1.0 / (60 + s.pr), 0)
             + coalesce(0.05 / s.ttr, 0) AS score
      FROM film_signals s
     WHERE s.ttr IS NOT NULL
        OR (s.cd <= p_max_distance AND s.cd <= (SELECT min(cd) FROM film_signals) + p_margin)
        OR (s.pd <= p_max_plot_distance AND s.pd <= (SELECT min(pd) FROM film_signals) + p_plot_margin)
  ),
  -- Each relevant film contributes its best chunks: ones the searches found first, then the closest.
  picked AS (
    SELECT rf.*, c.id AS cid, c.chunk_index, c.content, c.embedding <=> p_embedding AS d,
           row_number() OVER (PARTITION BY rf.film_id
                              ORDER BY coalesce(1.0 / (60 + cv.r), 0) + coalesce(1.0 / (60 + ct.r), 0) DESC,
                                       c.embedding <=> p_embedding) AS nth
      FROM relevant rf
      JOIN movies.chunks c ON c.film_id = rf.film_id
      LEFT JOIN cvec cv ON cv.id = c.id
      LEFT JOIN ctxt ct ON ct.id = c.id
  ),
  ranked AS (
    SELECT p.*, row_number() OVER (ORDER BY p.score DESC, p.film_id, p.nth) AS pos
      FROM picked p WHERE p.nth <= p_max_per_film
  )
  SELECT r.cid, f.id, r.chunk_index, f.title, f.release_year, f.genres, f.source_url, r.content,
         r.score, r.vr, r.tr, r.pr, r.ttr IS NOT NULL, r.d, r.pd
    FROM ranked r JOIN movies.films f ON f.id = r.film_id
   WHERE r.pos <= p_k
   ORDER BY r.pos;
$$;

REVOKE EXECUTE ON FUNCTION movies.search(vector, text, int, int, int, text, int, float8, float8, float8, float8, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION movies.search(vector, text, int, int, int, text, int, float8, float8, float8, float8, int)
  TO support_app, support_agent;

-- Looks a film up by title for the agent's get_film tool (exact title first, then fuzzy).
CREATE FUNCTION movies.find_films(p_title text, p_year int DEFAULT NULL, p_limit int DEFAULT 5)
RETURNS TABLE (film_id int, title text, release_year int, genres text[], indexed boolean, similarity real)
LANGUAGE sql STABLE AS $$
  SELECT f.id, f.title, f.release_year, f.genres, f.indexed_at IS NOT NULL,
         CASE WHEN lower(f.title) = lower(p_title) THEN 1.0::real ELSE similarity(lower(f.title), lower(p_title)) END AS sim
    FROM movies.films f
   WHERE (lower(f.title) = lower(p_title) OR lower(f.title) % lower(p_title))
     AND (p_year IS NULL OR f.release_year = p_year)
   ORDER BY sim DESC, f.indexed_at IS NOT NULL DESC, f.revenue DESC NULLS LAST
   LIMIT least(greatest(p_limit, 1), 10);
$$;
CREATE INDEX films_title_trgm ON movies.films USING gin (lower(title) gin_trgm_ops);

REVOKE EXECUTE ON FUNCTION movies.find_films(text, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION movies.find_films(text, int, int) TO support_app, support_agent;
