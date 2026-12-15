// Bot log: one readable line per event in logs/bot-YYYY-MM-DD.log (kept 14 days) and in the container output.
// Files, not the database: the database may be the thing that broke. BOT_LOG_DIR unset = console only.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../../lib/env.ts';
import { botConfig } from './config.ts';

export type Level = 'INFO' | 'WARN' | 'ERROR';
const KEEP_FILES = 14;
const FILE = /^bot-\d{4}-\d{2}-\d{2}\.log$/;
// The Swedish locale prints ISO-like "2026-12-15 14:10:08".
const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: botConfig.timeZone, dateStyle: 'short', timeStyle: 'medium' });

/** Telegram and Groq tokens must not end up in logs or messages. */
export const maskSecrets = (s: string) =>
  s.replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, '***').replace(/\bgsk_[A-Za-z0-9]+/g, '***').replace(/(Bearer\s+)\S+/gi, '$1***');

const logFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => FILE.test(f)).sort() : []);

/** Never throws: a full disk must not stop the bot. */
export function log(level: Level, source: string, message: string): void {
  const line = `${stamp.format(new Date())} ${level} ${source}: ${maskSecrets(message).replace(/\s+/g, ' ').slice(0, 1000)}`;
  (level === 'ERROR' ? console.error : console.log)(line);
  const dir = env.BOT_LOG_DIR;
  if (!dir) return;
  try {
    const file = join(dir, `bot-${line.slice(0, 10)}.log`);
    const isNew = !existsSync(file);
    if (isNew) mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${line}\n`);
    if (isNew) for (const old of logFiles(dir).slice(0, -KEEP_FILES)) unlinkSync(join(dir, old));
  } catch (e) {
    console.error(`cannot write the log file: ${(e as Error).message}`);
  }
}

/** Latest ERROR and WARN lines, newest first. */
export function recentProblems(limit = 5, dir = env.BOT_LOG_DIR): string[] {
  if (!dir) return [];
  const found: string[] = [];
  for (const f of logFiles(dir).reverse()) {
    found.push(...readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => /^\S+ \S+ (ERROR|WARN) /.test(l)).reverse());
    if (found.length >= limit) break;
  }
  return found.slice(0, limit);
}
