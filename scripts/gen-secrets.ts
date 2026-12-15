// Creates .env from .env.example, filling empty secret fields with random values.
// If .env already exists, only appends secrets that are missing from it:
// existing values are never changed. Prints no secret values.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ROOT } from './lib/env.ts';

const SECRET_KEYS = [
  'POSTGRES_SUPERUSER_PASSWORD', 'N8N_DB_PASSWORD', 'SUPPORT_OWNER_PASSWORD',
  'SUPPORT_APP_PASSWORD', 'SUPPORT_AGENT_PASSWORD', 'SUPPORT_UI_PASSWORD',
  'REDIS_PASSWORD', 'N8N_ENCRYPTION_KEY', 'N8N_RUNNERS_AUTH_TOKEN', 'MOVIE_AGENT_API_KEY',
] as const;
const secret = () => randomBytes(24).toString('hex');

const ENV_FILE = join(ROOT, '.env');
const EXAMPLE_FILE = join(ROOT, '.env.example');

if (existsSync(ENV_FILE)) {
  const present = new Set(readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).map((l) => l.split('=')[0]));
  const missing = SECRET_KEYS.filter((k) => !present.has(k));
  if (missing.length) appendFileSync(ENV_FILE, '\n' + missing.map((k) => `${k}=${secret()}`).join('\n') + '\n');
  console.log(`.env exists: added ${missing.length} missing secret(s): ${missing.join(', ') || 'none'}`);
} else {
  const isSecret = (k: string): boolean => (SECRET_KEYS as readonly string[]).includes(k);
  const out = readFileSync(EXAMPLE_FILE, 'utf8')
    .split(/\r?\n/)
    .map((line) => {
      const key = line.match(/^([A-Z0-9_]+)=$/)?.[1];
      return key && isSecret(key) ? `${key}=${secret()}` : line;
    })
    .join('\n');
  writeFileSync(ENV_FILE, out, { mode: 0o600 });
  console.log(`.env created, ${SECRET_KEYS.length} secrets generated.`);
}
