// Starts the public entry for Telegram webhooks and points n8n at it:
//   1. docker compose --profile tunnel up: webhook proxy (Caddy, only /webhook/*) + ngrok on a fixed domain
//   2. writes https://<NGROK_DOMAIN>/ to N8N_WEBHOOK_URL in .env and recreates n8n if it changed
//   3. checks the proxy: the editor must not be reachable from the internet
//   4. tells Telegram the address (TELEGRAM_BOT_TOKEN)
// The domain never changes, so restarts of Docker, n8n or the tunnel need nothing else.
// Usage: npm run bot:tunnel
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireEnv, ROOT } from '../../lib/env.ts';
import { registerWebhook } from './webhook.ts';

const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const hint = 'Get it at dashboard.ngrok.com (Your Authtoken / Domains) and put it in .env.';
requireEnv('NGROK_AUTHTOKEN', hint);
const domain = requireEnv('NGROK_DOMAIN', hint)
  .replace(/^https?:\/\//, '')
  .replace(/\/+$/, '');
const url = `https://${domain}`;

console.log(`Starting webhook proxy and ngrok tunnel on ${url} …`);
compose('--profile', 'tunnel', 'up', '-d', 'webhook-proxy', 'tunnel');

const envFile = join(ROOT, '.env');
const before = readFileSync(envFile, 'utf8');
const eol = before.includes('\r\n') ? '\r\n' : '\n';
const line = `N8N_WEBHOOK_URL=${url}/`;
const after = /^N8N_WEBHOOK_URL=.*$/m.test(before)
  ? before.replace(/^N8N_WEBHOOK_URL=.*$/m, line)
  : `${before.trimEnd()}${eol}${line}${eol}`;
const changed = after !== before;
if (changed) {
  writeFileSync(envFile, after);
  console.log('N8N_WEBHOOK_URL updated in .env; recreating n8n…');
  compose('up', '-d', 'n8n', 'n8n-worker');
} else {
  console.log('N8N_WEBHOOK_URL already points at this domain.');
}

// The tunnel needs a few seconds before it serves; then only /webhook/* may pass.
let checked = false;
for (let i = 0; i < 20 && !checked; i++) {
  try {
    const editor = await fetch(`${url}/home/workflows`, { redirect: 'manual' });
    const rest = await fetch(`${url}/rest/settings`, { redirect: 'manual' });
    // ngrok itself answers 404 while the tunnel is offline (ngrok-error-code header): that is not our proxy.
    const offline = editor.headers.has('ngrok-error-code') || rest.headers.has('ngrok-error-code');
    if (!offline && editor.status === 404 && rest.status === 404) {
      console.log('Proxy check: editor and REST API are not reachable from the internet (404). OK');
      checked = true;
    } else if (editor.status === 200 || editor.status === 401 || rest.status === 200) {
      throw new Error(`The editor answered ${editor.status} through the tunnel: check docker/webhook-proxy/Caddyfile`);
    }
  } catch (e) {
    if ((e as Error).message.startsWith('The editor')) throw e;
  }
  if (!checked) await sleep(3000);
}
if (!checked) throw new Error(`${url} did not answer in 60 s: docker compose logs tunnel`);

if (await registerWebhook(url)) {
  console.log('Telegram delivers messages to this address.');
} else if (changed) {
  console.log(
    'The address is new for Telegram: set TELEGRAM_BOT_TOKEN in .env and run this again, or open "Movie bot"\n' +
      'in n8n and press Unpublish, then Publish.',
  );
}
console.log('Done.');
