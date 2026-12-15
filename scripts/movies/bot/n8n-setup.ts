// Installs the movie bot workflow into n8n:
//   1. credential "movie-agent API key" (header X-Api-Key = MOVIE_AGENT_API_KEY from .env), created or updated;
//   2. finds the Telegram credential you created in the n8n UI (type "Telegram API");
//   3. imports n8n/workflows/movie-bot.json with those credentials, publishes it, restarts n8n so it goes live;
//   4. tells Telegram the webhook address and secret (TELEGRAM_BOT_TOKEN).
// Secrets travel to the container through stdin only: nothing is written to the repository or printed.
// Usage: npm run bot:n8n [-- --credential "<name of the Telegram credential>"]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { env, ROOT, requireEnv } from '../../lib/env.ts';
import { acceptsSecret, privateTriggerId, registerWebhook, trigger, WORKFLOW_FILE, workflow } from './webhook.ts';

const { values } = parseArgs({ options: { credential: { type: 'string' } } });

/** Runs an n8n CLI command in the n8n container; `input` (if any) is written to a temp file there first. */
function n8n(command: string, input?: string): string {
  const script = input === undefined
    ? `n8n ${command}`
    : `f=$(mktemp) && cat > "$f" && n8n ${command} --input="$f"; code=$?; rm -f "$f"; exit $code`;
  return execFileSync('docker', ['compose', 'exec', '-T', 'n8n', 'sh', '-c', script], {
    cwd: ROOT, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  });
}

// 1. API key credential (fixed id, so the workflow file can reference it).
n8n('import:credentials', JSON.stringify([{
  id: 'movieagentkey001', name: 'movie-agent API key', type: 'httpHeaderAuth',
  data: { name: 'X-Api-Key', value: requireEnv('MOVIE_AGENT_API_KEY', 'Run: npm run secrets') },
}]));
console.log('Credential "movie-agent API key": saved.');

// 2. The Telegram credential (created by you in the n8n UI with the BotFather token).
const exported = n8n('export:credentials --all --pretty');
const creds = JSON.parse(exported.slice(exported.indexOf('['))) as { id: string; name: string; type: string }[];
const telegram = creds.filter((c) => c.type === 'telegramApi' && (!values.credential || c.name === values.credential));
if (telegram.length !== 1) {
  const names = creds.filter((c) => c.type === 'telegramApi').map((c) => `"${c.name}"`).join(', ') || 'none';
  throw new Error(telegram.length
    ? `Several Telegram credentials (${names}): choose one with -- --credential "<name>"`
    : `No Telegram credential${values.credential ? ` named "${values.credential}"` : ''} in n8n (found: ${names}). ` +
      'Create it in n8n: Credentials → Add → "Telegram API" → paste the token from @BotFather.');
}
const tg = telegram[0]!;
console.log(`Telegram credential: "${tg.name}".`);

// 3. Workflow with the real credential, then publish and restart so the Telegram webhook is registered.
const source = readFileSync(WORKFLOW_FILE, 'utf8')
  .replaceAll(trigger.id, privateTriggerId())
  .replaceAll('__TELEGRAM_CREDENTIAL_ID__', tg.id)
  .replaceAll('__ADMIN_TELEGRAM_ID__', env.ADMIN_TELEGRAM_ID ?? '')
  .replaceAll('__TELEGRAM_CREDENTIAL_NAME__', tg.name.replace(/"/g, '\\"'));
n8n('import:workflow', source);
n8n(`publish:workflow --id=${workflow.id}`);
console.log('Workflow imported and published; restarting n8n…');
execFileSync('docker', ['compose', 'restart', 'n8n', 'n8n-worker'], { cwd: ROOT, stdio: 'ignore' });

// 4. After a restart n8n keeps serving the previous version for about half a minute: wait until it accepts the
// new secret (an empty update makes the bot do nothing), or Telegram's deliveries would be refused.
for (let i = 0; !(await acceptsSecret('http://localhost:5678')); i++) {
  if (i === 60) throw new Error('n8n did not activate the workflow in 2 minutes: docker compose logs n8n');
  await new Promise((r) => setTimeout(r, 2000));
}
const address = env.N8N_WEBHOOK_URL ?? '';
if (!address.startsWith('https://')) console.log('No public address yet: run npm run bot:tunnel.');
else if (await registerWebhook(address)) console.log('Telegram now delivers messages to this workflow.');
else console.log('TELEGRAM_BOT_TOKEN is not set: open "Movie bot" in n8n and press Unpublish, then Publish.');
console.log('Done. Write /start to your bot in Telegram.');
