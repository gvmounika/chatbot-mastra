/** Settings from environment variables (and .env if present), validated with zod. */
import { existsSync } from 'node:fs';
import { z } from 'zod';

if (existsSync('.env')) process.loadEnvFile('.env');

const schema = z.object({
  CHATBOT_MODEL: z.string().default('demo'),
  CHATBOT_PORT: z.coerce.number().int().default(8000),
  CHATBOT_OFBIZ_MODE: z.enum(['mock', 'live']).default('mock'),
  CHATBOT_OFBIZ_BASE_URL: z.string().default('https://localhost:8443/rest/suprabhat'),
  CHATBOT_OFBIZ_USERNAME: z.string().default(''),
  CHATBOT_OFBIZ_PASSWORD: z.string().default(''),
  CHATBOT_OFBIZ_TIMEOUT_MS: z.coerce.number().int().default(20000),
  CHATBOT_STORAGE_URL: z.string().default('file:./data/chatbot.db'),
  CHATBOT_MAX_HISTORY_MESSAGES: z.coerce.number().int().default(30),
  CHATBOT_PENDING_TTL_HOURS: z.coerce.number().default(24),
  CHATBOT_MAX_STEPS: z.coerce.number().int().default(8),
  CHATBOT_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type Settings = z.infer<typeof schema>;

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  return schema.parse(env);
}
