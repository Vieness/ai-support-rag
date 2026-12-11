// Movie RAG indexing pipeline.
//
//   node scripts/movies/ingest.ts load                       films + plots into movies.films
//   node scripts/movies/ingest.ts embed [--limit N] [--reindex]
//                                                             chunk + embed plots (highest box office first)
//   node scripts/movies/ingest.ts stats
//
// Dataset: CMU Movie Summary Corpus (Wikipedia, CC BY-SA)
//   http://www.cs.cmu.edu/~ark/personas/data/MovieSummaries.tar.gz  -> extract into data/movies/
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeDb, db, describeDbError, transaction } from '../lib/db.ts';
import { ROOT } from '../lib/env.ts';
import { config, embed, toVectorLiteral } from './lib/llm.ts';
import { chunkPlot, contextHeader } from './lib/chunking.ts';
import { cleanPlot, hasMarkup } from './lib/clean.ts';

const DATA_DIR = join(ROOT, 'data', 'movies', 'MovieSummaries');

// ---------- load ----------

/** Freebase columns look like {"/m/09c7w0": "United States of America"}; keep the names only. */
function names(json: string | undefined): string[] {
  try {
    return Object.values(JSON.parse(json || '{}') as Record<string, string>);
  } catch {
    return [];
  }
}

interface FilmRow {
  id: number; freebase_id: string | null; title: string; release_date: string | null; release_year: number | null;
  revenue: number | null; runtime_min: number | null; languages: string[]; countries: string[]; genres: string[]; plot: string;
  /** The raw plot had wiki markup: cleaning changed its meaning-bearing text, so it must be embedded again. */
  had_markup: boolean;
}

async function load(): Promise<void> {
  const metaFile = join(DATA_DIR, 'movie.metadata.tsv');
  const plotFile = join(DATA_DIR, 'plot_summaries.txt');
  if (!existsSync(metaFile) || !existsSync(plotFile)) {
    throw new Error(`Dataset not found in ${DATA_DIR}. Download and extract MovieSummaries.tar.gz there (see README).`);
  }

  const plotById = new Map<string, string>();
  for (const line of readFileSync(plotFile, 'utf8').split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) plotById.set(line.slice(0, tab), line.slice(tab + 1).trim());
  }

  const rows: FilmRow[] = [];
  for (const line of readFileSync(metaFile, 'utf8').split('\n')) {
    const [id = '', freebaseId, title, date, revenue, runtime, langs, countries, genres] = line.split('\t');
    const raw = plotById.get(id);
    if (!raw || !title) continue; // only films that have a plot
    const plot = cleanPlot(raw);
    const year = Number((date ?? '').slice(0, 4));
    rows.push({
      id: Number(id), freebase_id: freebaseId || null, title, release_date: date || null,
      release_year: year >= 1880 && year <= 2030 ? year : null,
      revenue: revenue ? Math.round(Number(revenue)) : null,
      runtime_min: runtime && Number(runtime) < 2000 ? Number(runtime) : null,
      languages: names(langs).map((l) => l.replace(/ Language$/, '')),
      countries: names(countries), genres: names(genres), plot, had_markup: hasMarkup(raw),
    });
  }

  const BATCH = 2000;
  let reset = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    // One JSON parameter per batch: no SQL string building, no escaping.
    await db().query(
      `INSERT INTO movies.films (id, freebase_id, title, release_date, release_year, revenue, runtime_min,
                                 languages, countries, genres, plot)
       SELECT x.id, x.freebase_id, x.title, x.release_date, x.release_year, x.revenue, x.runtime_min,
              ARRAY(SELECT jsonb_array_elements_text(x.languages)), ARRAY(SELECT jsonb_array_elements_text(x.countries)),
              ARRAY(SELECT jsonb_array_elements_text(x.genres)), x.plot
         FROM jsonb_to_recordset($1::jsonb) AS x(id int, freebase_id text, title text, release_date text, release_year int,
              revenue bigint, runtime_min numeric, languages jsonb, countries jsonb, genres jsonb, plot text)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title, release_date = EXCLUDED.release_date, release_year = EXCLUDED.release_year,
         revenue = EXCLUDED.revenue, runtime_min = EXCLUDED.runtime_min, languages = EXCLUDED.languages,
         countries = EXCLUDED.countries, genres = EXCLUDED.genres, plot = EXCLUDED.plot`,
      [JSON.stringify(rows.slice(i, i + BATCH))],
    );
    // Embed again only where markup was removed; whitespace-only changes don't move the vectors.
    const dirty = rows.slice(i, i + BATCH).filter((r) => r.had_markup).map((r) => r.id);
    const { rowCount } = await db().query(
      `UPDATE movies.films SET indexed_at = NULL, plot_embedding = NULL
        WHERE id = ANY($1) AND (indexed_at IS NOT NULL OR plot_embedding IS NOT NULL)`, [dirty]);
    reset += rowCount ?? 0;
    process.stdout.write(`\rloaded ${Math.min(i + BATCH, rows.length)} / ${rows.length}`);
  }
  console.log(`\nDone. ${reset} indexed film(s) had markup removed and will be embedded again.`);
  console.log('Next: node scripts/movies/ingest.ts embed --limit 500');
}

// ---------- embed ----------

interface PendingFilm {
  id: number; title: string; release_year: number | null; genres: string[]; plot: string;
  needs_chunks: boolean; needs_plot: boolean;
}

/**
 * Two kinds of vectors per film: one per chunk (details, scenes, endings) and one for the whole plot
 * (what people mean when they describe a film in one sentence). Films missing either are processed,
 * highest box office first.
 */
async function embedFilms(limit: number, reindex: boolean): Promise<void> {
  if (reindex) await db().query('UPDATE movies.films SET indexed_at = NULL, plot_embedding = NULL');
  const FILMS_PER_BATCH = 25;
  const started = Date.now();
  let done = 0;
  let chunkCount = 0;
  let plotCount = 0;

  while (done < limit) {
    const { rows: pending } = await db().query<PendingFilm>(
      `SELECT id, title, release_year, genres, plot,
              indexed_at IS NULL AS needs_chunks, plot_embedding IS NULL AS needs_plot
         FROM movies.films
        WHERE indexed_at IS NULL OR plot_embedding IS NULL
        ORDER BY revenue DESC NULLS LAST, id LIMIT $1`,
      [Math.min(FILMS_PER_BATCH, limit - done)]);
    if (!pending.length) break;

    // Whole-plot vectors (long texts: smaller batches). bge-m3 reads up to 8192 tokens.
    const plotFilms = pending.filter((f) => f.needs_plot);
    const plotVectors: number[][] = [];
    for (let i = 0; i < plotFilms.length; i += 8) {
      plotVectors.push(...(await embed(plotFilms.slice(i, i + 8).map((f) => `${contextHeader(f)}\n${f.plot}`))));
    }
    if (plotFilms.length) {
      await db().query(
        `UPDATE movies.films f SET plot_embedding = t.emb::vector, plot_embedding_model = $3
           FROM unnest($1::int[], $2::text[]) AS t(id, emb) WHERE f.id = t.id`,
        [plotFilms.map((f) => f.id), plotVectors.map(toVectorLiteral), config.embeddingModel]);
      plotCount += plotFilms.length;
    }

    const films = pending.filter((f) => f.needs_chunks);
    const items = films.flatMap((f) => {
      const context = contextHeader(f);
      return chunkPlot(f.plot).map((content, i) => ({ filmId: f.id, i, context, content }));
    });

    // Embedding text = header + chunk; Ollama takes a batch in one call.
    const vectors: number[][] = [];
    for (let i = 0; i < items.length; i += 32) {
      vectors.push(...(await embed(items.slice(i, i + 32).map((it) => `${it.context}\n${it.content}`))));
    }

    const ids = films.map((f) => f.id);
    // Re-indexing a film replaces all its chunks in one transaction.
    if (films.length) await transaction('support_owner', async (c) => {
      await c.query('DELETE FROM movies.chunks WHERE film_id = ANY($1)', [ids]);
      await c.query(
        `INSERT INTO movies.chunks (film_id, chunk_index, context, content, token_count, embedding, embedding_model)
         SELECT f, i, ctx, body, tok, emb::vector, $7
           FROM unnest($1::int[], $2::int[], $3::text[], $4::text[], $5::int[], $6::text[]) AS t(f, i, ctx, body, tok, emb)`,
        [
          items.map((it) => it.filmId), items.map((it) => it.i), items.map((it) => it.context), items.map((it) => it.content),
          items.map((it) => Math.round(it.content.split(/\s+/).length * 1.33)), vectors.map(toVectorLiteral), config.embeddingModel,
        ]);
      await c.query('UPDATE movies.films SET indexed_at = now() WHERE id = ANY($1)', [ids]);
    });

    done += pending.length;
    chunkCount += items.length;
    const secs = (Date.now() - started) / 1000;
    process.stdout.write(`\r${done} films: ${chunkCount} chunks + ${plotCount} whole plots embedded, ${(done / secs).toFixed(1)} films/s   `);
  }
  if (done) {
    // Word document counts drive the full-text part of search (rare words only); keep them current.
    await db().query('REFRESH MATERIALIZED VIEW movies.term_stats');
    await db().query('ANALYZE movies.films, movies.chunks');
  }
  console.log(done ? '\nDone.' : 'Nothing to embed: every film is already indexed.');
}

async function stats(): Promise<void> {
  const { rows } = await db().query(`SELECT
      (SELECT count(*) FROM movies.films)                              AS films,
      (SELECT count(*) FROM movies.films WHERE indexed_at IS NOT NULL) AS indexed_films,
      (SELECT count(*) FROM movies.chunks)                             AS chunks,
      (SELECT round(avg(token_count)) FROM movies.chunks)              AS avg_chunk_tokens,
      (SELECT pg_size_pretty(pg_total_relation_size('movies.chunks'))) AS chunks_size`);
  console.table(rows);
}

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name: string, fallback: number) => {
  const i = rest.indexOf(name);
  return i >= 0 ? Number(rest[i + 1]) : fallback;
};

try {
  if (cmd === 'load') await load();
  else if (cmd === 'embed') await embedFilms(opt('--limit', 500), rest.includes('--reindex'));
  else if (cmd === 'stats') await stats();
  else {
    console.log('Usage: node scripts/movies/ingest.ts <load | embed [--limit N] [--reindex] | stats>');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(describeDbError(e));
  process.exitCode = 1;
} finally {
  await closeDb();
}
