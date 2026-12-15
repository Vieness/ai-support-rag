// Evaluates movie search (no LLM, free and fast) or the full agent (uses Groq) on evals/movies/cases.json.
//
//   node scripts/movies/eval.ts                         retrieval with current defaults
//   node scripts/movies/eval.ts --max-distance 0.55 --margin 0.1 --k 8
//   node scripts/movies/eval.ts --sweep                 try a grid of distance/margin settings
//   node scripts/movies/eval.ts --agent [--only id,id]  end to end through the agent (slow: Groq rate limits)
//
// Retrieval metrics (positive cases): hit@1 = expected film ranked first; recall = expected film reaches the
// LLM context; MRR = mean 1/rank. Negative cases pass when search returns nothing (so no LLM call is made).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { closeDb, db, describeDbError } from '../lib/db.ts';
import { ROOT } from '../lib/env.ts';
import { embed } from './lib/llm.ts';
import { buildContext, searchMovies, SEARCH_DEFAULTS, type SearchSettings } from './lib/search.ts';

interface Case {
  id: string;
  kind: string;
  q: string;
  expect: string[];
  yearFrom?: number;
  yearTo?: number;
  genre?: string;
}

const { values } = parseArgs({
  options: {
    'max-distance': { type: 'string' },
    margin: { type: 'string' },
    k: { type: 'string' },
    'max-per-film': { type: 'string' },
    'max-plot-distance': { type: 'string' },
    'plot-margin': { type: 'string' },
    sweep: { type: 'boolean' },
    agent: { type: 'boolean' },
    only: { type: 'string' },
    'max-calls': { type: 'string' }, // --agent: stop after this many model calls, so the bot keeps some of the daily limit
    verbose: { type: 'boolean', short: 'v' },
  },
});

const allCases = (JSON.parse(readFileSync(join(ROOT, 'evals', 'movies', 'cases.json'), 'utf8')) as { cases: Case[] }).cases;
const only = values.only?.split(',');
const cases = only ? allCases.filter((c) => only.includes(c.id)) : allCases;
// Models write typographic dashes and quotes (Spider‑Man, Ocean’s): compare plain forms.
const norm = (s: string) =>
  s.toLowerCase().replace(/[‐-―−]/g, '-').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : '-');

/** Warn about expected titles that are missing from the index (the test would be unfair). */
async function checkCoverage(): Promise<void> {
  const titles = [...new Set(cases.flatMap((c) => c.expect))];
  const { rows } = await db().query<{ title: string; indexed: boolean }>(
    `SELECT title, bool_or(indexed_at IS NOT NULL) AS indexed FROM movies.films WHERE title = ANY($1) GROUP BY title`, [titles]);
  const found = new Map(rows.map((r) => [r.title, r.indexed]));
  for (const t of titles) {
    if (!found.has(t)) console.warn(`WARN expected title not in dataset: "${t}"`);
    else if (!found.get(t)) console.warn(`WARN expected title not indexed yet: "${t}"`);
  }
}

// ---------- retrieval ----------

type Settings = SearchSettings;

interface RetrievalResult {
  c: Case; films: string[]; contextFilms: string[]; rank: number; tokens: number; ms: number; pass: boolean;
}

async function evalRetrieval(settings: Settings, embeddings: Map<string, number[]>, print: boolean) {
  const results: RetrievalResult[] = [];
  for (const c of cases) {
    const t0 = performance.now();
    const hits = await searchMovies({
      query: c.q, embedding: embeddings.get(c.id)!, yearFrom: c.yearFrom, yearTo: c.yearTo, genre: c.genre, ...settings,
    });
    const ms = performance.now() - t0;
    const films = [...new Set(hits.map((h) => h.title))];
    const ctx = buildContext(hits);
    const contextFilms = ctx.films.map((f) => f.title);
    const expected = new Set(c.expect.map(norm));
    const rank = films.findIndex((t) => expected.has(norm(t))) + 1;
    const pass = c.expect.length ? contextFilms.some((t) => expected.has(norm(t))) : hits.length === 0;
    results.push({ c, films, contextFilms, rank, tokens: hits.length ? ctx.tokens : 0, ms, pass });
  }

  const pos = results.filter((r) => r.c.expect.length);
  const neg = results.filter((r) => !r.c.expect.length);
  const summary = {
    settings,
    hitAt1: pos.filter((r) => r.rank === 1).length / pos.length,
    recall: pos.filter((r) => r.pass).length / pos.length,
    mrr: pos.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / pos.length,
    negativesEmpty: neg.length ? neg.filter((r) => r.pass).length / neg.length : 1,
    avgTokens: Math.round(results.reduce((s, r) => s + r.tokens, 0) / results.length),
    p50ms: Math.round([...results].sort((a, b) => a.ms - b.ms)[Math.floor(results.length / 2)]!.ms),
  };

  if (print) {
    const byKind = new Map<string, RetrievalResult[]>();
    for (const r of results) byKind.set(r.c.kind, [...(byKind.get(r.c.kind) ?? []), r]);
    console.log('\nBy kind:');
    for (const [kind, rs] of byKind) console.log(`  ${kind.padEnd(12)} ${pct(rs.filter((r) => r.pass).length, rs.length).padStart(4)} pass (${rs.filter((r) => r.pass).length}/${rs.length})`);
    const fails = results.filter((r) => !r.pass || (values.verbose && r.rank !== 1));
    if (fails.length) {
      console.log('\nFailures' + (values.verbose ? ' and non-first ranks' : '') + ':');
      for (const r of fails) {
        const want = r.c.expect.length ? r.c.expect.join(' | ') : '(nothing)';
        console.log(`  ${r.pass ? 'rank' : 'FAIL'} ${r.c.id}: want ${want}${r.rank ? ` (rank ${r.rank})` : ''}\n       got: ${r.films.slice(0, 5).join(' | ') || '(nothing)'}`);
      }
    }
    console.log(`\nhit@1 ${pct(summary.hitAt1, 1)} · recall ${pct(summary.recall, 1)} · MRR ${summary.mrr.toFixed(3)} · ` +
      `negatives empty ${pct(summary.negativesEmpty, 1)} · avg context ~${summary.avgTokens} tokens · p50 search ${summary.p50ms} ms`);
  }
  return summary;
}

// ---------- agent ----------

const NOT_FOUND = /not (in|found in) the database|couldn't find|could not find|no (such )?film|немає в базі|не знайдено|не знайшов|не знайшла|відсутн|(у|в) баз[іи] (даних )?немає|немає (такого )?фільму/i;

interface AgentRow { id: string; ok: boolean; steps: number; tools: string[]; usage: { input: number; output: number; reasoning: number }; answer: string }

/**
 * Groq's free tier allows fewer requests a day than a full run needs. So the run stops at the limit, keeps what is
 * done, and the same command continues it later. A changed agent starts over: its answers are not comparable.
 */
async function evalAgent(): Promise<void> {
  const { AGENT_VERSION, runAgent } = await import('./agent-core.ts');
  const { RateLimitError } = await import('./lib/llm.ts');
  const dir = join(ROOT, 'evals', 'movies', 'runs');
  mkdirSync(dir, { recursive: true });
  const progressFile = join(dir, 'in-progress.json');
  const saved = existsSync(progressFile)
    ? JSON.parse(readFileSync(progressFile, 'utf8')) as { version: string; rows: AgentRow[] } : undefined;
  const done = new Map((saved?.version === AGENT_VERSION ? saved.rows : []).map((row) => [row.id, row]));
  if (done.size) console.log(`Continuing: ${done.size} questions already done`);
  const maxCalls = Number(values['max-calls'] ?? Infinity);
  let calls = 0;
  let stopped = '';
  const failed: string[] = [];
  for (const c of cases) {
    if (done.has(c.id)) continue;
    if (calls >= maxCalls) { stopped = `${calls} model calls made (--max-calls)`; break; }
    const filters = [c.yearFrom && `released in ${c.yearFrom} or later`, c.yearTo && `released in ${c.yearTo} or earlier`].filter(Boolean);
    const question = filters.length ? `${c.q} (${filters.join(', ')})` : c.q;
    let r: Awaited<ReturnType<typeof runAgent>>;
    try {
      r = await runAgent(question, { quiet: true });
    } catch (e) {
      if (e instanceof RateLimitError) { stopped = e.message.slice(0, 200); break; }
      // One failed API call should not lose a 30-minute run. Not saved: the next run asks again.
      console.log(`FAIL ${c.id.padEnd(16)} error: ${(e as Error).message.slice(0, 160)}`);
      failed.push(c.id);
      continue;
    }
    const answer = norm(r.answer);
    const ok = c.expect.length ? c.expect.some((t) => answer.includes(norm(t))) : NOT_FOUND.test(r.answer) && !r.citedFilms.length;
    calls += r.steps;
    done.set(c.id, { id: c.id, ok, steps: r.steps, tools: r.toolCalls.map((t) => t.name), usage: r.usage, answer: r.answer });
    writeFileSync(progressFile, JSON.stringify({ version: AGENT_VERSION, rows: [...done.values()] }, null, 2));
    console.log(`${ok ? 'PASS' : 'FAIL'} ${c.id.padEnd(16)} ${String(r.steps).padStart(2)} calls ${String(r.usage.input).padStart(5)} in ${String(r.usage.output).padStart(4)} out  ` +
      `${r.toolCalls.map((t) => `${t.name}(${JSON.stringify(t.args).slice(0, 60)})`).join(' → ')}`);
    if (!ok || values.verbose) console.log(`     ${r.answer.replace(/\s+/g, ' ').slice(0, 220)}`);
  }

  const rows = cases.flatMap((c) => done.get(c.id) ?? []);
  const sum = (f: (row: AgentRow) => number) => rows.reduce((n, row) => n + f(row), 0);
  const pass = sum((row) => Number(row.ok));
  const average = (n: number) => (rows.length ? n / rows.length : 0);
  console.log(`\nAgent: ${pass}/${rows.length} correct (${pct(pass, rows.length)}), ${cases.length - rows.length} of ${cases.length} not done · ` +
    `avg ${Math.round(average(sum((row) => row.usage.input)))} in / ${Math.round(average(sum((row) => row.usage.output)))} out tokens, ` +
    `${average(sum((row) => row.steps)).toFixed(1)} model calls per question`);
  if (stopped) console.log(`Stopped: ${stopped}\nRun the same command later to continue.`);
  if (stopped || failed.length || rows.length < allCases.length) return;
  const file = join(dir, `agent-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ version: AGENT_VERSION, pass, total: cases.length, rows }, null, 2));
  rmSync(progressFile);
  console.log(`Details: ${file}`);
}

async function main(): Promise<void> {
  await checkCoverage();
  if (values.agent) return evalAgent();

  const vectors = await embed(cases.map((c) => c.q));
  const embeddings = new Map(cases.map((c, i) => [c.id, vectors[i]!]));
  const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));
  const base: Settings = {
    k: num(values.k) ?? SEARCH_DEFAULTS.k,
    maxDistance: num(values['max-distance']) ?? SEARCH_DEFAULTS.maxDistance,
    margin: num(values.margin) ?? SEARCH_DEFAULTS.margin,
    maxPerFilm: num(values['max-per-film']) ?? SEARCH_DEFAULTS.maxPerFilm,
    maxPlotDistance: num(values['max-plot-distance']) ?? SEARCH_DEFAULTS.maxPlotDistance,
    plotMargin: num(values['plot-margin']) ?? SEARCH_DEFAULTS.plotMargin,
  };

  if (!values.sweep) {
    console.log(`${cases.length} cases, settings ${JSON.stringify(base)}`);
    await evalRetrieval(base, embeddings, true);
    return;
  }
  // Grid over the four relevance thresholds; k and maxPerFilm stay as given.
  console.log('chunk:max margin  plot:max margin   hit@1 recall   MRR  neg-empty  tokens');
  const rows: { line: string; recall: number; mrr: number; tokens: number }[] = [];
  for (const maxDistance of [0.45, 0.5, 0.55]) {
    for (const margin of [0.05, 0.08, 0.12]) {
      for (const maxPlotDistance of [0.5, 0.55, 0.6]) {
        for (const plotMargin of [0.04, 0.06, 0.1]) {
          const s = await evalRetrieval({ ...base, maxDistance, margin, maxPlotDistance, plotMargin }, embeddings, false);
          rows.push({
            recall: s.recall, mrr: s.mrr, tokens: s.avgTokens,
            line: `   ${maxDistance.toFixed(2)}  ${margin.toFixed(2)}    ${maxPlotDistance.toFixed(2)}  ${plotMargin.toFixed(2)}   ` +
              `${pct(s.hitAt1, 1).padStart(5)} ${pct(s.recall, 1).padStart(6)} ${s.mrr.toFixed(3)} ${pct(s.negativesEmpty, 1).padStart(9)} ${String(s.avgTokens).padStart(7)}`,
          });
        }
      }
    }
  }
  // Best first: recall, then MRR, then fewer tokens.
  rows.sort((a, b) => b.recall - a.recall || b.mrr - a.mrr || a.tokens - b.tokens);
  for (const r of rows.slice(0, 15)) console.log(r.line);
  console.log(`(${rows.length} combinations, top 15 shown)`);
}

try {
  await main();
} catch (e) {
  console.error(describeDbError(e));
  process.exitCode = 1;
} finally {
  await closeDb();
}
