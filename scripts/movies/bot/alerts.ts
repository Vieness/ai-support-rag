// Messages to the admin outside a conversation, straight to the Telegram API: they must work while n8n, ngrok or
// the database is down. Needs TELEGRAM_BOT_TOKEN; without it problems are only logged.
import { env } from '../../lib/env.ts';
import { botConfig } from './config.ts';
import { log } from './log.ts';
import type { ProblemId } from './problems.ts';

const REPEAT_MS = 10 * 60_000;
const told = new Map<string, number>();

/** True once per key and 10 minutes, so one outage does not produce a message per question. */
export function shouldTell(key: ProblemId, now = Date.now()): boolean {
  if (now - (told.get(key) ?? -Infinity) < REPEAT_MS) return false;
  told.set(key, now);
  return true;
}

const LIMIT_REPEAT_MS = 6 * 3600_000;
/** Groq frees a request every few minutes, so its daily limit can be hit again and again: tell about it rarely. */
export function shouldTellLimit(key: 'requests_low' | 'requests_out', now = Date.now()): boolean {
  if (now - (told.get(key) ?? -Infinity) < LIMIT_REPEAT_MS) return false;
  told.set(key, now);
  return true;
}

let tokensToldUntil = 0;
/** True once per "out of tokens" period, however long it lasts. */
export function shouldTellTokens(until: Date, now = Date.now()): boolean {
  if (now < tokensToldUntil) return false;
  tokensToldUntil = until.getTime();
  return true;
}

export async function telegramApi<T>(method: string, body: object = {}, retries = 2): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    // The original error may carry the URL, and the URL carries the token.
    throw new Error(`Telegram API is not reachable (${(e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name})`);
  }
  const data = (await res.json()) as { ok: boolean; result: T; description?: string; parameters?: { retry_after?: number } };
  const wait = data.parameters?.retry_after;
  if (wait && wait <= 30 && retries > 0) {
    await new Promise((done) => setTimeout(done, wait * 1000));
    return telegramApi(method, body, retries - 1);
  }
  if (!data.ok) throw new Error(`Telegram API ${method}: ${res.status} ${data.description ?? ''}`);
  return data.result;
}

/** Returns false when the message was not delivered (the monitor then retries). */
export async function sendToAdmin(html: string): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN || !botConfig.adminId) return false;
  try {
    await telegramApi('sendMessage', { chat_id: botConfig.adminId, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    return true;
  } catch (e) {
    log('WARN', 'alerts', (e as Error).message);
    return false;
  }
}
