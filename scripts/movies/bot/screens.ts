// Sends messages with buttons straight to Telegram: n8n's Telegram node cannot take a keyboard of varying size, and
// this way a new menu section needs no change in n8n. When it fails, n8n sends the text without buttons.
import { env } from '../../lib/env.ts';
import { telegramApi } from './alerts.ts';
import { botConfig } from './config.ts';
import type { Action, StatusLine, UpdateResult } from './handler.ts';
import { log } from './log.ts';
import { commandList, type Button } from './menu.ts';

/** A request for access: green and red buttons, which n8n's node cannot colour. */
const approvalRows = (a: Extract<Action, { kind: 'approval' }>): Button[][] => [[
  { text: '✅ Схвалити', callback_data: a.approve_data, style: 'success' },
  { text: '❌ Відхилити', callback_data: a.deny_data, style: 'danger' },
]];

/** Executes the actions with buttons and returns the rest for n8n. */
export async function deliverScreens(
  result: UpdateResult, call: typeof telegramApi = telegramApi, hasToken = Boolean(env.TELEGRAM_BOT_TOKEN),
): Promise<UpdateResult> {
  const rest: Action[] = [];
  for (const a of result.actions) {
    if (a.kind !== 'screen' && a.kind !== 'approval') { rest.push(a); continue; }
    const messageId = a.kind === 'screen' ? a.message_id : undefined;
    const body = {
      chat_id: a.chat_id, text: a.text, parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: a.kind === 'screen' ? a.rows : approvalRows(a) },
    };
    const send = () => call('sendMessage', body);
    try {
      if (!hasToken) throw new Error('TELEGRAM_BOT_TOKEN is not set');
      if (messageId === undefined) await send();
      else {
        await call('editMessageText', { ...body, message_id: messageId }).catch((e: Error) => {
          if (/message is not modified/.test(e.message)) return; // the same button pressed twice
          return send(); // the message is gone or cannot be edited
        });
      }
    } catch (e) {
      log('WARN', 'screens', `left to n8n: ${(e as Error).message}`);
      rest.push(a.kind === 'approval' ? a : { kind: 'text', chat_id: a.chat_id, text: a.text }); // n8n has its own approval buttons
    }
  }
  return { ...result, actions: rest };
}

/**
 * Shows what the bot is doing as a Telegram draft: it changes in place and disappears when the answer is sent.
 * Purely decorative, so a failed call is ignored. Calls never overlap; only the latest text matters.
 */
export function statusLine(
  chatId: number, call: typeof telegramApi = telegramApi, hasToken = Boolean(env.TELEGRAM_BOT_TOKEN), refreshMs = 20_000,
): StatusLine {
  const draftId = 1 + Math.floor(Math.random() * (2 ** 31 - 2));
  let wanted = '';
  let shown = '';
  let stopped = !hasToken;
  let sending: Promise<void> | undefined;
  const flush = async () => {
    while (!stopped && wanted !== shown) {
      shown = wanted;
      await call('sendMessageDraft', { chat_id: chatId, draft_id: draftId, text: shown }, 0).catch(() => {});
    }
    sending = undefined;
  };
  const push = () => { sending ??= flush(); };
  const timer = setInterval(() => { shown = ''; push(); }, refreshMs); // Telegram drops a draft after 30 s
  timer.unref();
  return {
    show: (text) => { wanted = text; push(); },
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await sending;
    },
  };
}

/** Fills the list behind Telegram's "Menu" button; the admin gets the admin commands too. */
export async function registerCommands(): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  try {
    await telegramApi('setMyCommands', { commands: commandList(false), scope: { type: 'all_private_chats' } });
    if (botConfig.adminId) {
      await telegramApi('setMyCommands', { commands: commandList(true), scope: { type: 'chat', chat_id: botConfig.adminId } });
    }
  } catch (e) {
    log('WARN', 'screens', `commands are not registered: ${(e as Error).message}`);
  }
}
