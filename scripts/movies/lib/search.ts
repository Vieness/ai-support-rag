// Retrieval over movie plots: hybrid film-level search in Postgres (movies.search), title lookup
// (movies.find_films) and prompt context building.
import { db } from '../../lib/db.ts';
import { embedOne, estimateTokens, toVectorLiteral } from './llm.ts';

export interface SearchSettings {
  /** Max chunks returned (spread over films). */
  k?: number;
  maxPerFilm?: number;
  /** Best chunk of a film: absolute cut-off and margin relative to the best film. */
  maxDistance?: number;
  margin?: number;
  /** Whole-plot vector: absolute cut-off and margin relative to the best plot. */
  maxPlotDistance?: number;
  plotMargin?: number;
}

export interface SearchParams extends SearchSettings {
  query: string;
  /** Pre-computed query embedding; computed from `query` when omitted. */
  embedding?: number[];
  yearFrom?: number | null;
  yearTo?: number | null;
  genre?: string | null;
}

export interface Hit {
  chunk_id: string;
  film_id: number;
  chunk_index: number;
  title: string;
  release_year: number | null;
  genres: string[];
  source_url: string;
  content: string;
  score: number;
  /** Film-level ranks in each signal (null = not found by it). */
  vector_rank: string | null;
  text_rank: string | null;
  plot_rank: string | null;
  title_match: boolean;
  distance: number;
  plot_distance: number | null;
}

// Calibrated on evals/movies/cases.json (node scripts/movies/eval.ts --sweep).
export const SEARCH_DEFAULTS: Required<SearchSettings> = {
  // Calibrated with `eval.ts --sweep` on 6000 films: thresholds barely move recall (78-80%); these are the leanest best.
  k: 6, maxPerFilm: 3, maxDistance: 0.5, margin: 0.05, maxPlotDistance: 0.5, plotMargin: 0.04,
};

/** Runs as support_agent: the read-only role the AI agent uses. */
export async function searchMovies(p: SearchParams): Promise<Hit[]> {
  const s = { ...SEARCH_DEFAULTS, ...definedOnly(p) };
  const embedding = p.embedding ?? (await embedOne(p.query));
  const { rows } = await db('support_agent').query<Hit>(
    `SELECT * FROM movies.search($1::vector, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [toVectorLiteral(embedding), p.query, s.k, p.yearFrom ?? null, p.yearTo ?? null, p.genre ?? null,
      s.maxPerFilm, s.maxDistance, s.margin, s.maxPlotDistance, s.plotMargin],
  );
  return rows;
}

const definedOnly = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

// ---------- title lookup ----------

export interface FilmMatch {
  film_id: number;
  title: string;
  release_year: number | null;
  genres: string[];
  indexed: boolean;
  similarity: number;
}

export async function findFilms(title: string, year?: number | null, limit = 5): Promise<FilmMatch[]> {
  const { rows } = await db('support_agent').query<FilmMatch>(
    'SELECT * FROM movies.find_films($1, $2, $3)', [title, year ?? null, limit]);
  return rows;
}

/** A film's chunks most related to `focus` (e.g. "ending", "villain"), in story order. */
export async function filmExcerpts(filmId: number, focus: string | null, maxChunks = 3): Promise<Hit[]> {
  if (!focus) {
    const { rows } = await db('support_agent').query<Hit>(
      `SELECT c.id AS chunk_id, f.id AS film_id, c.chunk_index, f.title, f.release_year, f.genres, f.source_url, c.content,
              0::float8 AS score, NULL AS vector_rank, NULL AS text_rank, NULL AS plot_rank, true AS title_match,
              0::float8 AS distance, NULL::float8 AS plot_distance
         FROM movies.chunks c JOIN movies.films f ON f.id = c.film_id
        WHERE c.film_id = $1 ORDER BY c.chunk_index LIMIT $2`, [filmId, maxChunks]);
    return rows;
  }
  const v = toVectorLiteral(await embedOne(focus));
  const { rows } = await db('support_agent').query<Hit>(
    `SELECT * FROM (
       SELECT c.id AS chunk_id, f.id AS film_id, c.chunk_index, f.title, f.release_year, f.genres, f.source_url, c.content,
              0::float8 AS score, NULL AS vector_rank, NULL AS text_rank, NULL AS plot_rank, true AS title_match,
              c.embedding <=> $2::vector AS distance, NULL::float8 AS plot_distance
         FROM movies.chunks c JOIN movies.films f ON f.id = c.film_id
        WHERE c.film_id = $1 ORDER BY c.embedding <=> $2::vector LIMIT $3) s
     ORDER BY chunk_index`, [filmId, v, maxChunks]);
  return rows;
}

// ---------- context for the LLM ----------

export interface ContextFilm {
  n: number;
  film_id: number;
  title: string;
  release_year: number | null;
  source_url: string;
}

/** Adjacent chunks share one sentence (chunking overlap); drop it from the second chunk. */
function stripOverlap(prev: string, next: string): string {
  const tail = prev.slice(prev.lastIndexOf('. ', prev.length - 2) + 2);
  return tail.length > 10 && next.startsWith(tail) ? next.slice(tail.length).trimStart() : next;
}

/**
 * Films in relevance order, each film's chunks in story order, numbered [1], [2] ...
 * Stops at the token budget but always keeps the best film.
 */
export function buildContext(hits: Hit[], budget = 1500): { films: ContextFilm[]; text: string; tokens: number } {
  const byFilm = new Map<number, Hit[]>();
  for (const h of hits) byFilm.set(h.film_id, [...(byFilm.get(h.film_id) ?? []), h]);

  const films: ContextFilm[] = [];
  const blocks: string[] = [];
  let tokens = 0;
  for (const parts of byFilm.values()) {
    parts.sort((a, b) => a.chunk_index - b.chunk_index);
    const first = parts[0]!;
    let body = first.content;
    for (let i = 1; i < parts.length; i++) {
      const prev = parts[i - 1]!;
      const cur = parts[i]!;
      body += cur.chunk_index === prev.chunk_index + 1 ? ` ${stripOverlap(prev.content, cur.content)}` : ` [...] ${cur.content}`;
    }
    const n = films.length + 1;
    const block = `[${n}] ${first.title} (${first.release_year ?? 'n/a'})\n${body}`;
    const cost = estimateTokens(block);
    if (films.length && tokens + cost > budget) break;
    films.push({ n, film_id: first.film_id, title: first.title, release_year: first.release_year, source_url: first.source_url });
    blocks.push(block);
    tokens += cost;
  }
  return { films, text: blocks.join('\n\n'), tokens };
}
