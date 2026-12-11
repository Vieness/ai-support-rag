// Movie RAG indexing pipeline.
//
//   node scripts/movies/ingest.mjs load             films + plots from data/movies/MovieSummaries into movies.films
//   node scripts/movies/ingest.mjs embed [--limit N] [--reindex]
//                                                   chunk + embed plots (highest box office first) into movies.chunks
//   node scripts/movies/ingest.mjs stats
//
// Dataset: CMU Movie Summary Corpus (Wikipedia, CC BY-SA)
//   http://www.cs.cmu.edu/~ark/personas/data/MovieSummaries.tar.gz  -> extract into data/movies/
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { psql, ROOT } from '../lib/psql.mjs';
import { config, embed, q, qArr, toVector } from './lib.mjs';

const DATA_DIR = join(ROOT, 'data', 'movies', 'MovieSummaries');

// ---------- load ----------
// Freebase columns look like {"/m/09c7w0": "United States of America"}; keep the names only.
const names = (json) => {
  try { return Object.values(JSON.parse(json || '{}')); } catch { return []; }
};

function load() {
  const meta = join(DATA_DIR, 'movie.metadata.tsv');
  const plots = join(DATA_DIR, 'plot_summaries.txt');
  if (!existsSync(meta) || !existsSync(plots)) {
    throw new Error(`Dataset not found in ${DATA_DIR}. Download and extract MovieSummaries.tar.gz there.`);
  }

  const plotById = new Map();
  for (const line of readFileSync(plots, 'utf8').split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) plotById.set(line.slice(0, tab), line.slice(tab + 1).trim());
  }

  const rows = [];
  for (const line of readFileSync(meta, 'utf8').split('\n')) {
    const [id, freebaseId, title, date, revenue, runtime, langs, countries, genres] = line.split('\t');
    const plot = plotById.get(id);
    if (!plot || !title) continue;                       // only films that have a plot
    const year = Number((date || '').slice(0, 4));
    rows.push(`(${Number(id)}, ${q(freebaseId)}, ${q(title)}, ${q(date || null)}, ${year >= 1880 && year <= 2030 ? year : 'NULL'},
      ${revenue ? Math.round(Number(revenue)) : 'NULL'}, ${runtime && Number(runtime) < 2000 ? Number(runtime) : 'NULL'},
      ${qArr(names(langs).map((l) => l.replace(/ Language$/, '')))}, ${qArr(names(countries))}, ${qArr(names(genres))}, ${q(plot)})`);
  }

  const BATCH = 1000;
  for (let i = 0; i < rows.length; i += BATCH) {
    psql(`INSERT INTO movies.films (id, freebase_id, title, release_date, release_year, revenue, runtime_min,
            languages, countries, genres, plot)
          VALUES ${rows.slice(i, i + BATCH).join(',\n')}
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title, release_date = EXCLUDED.release_date, release_year = EXCLUDED.release_year,
            revenue = EXCLUDED.revenue, runtime_min = EXCLUDED.runtime_min, languages = EXCLUDED.languages,
            countries = EXCLUDED.countries, genres = EXCLUDED.genres,
            -- a changed plot must be re-embedded
            indexed_at = CASE WHEN movies.films.plot = EXCLUDED.plot THEN movies.films.indexed_at END,
            plot = EXCLUDED.plot;`);
    process.stdout.write(`\rloaded ${Math.min(i + BATCH, rows.length)} / ${rows.length}`);
  }
  console.log('\nDone. Next: node scripts/movies/ingest.mjs embed --limit 500');
}

// ---------- chunking ----------
// Split a plot into sentences, then pack sentences into chunks of ~MAX_WORDS,
// repeating the last sentence of a chunk at the start of the next one (overlap),
// so an event described across the boundary is still found.
const MAX_WORDS = 180;
const words = (s) => s.split(/\s+/).filter(Boolean).length;

function chunkPlot(plot) {
  const sentences = plot.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=["'(A-Z0-9])/).filter(Boolean);
  const chunks = [];
  let cur = [];
  let count = 0;
  for (const s of sentences) {
    const n = words(s);
    if (count + n > MAX_WORDS && cur.length) {
      chunks.push(cur.join(' '));
      const last = cur[cur.length - 1];
      cur = words(last) < MAX_WORDS / 3 ? [last] : [];   // overlap: carry one short sentence over
      count = cur.length ? words(last) : 0;
    }
    cur.push(s);
    count += n;
  }
  if (cur.length) chunks.push(cur.join(' '));
  return chunks;
}

// Header embedded with every chunk ("contextual retrieval"): the chunk alone often never names the film.
const contextOf = (f) =>
  `${f.title}${f.release_year ? ` (${f.release_year})` : ''}${f.genres.length ? ` — ${f.genres.slice(0, 5).join(', ')}` : ''}`;

// ---------- embed ----------
async function embedFilms({ limit, reindex }) {
  if (reindex) psql('UPDATE movies.films SET indexed_at = NULL;');
  const FILMS_PER_BATCH = 25;
  const started = Date.now();
  let done = 0;
  let chunkCount = 0;

  while (done < limit) {
    const take = Math.min(FILMS_PER_BATCH, limit - done);
    const out = psql(`SELECT coalesce(json_agg(t), '[]') FROM (
                        SELECT id, title, release_year, genres, plot FROM movies.films
                         WHERE indexed_at IS NULL
                         ORDER BY revenue DESC NULLS LAST, id
                         LIMIT ${take}) t;`, { tuplesOnly: true });
    const films = JSON.parse(out);
    if (!films.length) break;

    const items = films.flatMap((f) =>
      chunkPlot(f.plot).map((content, i) => ({ film: f, i, context: contextOf(f), content })));

    // Embedding text = header + chunk; Ollama takes a batch in one call.
    const vectors = [];
    for (let i = 0; i < items.length; i += 32) {
      const part = items.slice(i, i + 32);
      vectors.push(...await embed(part.map((it) => `${it.context}\n${it.content}`)));
    }

    const ids = films.map((f) => f.id).join(',');
    const values = items.map((it, k) => `(${it.film.id}, ${it.i}, ${q(it.context)}, ${q(it.content)},
        ${Math.round(words(it.content) * 1.33)}, ${toVector(vectors[k])}, ${q(config.embeddingModel)})`);
    // Re-indexing a film replaces all its chunks in one transaction.
    psql(`BEGIN;
          DELETE FROM movies.chunks WHERE film_id IN (${ids});
          INSERT INTO movies.chunks (film_id, chunk_index, context, content, token_count, embedding, embedding_model)
          VALUES ${values.join(',\n')};
          UPDATE movies.films SET indexed_at = now() WHERE id IN (${ids});
          COMMIT;`);

    done += films.length;
    chunkCount += items.length;
    const secs = (Date.now() - started) / 1000;
    process.stdout.write(`\rembedded ${done} films, ${chunkCount} chunks, ${(chunkCount / secs).toFixed(1)} chunks/s   `);
  }
  console.log(done ? '\nDone.' : 'Nothing to embed: every film is already indexed.');
}

function stats() {
  console.log(psql(`SELECT
      (SELECT count(*) FROM movies.films)                              AS films,
      (SELECT count(*) FROM movies.films WHERE indexed_at IS NOT NULL) AS indexed_films,
      (SELECT count(*) FROM movies.chunks)                             AS chunks,
      (SELECT round(avg(token_count)) FROM movies.chunks)              AS avg_chunk_tokens,
      (SELECT pg_size_pretty(pg_total_relation_size('movies.chunks'))) AS chunks_size;`));
}

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const opt = (name, def) => {
  const i = rest.indexOf(name);
  return i >= 0 ? Number(rest[i + 1]) : def;
};

try {
  if (cmd === 'load') load();
  else if (cmd === 'embed') await embedFilms({ limit: opt('--limit', 500), reindex: flag('--reindex') });
  else if (cmd === 'stats') stats();
  else {
    console.log('Usage: node scripts/movies/ingest.mjs <load | embed [--limit N] [--reindex] | stats>');
    process.exit(1);
  }
} catch (e) {
  console.error(e.psql ? `psql error:\n${e.message}` : e.message);
  process.exit(1);
}
