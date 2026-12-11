// Project root and settings from .env (real environment variables win).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '..', '..');

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m?.[1]) out[m[1]] = (m[2] ?? '').replace(/^["']|["']$/g, '');
  }
  return out;
}

export const env: Readonly<Record<string, string | undefined>> = {
  ...parseEnvFile(join(ROOT, '.env')),
  ...process.env,
};

export function requireEnv(name: string, hint = ''): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set in .env${hint ? `. ${hint}` : ''}`);
  return value;
}
