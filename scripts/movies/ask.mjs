// Ask a question over the movie plots: retrieve (hybrid search) -> build prompt -> Groq answers with citations.
//
//   node scripts/movies/ask.mjs "фільм, де злодії крадуть ідеї через сни"
//   node scripts/movies/ask.mjs "heist movies with a twist ending" --year-from 1990 --year-to 2010
//   node scripts/movies/ask.mjs "space horror" --genre "science fiction" --k 8
//   node scripts/movies/ask.mjs "..." --dry-run        retrieval + prompt + token estimate, no LLM call
//   node scripts/movies/ask.mjs "..." --show-prompt    also print the full prompt
//
// Token economy: search returns only relevant chunks (distance cut-off, max 3 per film), the context
// is capped by CONTEXT_BUDGET, overlapping sentences of adjacent chunks are removed, and when nothing
// relevant is found the LLM is not called at all.
import { psql } from '../lib/psql.mjs';
import { chat, config, embed, q, toVector } from './lib.mjs';

const CONTEXT_BUDGET = 1500;   // max estimated tokens of plot text sent to the LLM
const MAX_ANSWER_TOKENS = 350;

const args = process.argv.slice(2);
const valueFlags = ['--k', '--year-from', '--year-to', '--genre'];
const opts = {};
const words = [];
for (let i = 0; i < args.length; i++) {
  if (valueFlags.includes(args[i])) opts[args[i]] = args[++i];
  else if (args[i].startsWith('--')) opts[args[i]] = true;
  else words.push(args[i]);
}
const question = words.join(' ').trim();
if (!question) {
  console.log('Usage: node scripts/movies/ask.mjs "<question>" [--k 6] [--year-from Y] [--year-to Y] [--genre G] [--dry-run] [--show-prompt]');
  process.exit(1);
}
const num = (v) => (v === undefined ? 'NULL' : Number(v));

// Rough token estimate for Llama-family tokenizers: ~4 chars/token for English, ~2.5 for Cyrillic.
const estimateTokens = (s) => {
  const nonAscii = (s.match(/[^\x00-\x7F]/g) || []).length;
  return Math.ceil((s.length - nonAscii) / 4 + nonAscii / 2.5);
};

const SYSTEM = `Answer only from the numbered plot excerpts; never use outside knowledge.
Name the film(s) that answer the question, each with a one-sentence reason, and cite as [1], [2].
If the excerpts don't answer it, say the film is not in the database. Keep film titles as given.`;

// The language is decided in code: models drift into a third language when told "reply in the question's language".
const answerLanguage = (s) => (/[а-яіїєґ]/i.test(s) ? 'Ukrainian' : 'English');

async function retrieve() {
  const t0 = Date.now();
  const [vec] = await embed([question]);
  const tEmbed = Date.now() - t0;
  // Runs as support_agent: the read-only role an AI agent will use later.
  const out = psql(`SELECT coalesce(json_agg(r), '[]') FROM movies.search(
      ${toVector(vec)}, ${q(question)}, ${num(opts['--k'] ?? 6)},
      ${num(opts['--year-from'])}, ${num(opts['--year-to'])}, ${opts['--genre'] ? q(opts['--genre']) : 'NULL'}) r;`,
    { user: 'support_agent', tuplesOnly: true });
  return { rows: JSON.parse(out), tEmbed, tSearch: Date.now() - t0 - tEmbed };
}

// Adjacent chunks share one sentence (chunking overlap); drop it from the second chunk.
function stripOverlap(prev, next) {
  const tail = prev.slice(prev.lastIndexOf('. ', prev.length - 2) + 2);
  return tail.length > 10 && next.startsWith(tail) ? next.slice(tail.length).trimStart() : next;
}

// Films in relevance order; each film's chunks in story order; stop at the token budget.
function buildContext(rows) {
  const films = new Map();
  for (const r of rows) {
    if (!films.has(r.film_id)) films.set(r.film_id, { ...r, parts: [] });
    films.get(r.film_id).parts.push(r);
  }
  const list = [];
  const blocks = [];
  let used = 0;
  for (const f of films.values()) {
    const parts = f.parts.sort((a, b) => a.chunk_index - b.chunk_index);
    let body = parts[0].content;
    for (let i = 1; i < parts.length; i++) {
      const adjacent = parts[i].chunk_index === parts[i - 1].chunk_index + 1;
      body += adjacent ? ` ${stripOverlap(parts[i - 1].content, parts[i].content)}` : ` [...] ${parts[i].content}`;
    }
    const block = `[${list.length + 1}] ${f.title} (${f.release_year ?? 'n/a'})\n${body}`;
    const cost = estimateTokens(block);
    if (list.length && used + cost > CONTEXT_BUDGET) break;   // always keep the best film
    list.push(f);
    blocks.push(block);
    used += cost;
  }
  return { list, text: blocks.join('\n\n') };
}

try {
  const { rows, tEmbed, tSearch } = await retrieve();
  console.log(`\nRetrieved ${rows.length} relevant chunks (embed ${tEmbed} ms, search ${tSearch} ms):`);
  for (const r of rows) {
    const via = [r.vector_rank && `vector #${r.vector_rank}`, r.text_rank && `text #${r.text_rank}`].filter(Boolean).join(', ');
    console.log(`  dist ${r.distance.toFixed(3)}  ${r.title} (${r.release_year ?? 'n/a'}) part ${r.chunk_index + 1}  [${via}]`);
  }
  if (!rows.length) {
    // Nothing close enough: answer without spending LLM tokens.
    console.log('\nУ базі немає фільмів, що відповідають запиту. (LLM не викликалась: 0 токенів)');
    process.exit(0);
  }

  const { list, text } = buildContext(rows);
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `${text}\n\nQuestion: ${question}\nAnswer in ${answerLanguage(question)}.` },
  ];
  const estIn = messages.reduce((s, m) => s + estimateTokens(m.content) + 4, 0);
  console.log(`\nPrompt: ${list.length} film(s), ~${estIn} input tokens (+ up to ${MAX_ANSWER_TOKENS} output)`);
  if (opts['--show-prompt']) console.log(`\n----- prompt -----\n${messages.map((m) => `[${m.role}]\n${m.content}`).join('\n\n')}\n------------------`);
  if (opts['--dry-run']) process.exit(0);

  const t0 = Date.now();
  const { text: answer, usage, model } = await chat(messages, { maxTokens: MAX_ANSWER_TOKENS });
  console.log(`\n${answer}\n`);
  console.log('Sources:');
  list.forEach((f, i) => console.log(`  [${i + 1}] ${f.title} (${f.release_year ?? 'n/a'}) ${f.source_url}`));
  console.log(`\n${model} · ${usage?.prompt_tokens} in (estimated ${estIn}) / ${usage?.completion_tokens} out (${usage?.completion_tokens_details?.reasoning_tokens ?? 0} of them reasoning) tokens · ${Date.now() - t0} ms · embeddings: ${config.embeddingModel}`);
} catch (e) {
  console.error(e.psql ? `psql error:\n${e.message}` : e.message);
  process.exit(1);
}
