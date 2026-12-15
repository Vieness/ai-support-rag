// Tells Telegram where to send updates. n8n does this only when the workflow is published in the editor, so
// bot:tunnel and bot:n8n do it themselves, with the same address and secret n8n would use.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { env, requireEnv, ROOT } from '../../lib/env.ts';
import { telegramApi } from './alerts.ts';

interface Workflow { id: string; nodes: { id: string; type: string; webhookId?: string; parameters: { updates?: string[] } }[] }

export const WORKFLOW_FILE = join(ROOT, 'n8n', 'workflows', 'movie-bot.json');
export const workflow = JSON.parse(readFileSync(WORKFLOW_FILE, 'utf8')) as Workflow;
export const trigger = workflow.nodes.find((n) => n.type === 'n8n-nodes-base.telegramTrigger')!;

/**
 * Id of the trigger node in this installation. n8n builds the webhook secret from the workflow and node ids; the
 * ids in the repository are public, so anyone could forge updates. This one is derived from a private key instead.
 */
export function privateTriggerId(): string {
  const h = createHmac('sha256', requireEnv('MOVIE_AGENT_API_KEY', 'Run: npm run secrets')).update('telegram-trigger').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const webhookUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, '')}/webhook/${trigger.webhookId}/webhook`;
const secret = () => `${workflow.id}_${privateTriggerId()}`;

/** Is the trigger active with our secret? */
export async function acceptsSecret(baseUrl: string): Promise<boolean> {
  return fetch(webhookUrl(baseUrl), {
    method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret() },
  }).then((r) => r.ok, () => false);
}

/** Returns false when there is no token to do it with. */
export async function registerWebhook(baseUrl: string): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  await telegramApi('setWebhook', {
    url: webhookUrl(baseUrl),
    allowed_updates: trigger.parameters.updates,
    secret_token: secret(),
  });
  return true;
}
