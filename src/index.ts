/** Entry point: wire settings -> OFBiz client -> Mastra agent -> chat service -> HTTP server. */
import { mkdirSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { ChatService } from './chat-service.js';
import { loadSettings } from './config.js';
import { buildMastra } from './mastra/agent.js';
import { buildClient } from './ofbiz/client.js';
import { createApp } from './server.js';

const settings = loadSettings();
if (settings.CHATBOT_STORAGE_URL.startsWith('file:./data/')) mkdirSync('data', { recursive: true });

const ofbiz = buildClient(settings);
const { agent, memory } = buildMastra({
  model: settings.CHATBOT_MODEL,
  ofbiz,
  storageUrl: settings.CHATBOT_STORAGE_URL,
  maxHistoryMessages: settings.CHATBOT_MAX_HISTORY_MESSAGES,
  logLevel: settings.CHATBOT_LOG_LEVEL,
});
const service = new ChatService({
  agent, memory, ofbiz,
  maxSteps: settings.CHATBOT_MAX_STEPS,
  pendingTtlHours: settings.CHATBOT_PENDING_TTL_HOURS,
  log: (msg) => console.log(`[chatbot] ${msg}`),
});

serve({ fetch: createApp(service).fetch, port: settings.CHATBOT_PORT }, (info) => {
  console.log(`Daily Orders chatbot (Mastra) on http://127.0.0.1:${info.port}  model=${settings.CHATBOT_MODEL} ofbiz=${settings.CHATBOT_OFBIZ_MODE}`);
});
