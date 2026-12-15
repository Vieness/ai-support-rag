// Checks every link a Telegram message passes, in order, and says what is broken and how to fix it.
//   Telegram -> ngrok -> webhook-proxy -> n8n -> movie-agent -> Ollama / Postgres / Groq
// Read-only. Usage: npm run bot:doctor
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { env, ROOT } from '../../lib/env.ts';
import { maskSecrets, recentProblems } from './log.ts';
import { checkBackup } from './monitor.ts';
import { trigger, workflow } from './webhook.ts';

let problems = 0;
const ok = (what: string) => console.log(`✅ ${what}`);
const bad = (what: string, fix: string) => { problems++; console.log(`❌ ${what}\n   → ${fix}`); };

const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '--profile', 'tunnel', ...args], {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
  });
const sql = (database: string, query: string): string[][] =>
  compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', database, '-AtF', '\t', '-c', query)
    .split(/\r?\n/).filter(Boolean).map((l) => l.split('\t'));
const get = (url: string, init: RequestInit = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });

async function check(what: string, fix: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const err = e as Error & { cause?: { code?: string }; code?: string };
    const timedOut = err.code === 'ETIMEDOUT' || err.name === 'TimeoutError';
    bad(`${what}: ${timedOut ? 'no answer (timeout)' : maskSecrets(err.cause?.code ?? err.message).split('\n')[0]}`, fix);
  }
}

console.log('Services');
const SERVICES = ['postgres', 'redis', 'n8n', 'n8n-worker', 'movie-agent', 'webhook-proxy', 'tunnel', 'backup'];
await check('Docker', 'start Docker Desktop; if it hangs: docker desktop restart', () => {
  const state = new Map(compose('ps', '-a', '--format', '{{.Service}}\t{{.State}}\t{{.Health}}')
    .split(/\r?\n/).filter(Boolean).map((l) => { const [s = '', st = '', h = ''] = l.split('\t'); return [s, { st, h }] as const; }));
  const down = SERVICES.filter((s) => state.get(s)?.st !== 'running' || state.get(s)?.h === 'unhealthy');
  if (down.length) bad(`Not running or unhealthy: ${down.join(', ')}`, `docker compose --profile tunnel up -d; docker compose logs ${down[0]}`);
  else ok(`Docker: ${SERVICES.join(', ')}`);
});

await check('Ollama', 'start Ollama (Start menu → Ollama)', async () => {
  const model = env.EMBEDDING_MODEL || 'bge-m3';
  const { models } = await (await get('http://localhost:11434/api/tags')).json() as { models: { name: string }[] };
  if (models.some((m) => m.name.startsWith(model))) ok(`Ollama: ${model}`);
  else bad(`Ollama runs, but has no model ${model}`, `ollama pull ${model}`);
});

await check('movie-agent', 'docker compose up -d movie-agent; docker compose logs movie-agent', () => {
  const script = "fetch('http://127.0.0.1:8787/health').then(r=>r.json()).then(j=>console.log(JSON.stringify(j)))";
  const health = JSON.parse(compose('exec', '-T', 'movie-agent', 'node', '-e', script)) as { ok: boolean; admin: boolean };
  if (!health.ok) bad('movie-agent cannot reach the database', 'docker compose logs movie-agent');
  else if (!health.admin) bad('ADMIN_TELEGRAM_ID is not set', 'put your id into .env, then docker compose up -d movie-agent');
  else ok('movie-agent: healthy, admin set');
});

console.log('\nPublic address');
const url = `https://${(env.NGROK_DOMAIN ?? '').replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
await check('ngrok', 'npm run bot:tunnel', async () => {
  if (!env.NGROK_DOMAIN) return bad('NGROK_DOMAIN is not set in .env', 'see README, "Telegram bot"');
  if (env.N8N_WEBHOOK_URL !== `${url}/`) bad('N8N_WEBHOOK_URL in .env is not the ngrok address', 'npm run bot:tunnel');
  // Without Telegram's secret header an active trigger answers 403, an inactive one 404.
  const r = await get(`${url}/webhook/${trigger.webhookId}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const ngrokError = r.headers.get('ngrok-error-code');
  if (ngrokError === 'ERR_NGROK_8012') bad('ngrok works, but webhook-proxy does not answer it', 'docker compose --profile tunnel up -d webhook-proxy');
  else if (ngrokError) bad(`ngrok is offline (${ngrokError})`, 'npm run bot:tunnel; docker compose logs tunnel');
  else if (r.status === 403) ok(`${url} → n8n, Telegram trigger is active`);
  else if (r.status === 404) bad('The bot workflow is not active in n8n', 'npm run bot:n8n');
  else bad(`Unexpected answer ${r.status} from the webhook`, 'docker compose logs webhook-proxy n8n');
});

// ---------- history: what failed last ----------

/** n8n stores run data "flatted": a JSON array whose string values are indexes into it. */
function n8nError(data: string): string {
  const all = JSON.parse(data) as unknown[];
  const at = (o: unknown, key: string): unknown => {
    const v = (o as Record<string, unknown> | undefined)?.[key];
    return typeof v === 'string' ? all[Number(v)] : v;
  };
  const result = at(all[0], 'resultData');
  return `node "${at(result, 'lastNodeExecuted') ?? '?'}": ${at(at(result, 'error'), 'message') ?? 'unknown error'}`;
}

console.log('\nLast messages (n8n)');
await check('n8n history', 'docker compose logs postgres', () => {
  const rows = sql('n8n', `SELECT to_char(e."startedAt", 'DD.MM HH24:MI'), e.status, CASE WHEN e.status = 'success' THEN '' ELSE
      encode(convert_to(d.data, 'UTF8'), 'hex') END
    FROM execution_entity e LEFT JOIN execution_data d ON d."executionId" = e.id
    WHERE e."workflowId" = '${workflow.id}' ORDER BY e.id DESC LIMIT 5`);
  if (!rows.length) console.log('   none: Telegram has not delivered anything yet');
  for (const [when, status, hex] of rows) {
    let detail = '';
    if (hex) try { detail = ` · ${maskSecrets(n8nError(Buffer.from(hex, 'hex').toString('utf8')))}`; } catch { detail = ' · see Executions in n8n'; }
    console.log(`   ${when} ${status}${detail}`);
  }
});

await check('Backups', 'docker compose logs backup', () => {
  checkBackup(join(ROOT, 'logs', 'backup.status'), Number(env.BACKUP_INTERVAL_SECONDS) || 86_400);
  ok('Backups: fresh');
});

console.log('\nLast problems (logs/)');
const lines = recentProblems(5, join(ROOT, 'logs'));
console.log(lines.length ? lines.map((l) => `   ${l}`).join('\n') : '   none');
await check('Groq limit', 'docker compose logs postgres', () => {
  const [blocked] = sql('support', `SELECT to_char(value::timestamptz, 'DD.MM HH24:MI') FROM movies.bot_state
    WHERE key = 'groq_blocked_until' AND value::timestamptz > now()`);
  if (blocked) console.log(`   Groq limit reached, available again ${blocked[0]}`);
});

console.log(problems ? `\n${problems} problem(s) found.` : '\nAll links work.');
process.exitCode = problems ? 1 : 0;
