-- 008_movies_rare_terms: full-text part of search uses only informative words.
-- A question's common words matched ~25% of all chunks (e.g. 5548 for "a boy wizard goes to a magic school"),
-- which took ~140 ms and brought noise such as films matching only "end". movies.term_stats keeps
-- per-word document counts (refresh after indexing: REFRESH MATERIALIZED VIEW movies.term_stats).

SELECT '[1]'::vector;

CREATE MATERIALIZED VIEW movies.term_stats AS
  SELECT word, ndoc FROM ts_stat('SELECT tsv FROM movies.chunks');
CREATE UNIQUE INDEX term_stats_word ON movies.term_stats (word);
GRANT SELECT ON movies.term_stats TO support_app, support_agent, support_ui;

CREATE OR REPLACE FUNCTION movies.search(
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
    -- OR between the question's RARE words only (in at most 3% of chunks, like IDF stop words).
    -- Common words ("end", "boy", "house") matched a quarter of all chunks: slow and noisy.
    SELECT to_tsquery('simple', string_agg(quote_literal(l.lex), ' | ')) AS tsq
      FROM unnest(tsvector_to_array(to_tsvector('english', coalesce(p_query, '')))) AS l(lex)
      JOIN movies.term_stats s ON s.word = l.lex
     WHERE s.ndoc <= 0.03 * greatest((SELECT reltuples FROM pg_class WHERE oid = 'movies.chunks'::regclass), 1)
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
