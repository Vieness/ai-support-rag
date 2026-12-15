// Watches every service the bot depends on and tells the admin when one goes down and when it is back.
// It runs inside movie-agent, so it cannot report movie-agent itself (the n8n workflow does) or Docker being off.
import { readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { env } from '../../lib/env.ts';
import { db } from '../../lib/db.ts';
import { config } from '../lib/llm.ts';
import { sendToAdmin, telegramApi } from './alerts.ts';
import { log } from './log.ts';
import type { ProblemId } from './problems.ts';
import { texts } from './texts.ts';

export interface Check {
  id: ProblemId;
  run: () => Promise<void>;
  /** Run on every n-th round only (default: every round). */
  every?: number;
}
interface State { fails: number; since: number; alerted: boolean; detail: string }

/** Down = two failed rounds in a row, so a restart does not raise an alarm. */
const FAILS_TO_ALERT = 2;
const ROUND_MS = 60_000;
const TIMEOUT_MS = 10_000;

export function createMonitor(checks: Check[], send: (html: string) => Promise<boolean>, now = () => Date.now()) {
  const states = new Map<ProblemId, State>();
  let round = 0;
  return async function tick(): Promise<void> {
    const due = checks.filter((c) => round % (c.every ?? 1) === 0 || states.has(c.id)); // a failing one is checked every round
    round++;
    const recovered: { id: ProblemId; sec: number }[] = [];
    await Promise.all(due.map(async (c) => {
      const s = states.get(c.id);
      try {
        await c.run();
      } catch (e) {
        const detail = (e as Error).message;
        const next = s ?? { fails: 0, since: now(), alerted: false, detail };
        next.fails++;
        next.detail = detail;
        states.set(c.id, next);
        if (next.fails === FAILS_TO_ALERT) log('ERROR', 'monitor', `${c.id} is down: ${detail}`);
        return;
      }
      if (!s) return;
      states.delete(c.id);
      const sec = (now() - s.since) / 1000;
      if (s.fails >= FAILS_TO_ALERT) log('INFO', 'monitor', `${c.id} is back after ${Math.round(sec)} s`);
      if (s.alerted) recovered.push({ id: c.id, sec });
    }));
    const down = [...states].filter(([, s]) => s.fails >= FAILS_TO_ALERT && !s.alerted);
    // One message for everything: a stopped service usually takes others with it.
    if (down.length && await send(texts.servicesDown(down.map(([id, s]) => ({ id, detail: s.detail }))))) {
      for (const [, s] of down) s.alerted = true;
    }
    if (recovered.length) await send(texts.servicesUp(recovered));
  };
}

// ---------- the checks ----------

async function get(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    throw new Error(err.name === 'TimeoutError' ? 'no answer in 10 s' : (err.cause?.code ?? err.message));
  }
}

async function expectOk(url: string): Promise<Response> {
  const r = await get(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r;
}

/** Listing models costs no tokens. */
const groqModels = () =>
  get('https://api.groq.com/openai/v1/models', { headers: { authorization: `Bearer ${env.GROQ_API_KEY}` } });

/** webhookId of the trigger in n8n/workflows/movie-bot.json. */
const TRIGGER_URL = 'http://n8n:5678/webhook/5f1c7b52-8b3c-4f4c-9d2a-6a1e2b3c4d01/webhook';

/** Any reply to PING, even "login required", means Redis is serving. */
const pingRedis = () => new Promise<void>((resolve, reject) => {
  const socket = connect({ host: 'redis', port: 6379, timeout: TIMEOUT_MS });
  const fail = (message: string) => { socket.destroy(); reject(new Error(message)); };
  socket.on('connect', () => socket.write('PING\r\n'));
  socket.on('data', () => { socket.destroy(); resolve(); });
  socket.on('timeout', () => fail('no answer in 10 s'));
  socket.on('error', (e: NodeJS.ErrnoException) => fail(e.code ?? e.message));
});

/** scripts/backup.sh writes "ok …" or "FAILED …" to this file after every run. */
export function checkBackup(file: string, intervalSec: number, now = Date.now()): void {
  let status: string;
  let age: number;
  try {
    status = readFileSync(file, 'utf8').trim();
    age = (now - statSync(file).mtimeMs) / 1000;
  } catch {
    throw new Error('no backup has finished yet');
  }
  if (!status.startsWith('ok')) throw new Error(status);
  if (age > 2 * intervalSec) throw new Error(`the last backup is ${Math.round(age / 3600)} h old`);
}

interface WebhookInfo { url: string; pending_update_count: number; last_error_date?: number; last_error_message?: string }

export function serviceChecks(): Check[] {
  const checks: Check[] = [
    {
      id: 'ollama',
      run: async () => {
        const { models } = (await (await expectOk(`${config.ollamaUrl}/api/tags`)).json()) as { models: { name: string }[] };
        if (!models.some((m) => m.name.startsWith(config.embeddingModel))) {
          throw new Error(`no model: ollama pull ${config.embeddingModel}`);
        }
      },
    },
    { id: 'postgres', run: async () => { await db('support_app').query('SELECT 1'); } },
    { id: 'redis', run: pingRedis },
    { id: 'n8n', run: async () => { await expectOk('http://n8n:5678/healthz/readiness'); } },
    { id: 'n8n_worker', run: async () => { await expectOk('http://n8n-worker:5678/healthz/readiness'); } },
    {
      id: 'trigger',
      every: 5,
      run: async () => {
        // Without Telegram's secret header an active trigger answers 403, an inactive one 404.
        // No answer at all = n8n is down, which has its own check.
        const r = await get(TRIGGER_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined);
        if (r?.status === 404) throw new Error('the workflow is not active');
      },
    },
    {
      id: 'groq',
      every: 5,
      run: async () => {
        const r = await groqModels();
        if (r.status >= 500) throw new Error(`HTTP ${r.status}`);
      },
    },
    {
      id: 'groq_model',
      every: 5,
      run: async () => {
        const r = await groqModels().catch(() => undefined);
        if (!r?.ok) return; // Groq being down or refusing the key has its own check
        const { data } = (await r.json()) as { data: { id: string }[] };
        if (!data.some((m) => m.id === config.groqModel)) throw new Error(`${config.groqModel} is not in Groq's list`);
      },
    },
    {
      id: 'groq_key',
      every: 5,
      run: async () => {
        const r = await groqModels().catch(() => undefined);
        if (r?.status === 401 || r?.status === 403) throw new Error(`HTTP ${r.status}`);
      },
    },
  ];
  const logDir = env.BOT_LOG_DIR;
  if (logDir) {
    checks.push({
      id: 'backup', every: 5,
      run: async () => checkBackup(join(logDir, 'backup.status'), Number(env.BACKUP_INTERVAL_SECONDS) || 86_400),
    });
  }
  const domain = env.NGROK_DOMAIN;
  if (domain) {
    checks.push({ id: 'proxy', run: async () => { await get('http://webhook-proxy/'); } }); // 404 is its normal answer
    checks.push({
      id: 'tunnel', // ngrok's own local API: requests through the public address would use up the free quota
      run: async () => {
        const { tunnels } = (await (await expectOk('http://tunnel:4040/api/tunnels')).json()) as { tunnels: unknown[] };
        if (!tunnels.length) throw new Error('no active tunnel');
      },
    });
  }
  if (domain && env.TELEGRAM_BOT_TOKEN) {
    checks.push({
      id: 'telegram',
      every: 5,
      run: async () => {
        const w = await telegramApi<WebhookInfo>('getWebhookInfo');
        if (!w.url.includes(domain)) throw new Error(w.url ? 'Telegram has another webhook address' : 'Telegram has no webhook address');
        const recent = w.last_error_date && Date.now() / 1000 - w.last_error_date < 300;
        if (w.pending_update_count > 0 && recent) throw new Error(`${w.last_error_message}; ${w.pending_update_count} message(s) waiting`);
      },
    });
  }
  return checks;
}

export function startMonitor(): void {
  if (!env.TELEGRAM_BOT_TOKEN) log('WARN', 'monitor', 'TELEGRAM_BOT_TOKEN is not set: outages are logged, but not sent to Telegram');
  // Without a token there is nobody to tell: the log line is the alert.
  const tick = createMonitor(serviceChecks(), env.TELEGRAM_BOT_TOKEN ? sendToAdmin : async () => true);
  const loop = async (): Promise<void> => {
    await tick().catch((e: Error) => log('ERROR', 'monitor', e.message));
    setTimeout(() => void loop(), ROUND_MS).unref();
  };
  setTimeout(() => void loop(), ROUND_MS).unref(); // the rest of the stack may still be starting
}
