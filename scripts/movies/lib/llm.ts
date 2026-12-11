// Model access: embeddings from local Ollama, chat (with tool calling) from Groq's OpenAI-compatible API.
import { env, requireEnv } from '../../lib/env.ts';

export const config = {
  // .env points containers at host.docker.internal; these scripts run on the host itself.
  ollamaUrl: (env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace('host.docker.internal', 'localhost'),
  embeddingModel: env.EMBEDDING_MODEL ?? 'bge-m3',
  embeddingDim: Number(env.EMBEDDING_DIM ?? 1024),
  groqModel: env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
  // gpt-oss / qwen3 are reasoning models: hidden reasoning is billed as output tokens. 'low' keeps it small.
  groqReasoningEffort: env.GROQ_REASONING_EFFORT ?? 'low',
} as const;

// ---------- embeddings ----------

export async function embed(texts: string[]): Promise<number[][]> {
  let res: Response;
  try {
    res = await fetch(`${config.ollamaUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.embeddingModel, input: texts }),
    });
  } catch (e) {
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
  const [v] = await embed([text]);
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
  });

  let res = await request();
  // Free tier has a tokens-per-minute limit: wait as long as Groq says, then retry.
  for (let attempt = 1; (res.status === 429 || res.status >= 500) && attempt <= 5; attempt++) {
    const wait = Math.min(Number(res.headers.get('retry-after')) || 2 * attempt, 60);
    (opts.onRetry ?? ((s) => console.error(`Groq ${res.status}, retrying in ${s}s...`)))(wait);
    await sleep(wait * 1000);
    res = await request();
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
