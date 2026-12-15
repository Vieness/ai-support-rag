// Retrieval over movie plots: hybrid film-level search in Postgres (movies.search), title lookup
// (movies.find_films) and prompt context building.
import { db } from '../../lib/db.ts';
import { chunkPlot, contextHeader } from './chunking.ts';
import { embed, embedOne, estimateTokens, toVectorLiteral } from './llm.ts';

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

/** Plots up to this length go to the model whole: about the price of three chunks, and nothing is missed. */
export const WHOLE_PLOT_CHARS = 3600;
const ASKS_ENDING = /\b(end|ends|ended|ending|endings|final|finale|climax|conclusion|outcome|fate|last)\b|закінч|завершу|фінал|кінець|кінці/i;

export interface FilmText { film_id: number; title: string; release_year: number | null; genres: string[]; text: string; whole: boolean }

/**
 * What the database knows about a film. A longer plot is cut to the parts related to `focus`: an ending is simply
 * the last part (the vector of the word "ending" does not find it), anything else is found by meaning. Films without
 * stored chunks (most of the database) are cut and compared on the fly.
 */
export async function filmText(filmId: number, focus: string | null, maxChars = WHOLE_PLOT_CHARS, maxChunks = 3): Promise<FilmText | undefined> {
  const { rows: [f] } = await db('support_agent').query<Omit<FilmText, 'text' | 'whole'> & { plot: string; indexed: boolean }>(
    'SELECT id AS film_id, title, release_year, genres, plot, indexed_at IS NOT NULL AS indexed FROM movies.films WHERE id = $1', [filmId]);
  if (!f) return undefined;
  const { plot, indexed, ...film } = f;
  const full = plot.replace(/\s+/g, ' ').trim();
  if (full.length <= maxChars) return { ...film, text: full, whole: true };

  const parts = chunkPlot(plot);
  /** As many parts in a row as fit, at least one. */
  const fitting = (order: number[]) => {
    let size = 0;
    return order.filter((i, n) => (size += parts[i]!.length) <= maxChars || n === 0);
  };
  let picked: number[];
  if (!focus) picked = fitting(parts.map((_, i) => i));
  else if (ASKS_ENDING.test(focus)) picked = fitting(parts.map((_, i) => i).reverse());
  else if (indexed) {
    const { rows } = await db('support_agent').query<{ chunk_index: number }>(
      'SELECT chunk_index FROM movies.chunks WHERE film_id = $1 ORDER BY embedding <=> $2::vector LIMIT $3',
      [filmId, toVectorLiteral(await embedOne(focus)), maxChunks]);
    picked = rows.map((r) => r.chunk_index);
  } else {
    const [q, ...vectors] = await embed([focus, ...parts.map((p) => `${contextHeader(film)}\n${p}`)]);
    picked = vectors.map((v, i) => ({ i, score: cosine(q!, v) })).sort((x, y) => y.score - x.score).slice(0, maxChunks).map((x) => x.i);
  }
  picked.sort((x, y) => x - y);
  let text = picked[0] ? '[...] ' : '';
  picked.forEach((i, n) => {
    const prev = picked[n - 1];
    const part = parts[i] ?? '';
    text += prev === undefined ? part : prev === i - 1 ? ` ${stripOverlap(parts[prev]!, part)}` : ` [...] ${part}`;
  });
  if (picked.at(-1) !== parts.length - 1) text += ' [...]';
  return { ...film, text, whole: false };
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
  return dot / (Math.sqrt(na * nb) || 1);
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
