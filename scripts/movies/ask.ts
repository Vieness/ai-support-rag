// One-shot RAG (no agent): retrieve -> build prompt -> Groq answers with citations.
//
//   node scripts/movies/ask.ts "фільм, де злодії крадуть ідеї через сни"
//   node scripts/movies/ask.ts "heist movies with a twist ending" --year-from 1990 --year-to 2010
//   node scripts/movies/ask.ts "space horror" --genre "science fiction" --k 8
//   node scripts/movies/ask.ts "..." --dry-run        retrieval + prompt + token estimate, no LLM call
//   node scripts/movies/ask.ts "..." --show-prompt    also print the full prompt
import { parseArgs } from 'node:util';
import { closeDb, describeDbError } from '../lib/db.ts';
import { chat, config, estimateTokens, type ChatMessage } from './lib/llm.ts';
import { buildContext, searchMovies } from './lib/search.ts';
import { answerLanguage } from './lib/language.ts';

const MAX_ANSWER_TOKENS = 350;

const SYSTEM = `Answer only from the numbered plot excerpts; never use outside knowledge.
Name the film(s) that answer the question, each with a one-sentence reason, and cite as [1], [2].
If the excerpts don't answer it, say the film is not in the database. Keep film titles as given.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    k: { type: 'string' },
    'year-from': { type: 'string' },
    'year-to': { type: 'string' },
    genre: { type: 'string' },
    'dry-run': { type: 'boolean' },
    'show-prompt': { type: 'boolean' },
  },
});
const question = positionals.join(' ').trim();
const num = (v: string | undefined) => (v === undefined ? null : Number(v));

async function main(): Promise<void> {
  if (!question) {
    console.log('Usage: node scripts/movies/ask.ts "<question>" [--k 6] [--year-from Y] [--year-to Y] [--genre G] [--dry-run] [--show-prompt]');
    process.exitCode = 1;
    return;
  }
  const t0 = Date.now();
  const hits = await searchMovies({
    query: question, k: num(values.k) ?? undefined,
    yearFrom: num(values['year-from']), yearTo: num(values['year-to']), genre: values.genre ?? null,
  });
  console.log(`\nRetrieved ${hits.length} relevant chunks in ${Date.now() - t0} ms:`);
  for (const h of hits) {
    const via = [h.vector_rank && `vector #${h.vector_rank}`, h.text_rank && `text #${h.text_rank}`].filter(Boolean).join(', ');
    console.log(`  dist ${h.distance.toFixed(3)}  ${h.title} (${h.release_year ?? 'n/a'}) part ${h.chunk_index + 1}  [${via}]`);
  }
  if (!hits.length) {
    // Nothing close enough: answer without spending LLM tokens.
    console.log('\nУ базі немає фільмів, що відповідають запиту. (LLM не викликалась: 0 токенів)');
    return;
  }

  const { films, text } = buildContext(hits);
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `${text}\n\nQuestion: ${question}\nAnswer in ${answerLanguage(question)}.` },
  ];
  const estIn = messages.reduce((s, m) => s + estimateTokens(m.content ?? '') + 4, 0);
  console.log(`\nPrompt: ${films.length} film(s), ~${estIn} input tokens (+ up to ${MAX_ANSWER_TOKENS} output)`);
  if (values['show-prompt']) {
    console.log(`\n----- prompt -----\n${messages.map((m) => `[${m.role}]\n${m.content}`).join('\n\n')}\n------------------`);
  }
  if (values['dry-run']) return;

  const t1 = Date.now();
  const { message, usage, model } = await chat(messages, { maxTokens: MAX_ANSWER_TOKENS });
  console.log(`\n${message.content}\n`);
  console.log('Sources:');
  for (const f of films) console.log(`  [${f.n}] ${f.title} (${f.release_year ?? 'n/a'}) ${f.source_url}`);
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  console.log(`\n${model} · ${usage.prompt_tokens} in (estimated ${estIn}) / ${usage.completion_tokens} out ` +
    `(${reasoning} reasoning) tokens · ${Date.now() - t1} ms · embeddings: ${config.embeddingModel}`);
}

try {
  await main();
} catch (e) {
  console.error(describeDbError(e));
  process.exitCode = 1;
} finally {
  await closeDb();
}
