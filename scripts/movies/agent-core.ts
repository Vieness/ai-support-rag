// Movie agent: the LLM decides which tool to call and when to answer; this code runs the loop,
// executes tools, limits steps and tracks tokens.
//
// Tools:
//   search_movies  find films from a description (hybrid film-level search)
//   get_film       look up a named film and read the parts of its plot related to a focus
import { createHash } from 'node:crypto';
import { chat, config, estimateTokens, type ChatMessage, type ToolDefinition } from './lib/llm.ts';
import { answerLanguage } from './lib/language.ts';
import { namedFilm } from './lib/named-film.ts';
import { buildContext, filmText, findFilms, searchMovies, WHOLE_PLOT_CHARS, type Hit } from './lib/search.ts';

const MAX_TOOL_ROUNDS = 3;        // after this the model must answer with what it has
const SEARCH_BUDGET = 1100;       // tokens of plot text per search_movies result
const BUTTON_PLOT_CHARS = 6500;   // a question about a known film takes one call, so it can afford more of the plot (whole for 95%)
const MAX_ANSWER_TOKENS = 1200;   // includes hidden reasoning tokens
// The agent must judge whether excerpts really match; 'low' effort skimmed and guessed. Override: AGENT_REASONING_EFFORT.
const REASONING_EFFORT = process.env.AGENT_REASONING_EFFORT ?? 'medium';
const FINAL_NUDGE = 'Tool steps are used up. Answer now using ONLY the tool results above. '
  + 'If none of those films matches the question, say that no such film was found in the database.';

const TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'search_movies',
      description: 'Search the movie plot database by meaning. Use it when the user describes a story, characters, '
        + 'a setting or a theme and wants to find films. Returns the most relevant films with plot excerpts, '
        + 'or nothing when no film is close enough.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Short plot description in English (translate if the user wrote in another language). Include the distinctive details.' },
          year_from: { type: 'integer', description: 'Only films released in this year or later. Only when the user gives a date.' },
          year_to: { type: 'integer', description: 'Only films released in this year or earlier. Only when the user gives a date.' },
          genre: { type: 'string', description: 'Only films with this genre, e.g. "Comedy", "Science Fiction", "Animation". Only when the user asks for a genre.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_film',
      description: 'Look up a specific film by its title and read the parts of its plot about a focus '
        + '(e.g. "ending", "main villain", "how they meet"). Use it when the user names a film, '
        + 'or to check a film you suspect matches a description.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Film title as the user wrote it, in its original (usually English) form.' },
          year: { type: 'integer', description: 'Release year, if the user gave it (to tell remakes apart).' },
          focus: { type: 'string', description: 'What part of the plot is needed, in English. Omit to get the beginning.' },
        },
        required: ['title'],
      },
    },
  },
];

/** Changes whenever the prompt, tools, model or limits change: cached answers of an older agent stop matching. */
export const AGENT_VERSION = createHash('sha1')
  .update(JSON.stringify([systemPrompt('L'), TOOLS, config.groqModel, REASONING_EFFORT, MAX_TOOL_ROUNDS, SEARCH_BUDGET, WHOLE_PLOT_CHARS, BUTTON_PLOT_CHARS, filmPrompt('L')]))
  .digest('hex').slice(0, 12);

function systemPrompt(language: string): string {
  return `You answer questions about films using ONLY a movie plot database (Wikipedia plots; it has no films after 2012).
Rules:
- Always use a tool before answering. Never answer from your own memory, even for famous films.
- A named film -> get_film.
- A described story -> search_movies with a faithful English translation that keeps every distinctive detail
  (e.g. "liquid metal", "balloons"). If you can guess which film it is, ALSO call get_film for the guess in the same
  step, with focus = the described details. A guess counts only if the database text confirms those details.
- Never add year or genre filters unless the user explicitly gave a year or a genre.
- Before answering, check that the plot text really contains the key details of the question. A result that shares
  only the general theme is not a match. If a result clearly matches, answer right away. If nothing matches, try one
  rephrased search; at most ${MAX_TOOL_ROUNDS} tool steps.
- If no film matches, say that no such film was found in the database. Don't guess.
- Answer in ${language}, briefly. Write each film title exactly as in the results (in English) with its year,
  plus one sentence on why it matches.`;
}

/** Added only when there are earlier turns, so single questions (and their cached answers) are unaffected. */
const CONVERSATION_RULES = `
Conversation:
- Earlier turns are given. If the question refers to them ("it", "this film", "how does it end?"), it is about the film
  of the latest answer: call get_film with that title and year, with focus = what is asked now.
- If the question describes or names another film, ignore the earlier turns.
- If the user asks for another film than the one found, search again and do not repeat that film.
- The database has only title, year, genres and plot. If asked for anything else (director, actors, rating), say that
  the database does not have it.`;

// ---------- tools ----------

interface ToolOutcome { text: string; films: string[] }

function formatHits(hits: Hit[], budget: number): ToolOutcome {
  if (!hits.length) return { text: 'No films in the database match this closely enough.', films: [] };
  const { films, text } = buildContext(hits, budget);
  return { text, films: films.map((f) => f.title) };
}

type ToolArgs = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^\d{4}$/.test(v) ? Number(v) : undefined);

async function runTool(name: string, args: ToolArgs): Promise<ToolOutcome> {
  if (name === 'search_movies') {
    const query = str(args.query);
    if (!query) return { text: 'Error: query is required.', films: [] };
    const hits = await searchMovies({ query, yearFrom: int(args.year_from), yearTo: int(args.year_to), genre: str(args.genre) });
    return formatHits(hits, SEARCH_BUDGET);
  }
  if (name === 'get_film') {
    const title = str(args.title);
    if (!title) return { text: 'Error: title is required.', films: [] };
    // All films, also those that search_movies cannot find (their plots have no vectors).
    const matches = await findFilms(title, int(args.year));
    if (!matches.length) return { text: `No film titled "${title}" in the database.`, films: [] };
    // Letter similarity ignores signs: "Alien³" scores 1 for "Alien", so equal titles go first.
    const same = (m: { title: string }) => Number(m.title.toLowerCase() === title.toLowerCase());
    const exact = matches.filter((m) => m.similarity >= 1).sort((a, b) => same(b) - same(a));
    const film = exact[0] ?? matches[0]!;
    // A loose trigram match ("The Martian" -> "Martians Go Home") would mislead: list titles instead.
    // Among all 42,000 titles there is nearly always a near one ("The Martins"), so films outside the index need more.
    if (film.similarity < (film.indexed ? 0.6 : 0.75)) {
      return { text: `No film titled "${title}" in the database. Similar titles: ${matches.map((m) => `${m.title} (${m.release_year ?? 'n/a'})`).join(', ')}.`, films: [] };
    }
    const found = await filmText(film.film_id, str(args.focus) ?? null);
    if (!found) return { text: `No film titled "${title}" in the database.`, films: [] };
    const note = film.similarity < 1 ? `Closest title match for "${title}": ` : '';
    // Films with the same title (remakes): the best known one comes first, and asking "which?" would cost a whole call.
    const others = int(args.year) ? [] : exact.slice(1).filter((m) => same(m) === same(film)).map((m) => m.release_year ?? 'n/a');
    const remakes = others.length ? `\nOther films with this title: ${others.join(', ')}. Call get_film with the year only if the question is about one of them.` : '';
    return {
      text: `${note}${film.title} (${film.release_year ?? 'n/a'}), genres: ${film.genres.slice(0, 4).join(', ')}${remakes}\n${found.text}`,
      films: [film.title],
    };
  }
  return { text: `Error: unknown tool ${name}.`, films: [] };
}

// ---------- a question about a known film ----------

function filmPrompt(language: string): string {
  return `You answer a question about one film using ONLY the plot text given, never your own memory.
Rules:
- Answer in ${language}, in 2-4 sentences. Start with the film title exactly as given (in English) with its year, in bold.
- Include what matters most for the question. For an ending: the last events in the order they happen and what becomes of
  the main characters (if someone dies, say who); do not list the cast. For characters: who they are, one short phrase
  each, at most six.
- If the plot text does not contain the answer, say so. Do not invent details.
- No closing remarks.`;
}

/**
 * For the buttons under a film: which film it is is already known, so there is nothing to search for and one model
 * call is enough instead of two or three.
 */
export async function answerAboutFilm(filmId: number, question: string, focus: string, opts: Pick<AgentOptions, 'onStep'> = {}): Promise<AgentTrace> {
  const film = await filmText(filmId, focus, BUTTON_PLOT_CHARS, 5);
  if (!film) throw new Error(`no film ${filmId}`);
  opts.onStep?.({ kind: 'film', title: film.title });
  const history: ChatMessage[] = [
    { role: 'system', content: filmPrompt(answerLanguage(question)) },
    { role: 'user', content: `${film.title} (${film.release_year ?? 'n/a'})\nPlot: ${film.text}\n\nQuestion: ${question}` },
  ];
  const t0 = performance.now();
  const res = await chat(history, {
    reasoningEffort: REASONING_EFFORT, maxTokens: MAX_ANSWER_TOKENS, onRetry: (sec) => opts.onStep?.({ kind: 'wait', sec }),
  });
  return {
    answer: plainSpaces(res.message.content ?? '').trim(),
    steps: 1,
    toolCalls: [{ name: 'film_text', args: { film_id: filmId, focus }, ms: Math.round(performance.now() - t0), resultTokens: estimateTokens(film.text), films: [film.title] }],
    usage: {
      input: res.usage.prompt_tokens, output: res.usage.completion_tokens,
      reasoning: res.usage.completion_tokens_details?.reasoning_tokens ?? 0,
    },
    citedFilms: [film.title],
    history: [...history, res.message],
  };
}

// ---------- loop ----------

function finalMessages(question: string, history: ChatMessage[], system: string, earlier: ChatMessage[]): ChatMessage[] {
  const results = history
    .filter((m) => m.role === 'tool')
    .map((m, i) => `--- result ${i + 1} ---\n${m.content}`)
    .join('\n\n');
  return [
    { role: 'system', content: system },
    ...earlier,
    { role: 'user', content: `${question}\n\nDatabase results:\n${results}\n\n${FINAL_NUDGE}` },
  ];
}

/** The model likes typographic spaces and hyphens ("Jurassic\u202fPark"): with them a title does not match its film. */
export const plainSpaces = (s: string) => s
  .replace(/[\u00a0\u2000-\u200a\u202f]/g, ' ').replace(/[\u2010\u2011]/g, '-').replace(/[\u00ad\u200b\u2060]/g, '');

export interface AgentTrace {
  answer: string;
  steps: number;
  toolCalls: { name: string; args: ToolArgs; ms: number; resultTokens: number; films: string[] }[];
  usage: { input: number; output: number; reasoning: number };
  /** Films from tool results that the answer mentions. */
  citedFilms: string[];
  history: ChatMessage[];
}

/** What the agent is doing, for showing to the user. */
export type AgentStep = { kind: 'start' | 'search' | 'check' } | { kind: 'film'; title: string } | { kind: 'wait'; sec: number };

export interface AgentOptions {
  onStep?: (step: AgentStep) => void;
  /** Previous turns of the conversation (system message excluded). */
  history?: ChatMessage[];
  quiet?: boolean;
  log?: (line: string) => void;
}

export async function runAgent(question: string, opts: AgentOptions = {}): Promise<AgentTrace> {
  const log = opts.quiet ? () => {} : (opts.log ?? ((l: string) => console.log(l)));
  const history: ChatMessage[] = [...(opts.history ?? []), { role: 'user', content: question }];
  const trace: AgentTrace = { answer: '', steps: 0, toolCalls: [], usage: { input: 0, output: 0, reasoning: 0 }, citedFilms: [], history };
  const seenFilms = new Set<string>();
  const step = opts.onStep ?? (() => {});
  const system = systemPrompt(answerLanguage(question)) + (opts.history?.length ? CONVERSATION_RULES : '');
  const earlier = (opts.history ?? []).filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content && !m.tool_calls));

  const useTool = async (id: string, name: string, args: ToolArgs): Promise<void> => {
    const title = name === 'get_film' ? str(args.title) : undefined;
    step(title ? { kind: 'film', title } : { kind: 'search' });
    const t0 = performance.now();
    const out = await runTool(name, args);
    const ms = Math.round(performance.now() - t0);
    out.films.forEach((f) => seenFilms.add(f));
    const resultTokens = estimateTokens(out.text);
    trace.toolCalls.push({ name, args, ms, resultTokens, films: out.films });
    log(`  → ${name}(${JSON.stringify(args)})  ${ms} ms, ~${resultTokens} tokens: ${out.films.join(' | ') || 'nothing'}`);
    history.push({ role: 'tool', tool_call_id: id, content: out.text });
  };

  // The question names a film we have: make the obvious first call ourselves. The model can still use its tools.
  const named = await namedFilm(question);
  if (named) {
    const id = 'call_named_film';
    history.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'get_film', arguments: JSON.stringify(named) } }] });
    await useTool(id, 'get_film', { ...named });
  }

  for (let round = named ? 1 : 0; ; round++) {
    const mustAnswer = round >= MAX_TOOL_ROUNDS;
    step({ kind: round === 0 ? 'start' : 'check' });
    // Out of rounds: Groq rejects a reply that is a tool call (HTTP 400) even with tool_choice 'none', and the model
    // keeps imitating the tool calls it sees. So the final step gets the tool results as plain text, no tool structure.
    const messages: ChatMessage[] = mustAnswer
      ? finalMessages(question, history, system, earlier)
      : [{ role: 'system', content: system }, ...history];
    const opts = {
      // First turn: a tool is required (no answers from memory).
      ...(!mustAnswer && { tools: TOOLS, toolChoice: round === 0 ? 'required' as const : 'auto' as const }),
      reasoningEffort: REASONING_EFFORT,
      maxTokens: MAX_ANSWER_TOKENS,
      onRetry: (s: number) => {
        log(`  … rate limit, waiting ${s}s`);
        step({ kind: 'wait', sec: s });
      },
    };
    let res;
    try {
      res = await chat(messages, opts);
    } catch (e) {
      // Final step: the model sometimes still emits a tool call, which Groq rejects (tool_use_failed).
      // Retry once with a plain-text demand; that has always been enough.
      if (!/tool_use_failed/.test(String(e))) throw e;
      if (mustAnswer) {
        log('  … model tried to call a tool on the final step, retrying');
        res = await chat([...messages, { role: 'user', content: 'Reply with plain text only: no tool calls are possible now.' }], opts);
      } else if (round === 0) {
        // The opposite: a tool is required, but there is nothing to look up ("who directed it?", "thanks").
        log('  … model answered without a tool, retrying with tools optional');
        res = await chat(messages, { ...opts, toolChoice: 'auto' });
      } else throw e;
    }
    trace.steps++;
    trace.usage.input += res.usage.prompt_tokens;
    trace.usage.output += res.usage.completion_tokens;
    trace.usage.reasoning += res.usage.completion_tokens_details?.reasoning_tokens ?? 0;
    history.push(res.message);

    const calls = res.message.tool_calls ?? [];
    if (!calls.length) {
      trace.answer = plainSpaces(res.message.content ?? '').trim();
      break;
    }
    for (const call of calls) {
      let args: ToolArgs = {};
      try {
        args = JSON.parse(call.function.arguments || '{}') as ToolArgs;
      } catch {
        args = {};
      }
      await useTool(call.id, call.function.name, args);
    }
  }

  const lower = trace.answer.toLowerCase();
  trace.citedFilms = [...seenFilms].filter((t) => lower.includes(plainSpaces(t).toLowerCase()));
  return trace;
}
