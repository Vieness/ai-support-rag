// Creates .env from .env.example, filling empty secret fields with random values.
// If .env already exists, only appends secrets that are missing from it —
// existing values are never changed. Prints no secret values.
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const SECRET_KEYS = [
  'POSTGRES_SUPERUSER_PASSWORD', 'N8N_DB_PASSWORD', 'SUPPORT_OWNER_PASSWORD',
  'SUPPORT_APP_PASSWORD', 'SUPPORT_AGENT_PASSWORD', 'SUPPORT_UI_PASSWORD',
  'REDIS_PASSWORD', 'N8N_ENCRYPTION_KEY', 'N8N_RUNNERS_AUTH_TOKEN',
];
const secret = () => randomBytes(24).toString('hex');

if (existsSync('.env')) {
  const present = new Set(
    readFileSync('.env', 'utf8').split(/\r?\n/).map((l) => l.split('=')[0]),
  );
  const missing = SECRET_KEYS.filter((k) => !present.has(k));
  if (missing.length) appendFileSync('.env', '\n' + missing.map((k) => `${k}=${secret()}`).join('\n') + '\n');
  console.log(`.env exists — added ${missing.length} missing secret(s): ${missing.join(', ') || 'none'}`);
  process.exit(0);
}

const out = readFileSync('.env.example', 'utf8')
  .split(/\r?\n/)
  .map((line) => {
    const m = line.match(/^([A-Z0-9_]+)=$/);
    return m && SECRET_KEYS.includes(m[1]) ? `${m[1]}=${secret()}` : line;
  })
  .join('\n');

writeFileSync('.env', out, { mode: 0o600 });
console.log(`.env created, ${SECRET_KEYS.length} secrets generated.`);
