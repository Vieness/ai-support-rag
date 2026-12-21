// Model access: embeddings from local Ollama, chat (with tool calling) from Groq's OpenAI-compatible API.
import { env, requireEnv } from '../../lib/env.ts';

export const config = {
  // .env points containers at host.docker.internal; on the host itself that name may not resolve.
  ollamaUrl: env.RUNNING_IN_DOCKER
    ? (env.OLLAMA_BASE_URL ?? 'http://host.docker.internal:11434')
    : (env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace('host.docker.internal', 'localhost'),
  embeddingModel: env.EMBEDDING_MODEL ?? 'bge-m3',
  embeddingDim: Number(env.EMBEDDING_DIM ?? 1024),
  groqModel: env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
  // gpt-oss / qwen3 are reasoning models: hidden reasoning is billed as output tokens. 'low' keeps it small.
  groqReasoningEffort: env.GROQ_REASONING_EFFORT ?? 'low',
} as const;

// ---------- embeddings ----------

/** The default timeout fits a large indexing batch; a hung Ollama must not hang the caller for ever. */
export async function embed(texts: string[], timeoutMs = 300_000): Promise<number[][]> {
  let res: Response;
  try {
    res = await fetch(`${config.ollamaUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.embeddingModel, input: texts }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if ((e as Error).name === 'TimeoutError') throw new Error(`Ollama did not answer in ${timeoutMs / 1000} s`);
    const code = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
    throw new Error(`Ollama is not reachable at ${config.ollamaUrl} (${code}). Start it: ollama serve`);
  }
  if (!res.ok) throw new Error(`Ollama embed failed: ${res.status} ${await res.text()}`);
  const { embeddings } = (await res.json()) as { embeddings: number[][] };
  if (embeddings[0]?.length !== config.embeddingDim) {
    throw new Error(`Expected ${config.embeddingDim}-dim embeddings, got ${embeddings[0]?.length}`);
  }
  return embeddings;
}

export async function embedOne(text: string): Promise<number[]> {
  const [v] = await embed([text], 30_000); // loading the model after a restart takes several seconds
  if (!v) throw new Error('Ollama returned no embedding');
  return v;
}

/** pgvector text form '[0.1,0.2,...]', passed as a query parameter and cast with ::vector. */
export const toVectorLiteral = (v: number[]): string => `[${v.map((x) => +x.toFixed(6)).join(',')}]`;

// ---------- chat ----------

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  completion_tokens_details?: { reasoning_tokens?: number };
}

export interface ChatResult {
  message: { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] };
  usage: Usage;
  model: string;
  finishReason: string;
}

export interface ChatOptions {
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none' | 'required';
  /** Overrides GROQ_REASONING_EFFORT for this call. */
  reasoningEffort?: string;
  maxTokens?: number;
  temperature?: number;
  /** Called while waiting out a rate limit. */
  onRetry?: (waitSeconds: number) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Groq asks to wait longer than is worth waiting: its daily token/request limit, not the per-minute one. */
export class RateLimitError extends Error {
  readonly retryAfterSec: number;
  /** Which daily limit: the free tier counts requests as well as tokens. */
  readonly limit: 'requests' | 'tokens';
  constructor(retryAfterSec: number, detail: string) {
    super(`Groq rate limit: retry in ${retryAfterSec}s. ${detail}`);
    this.retryAfterSec = retryAfterSec;
    this.limit = /requests per day|\(RPD\)/i.test(detail) ? 'requests' : 'tokens';
  }
}

export interface RequestQuota { left: number; limit: number }
let quota: RequestQuota | undefined;
/** Requests to the model left for the day, as Groq reported with its last answer. Unknown until the first one. */
export const requestQuota = (): RequestQuota | undefined => quota;

/** Groq's "requests" headers are per day (its "tokens" headers are per minute). */
function readQuota(headers: Headers): void {
  const limit = Number(headers.get('x-ratelimit-limit-requests'));
  const left = headers.get('x-ratelimit-remaining-requests');
  if (limit > 0 && left !== null && Number.isFinite(Number(left))) quota = { left: Number(left), limit };
}

const MAX_WAIT_SEC = 60;
const REQUEST_TIMEOUT_MS = 60_000;

/** Seconds Groq asks to wait: the retry-after header, or "try again in 7m12.5s" in the error text. */
export function parseRetryAfter(header: string | null, body: string): number | undefined {
  const fromHeader = Number(header);
  if (header && Number.isFinite(fromHeader) && fromHeader > 0) return Math.ceil(fromHeader);
  const m = body.match(/try again in\s+(?:(\d+)h)?\s*(?:(\d+)m(?!s))?\s*(?:([\d.]+)(ms|s))?/i);
  if (!m || !(m[1] || m[2] || m[3])) return undefined;
  const sec = m[4] === 'ms' ? Number(m[3] ?? 0) / 1000 : Number(m[3] ?? 0);
  return Math.max(1, Math.ceil(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + sec));
}

export async function chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResult> {
  const key = requireEnv('GROQ_API_KEY', 'Get a free key at console.groq.com');
  const body = JSON.stringify({
    model: config.groqModel,
    messages,
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 700,
    ...(opts.tools && { tools: opts.tools, tool_choice: opts.toolChoice ?? 'auto' }),
    ...((opts.reasoningEffort ?? config.groqReasoningEffort) && { reasoning_effort: opts.reasoningEffort ?? config.groqReasoningEffort }),
  });
  const request = () => fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).then((r) => { readQuota(r.headers); return r; }).catch((e: Error & { cause?: { code?: string } }) => {
    if (e.name === 'TimeoutError') throw new Error(`Groq did not answer in ${REQUEST_TIMEOUT_MS / 1000} s`);
    throw new Error(`Groq is not reachable (${e.cause?.code ?? e.message})`);
  });

  let res = await request();
  // Free tier has a tokens-per-minute limit: wait as long as Groq says, then retry.
  // A longer wait means the daily limit: give up at once and say until when (RateLimitError).
  for (let attempt = 1; (res.status === 429 || res.status >= 500) && attempt <= 5; attempt++) {
    let wait = 2 * attempt;
    if (res.status === 429) {
      const text = await res.text();
      const asked = parseRetryAfter(res.headers.get('retry-after'), text);
      if ((asked ?? 0) > MAX_WAIT_SEC || /per day|\(TPD\)|\(RPD\)/i.test(text)) {
        throw new RateLimitError(asked ?? 3600, text.slice(0, 300));
      }
      wait = asked ?? wait;
    }
    (opts.onRetry ?? ((s) => console.error(`Groq ${res.status}, retrying in ${s}s...`)))(wait);
    await sleep(wait * 1000);
    res = await request();
  }
  if (res.status === 429) {
    const text = await res.text();
    throw new RateLimitError(parseRetryAfter(res.headers.get('retry-after'), text) ?? MAX_WAIT_SEC, text.slice(0, 300));
  }
  if (!res.ok) {
    const text = await res.text();
    const hint = res.status === 404 ? ` (model "${config.groqModel}" may be retired; set GROQ_MODEL in .env)` : '';
    throw new Error(`Groq ${res.status}${hint}: ${text.slice(0, 400)}`);
  }
  const data = (await res.json()) as {
    choices: { message: ChatResult['message']; finish_reason: string }[];
    usage: Usage;
    model: string;
  };
  const choice = data.choices[0];
  if (!choice) throw new Error('Groq returned no choices');
  // Keep only fields that are valid when the message is sent back in the history.
  const { content, tool_calls } = choice.message;
  return {
    message: { role: 'assistant', content: content ?? null, ...(tool_calls?.length && { tool_calls }) },
    usage: data.usage,
    model: data.model,
    finishReason: choice.finish_reason,
  };
}

/** Rough token estimate for Llama/GPT-style tokenizers: ~4 chars/token English, ~2.5 Cyrillic. */
export function estimateTokens(s: string): number {
  const nonAscii = (s.match(/[^\x00-\x7F]/g) ?? []).length;
  return Math.ceil((s.length - nonAscii) / 4 + nonAscii / 2.5);
}
