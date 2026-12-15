// Known problems: how to recognise one from an error, what it is called, what the admin should do.

export const PROBLEMS = {
  ollama: { name: 'Ollama (пошук за змістом)', fix: 'Запустіть Ollama на комп’ютері (меню Пуск → Ollama).' },
  postgres: { name: 'Postgres (база фільмів)', fix: 'docker compose up -d postgres' },
  groq: { name: 'Groq (мовна модель)', fix: 'Перевірте інтернет і groqstatus.com; зазвичай минає саме.' },
  groq_key: { name: 'Groq (ключ API)', fix: 'Ключ відхилено: оновіть GROQ_API_KEY у .env, потім docker compose up -d movie-agent' },
  groq_model: { name: 'Groq (модель)', fix: 'Модель більше не доступна: вкажіть іншу в GROQ_MODEL у .env, потім docker compose up -d movie-agent' },
  redis: { name: 'Redis (черга n8n)', fix: 'docker compose up -d redis' },
  proxy: { name: 'webhook-proxy', fix: 'docker compose --profile tunnel up -d webhook-proxy' },
  backup: { name: 'Резервні копії бази', fix: 'docker compose logs backup; бот при цьому працює.' },
  delivery: { name: 'Надсилання відповіді в Telegram', fix: 'Подробиці в папці logs/.' },
  n8n: { name: 'n8n', fix: 'docker compose up -d n8n' },
  n8n_worker: { name: 'n8n-worker', fix: 'docker compose up -d n8n-worker' },
  trigger: { name: 'Воркфлоу бота в n8n', fix: 'npm run bot:n8n' },
  tunnel: { name: 'ngrok (вхід з інтернету)', fix: 'npm run bot:tunnel' },
  telegram: { name: 'Доставка з Telegram', fix: 'npm run bot:tunnel' },
  internal: { name: 'Внутрішня помилка агента', fix: 'Подробиці в папці logs/.' },
} as const satisfies Record<string, { name: string; fix: string }>;

export type ProblemId = keyof typeof PROBLEMS;

/** What takes a service down with it: such a service is reported as a consequence, not as a problem of its own. */
export const CAUSED_BY: Partial<Record<ProblemId, ProblemId[]>> = {
  n8n: ['postgres', 'redis'],
  n8n_worker: ['postgres', 'redis'],
  trigger: ['postgres', 'redis', 'n8n'],
};

const NETWORK = /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH)$/;

export function classify(e: unknown): ProblemId {
  const { message = String(e), code = '' } = (e ?? {}) as { message?: string; code?: string };
  if (/Ollama/i.test(message)) return 'ollama';
  if (/GROQ_API_KEY|^Groq 40[13]/.test(message)) return 'groq_key';
  if (/^Groq (404|\d+.*model_(decommissioned|not_found))/s.test(message)) return 'groq_model';
  if (/^Groq (is not reachable|did not answer|5\d\d)/.test(message)) return 'groq';
  // What is left with a network code is pg: fetch errors are wrapped with the service name.
  // 57P0x = server shutting down or starting up, 08xxx = connection lost, 28xxx = login refused, 53300 = no free slots.
  if (NETWORK.test(code) || /^(57P0|08|28|53300)/.test(code) || /Connection terminated|timeout exceeded when trying to connect/i.test(message)) {
    return 'postgres';
  }
  return 'internal';
}
