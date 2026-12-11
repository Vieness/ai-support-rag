// Shared helpers for the movie RAG scripts: config from .env, Ollama embeddings, Groq chat.
// No npm packages: Node's fetch + psql through docker compose (scripts/lib/psql.mjs).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../lib/psql.mjs';

// Minimal .env reader; real environment variables win.
function loadEnv() {
  const file = join(ROOT, '.env');
  const env = {};
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return { ...env, ...process.env };
}
const env = loadEnv();

export const config = {
  // .env points containers at host.docker.internal; these scripts run on the host itself.
  ollamaUrl: (env.OLLAMA_BASE_URL || 'http://localhost:11434').replace('host.docker.internal', 'localhost'),
  embeddingModel: env.EMBEDDING_MODEL || 'bge-m3',
  embeddingDim: Number(env.EMBEDDING_DIM || 1024),
  groqKey: env.GROQ_API_KEY || '',
  groqModel: env.GROQ_MODEL || 'openai/gpt-oss-120b',
  // gpt-oss / qwen3 are reasoning models: hidden reasoning is billed as output tokens. 'low' keeps it small.
  groqReasoningEffort: env.GROQ_REASONING_EFFORT || 'low',
};

// Embeds many texts in one request. Returns arrays of floats, same order as input.
export async function embed(texts) {
  const res = await fetch(`${config.ollamaUrl}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.embeddingModel, input: texts }),
  }).catch((e) => {
    throw new Error(`Ollama is not reachable at ${config.ollamaUrl} (${e.cause?.code || e.message}). Start it: ollama serve`);
  });
  if (!res.ok) throw new Error(`Ollama embed failed: ${res.status} ${await res.text()}`);
  const { embeddings } = await res.json();
  if (embeddings?.[0]?.length !== config.embeddingDim) {
    throw new Error(`Expected ${config.embeddingDim}-dim embeddings, got ${embeddings?.[0]?.length}`);
  }
  return embeddings;
}

// pgvector text literal: '[0.1,0.2,...]'
export const toVector = (arr) => `'[${arr.map((x) => +x.toFixed(6)).join(',')}]'::vector`;

// SQL string literal
export const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
export const qArr = (arr) => `ARRAY[${arr.map(q).join(',')}]::text[]`;

// OpenAI-compatible chat completion on Groq.
export async function chat(messages, { temperature = 0.2, maxTokens = 700 } = {}) {
  if (!config.groqKey) {
    throw new Error('GROQ_API_KEY is not set. Add GROQ_API_KEY=... to .env (get a free key at console.groq.com).');
  }
  const request = () => fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.groqKey}` },
    body: JSON.stringify({ model: config.groqModel, messages, temperature, max_tokens: maxTokens,
      ...(config.groqReasoningEffort && { reasoning_effort: config.groqReasoningEffort }) }),
  });
  let res = await request();
  // Free tier has a tokens-per-minute limit: wait as long as Groq says, then retry (max 3 times).
  for (let attempt = 1; res.status === 429 && attempt <= 3; attempt++) {
    const wait = Math.min(Number(res.headers.get('retry-after')) || 5, 60);
    console.error(`Groq rate limit (tokens per minute), retrying in ${wait}s...`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    res = await request();
  }
  if (!res.ok) {
    const body = await res.text();
    const hint = res.status === 404 ? ` (model "${config.groqModel}" may be retired; set GROQ_MODEL in .env)` : '';
    throw new Error(`Groq ${res.status}${hint}: ${body.slice(0, 400)}`);
  }
  const data = await res.json();
  return { text: data.choices[0].message.content, usage: data.usage, model: data.model };
}
