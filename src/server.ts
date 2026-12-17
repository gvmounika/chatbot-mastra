/** HTTP API (Hono): POST /chat, DELETE /sessions/:tenant/:channel/:retailer, /speech/*, GET /health, test page. */
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { chatRequestSchema, type ChatService } from './chat-service.js';
import { speechRoutes } from './speech.js';

const PAGE = new URL('../public/index.html', import.meta.url);

export function createApp(service: ChatService) {
  const app = new Hono();

  app.post('/chat', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = chatRequestSchema.safeParse(body);
    if (!parsed.success) return c.json({ detail: parsed.error.issues }, 422);
    return c.json(await service.handle(parsed.data));
  });

  app.delete('/sessions/:tenant/:channel/:retailer', async (c) => {
    const { tenant, channel, retailer } = c.req.param();
    await service.reset(tenant, channel, retailer);
    return c.json({ cleared: true });
  });

  app.route('/speech', speechRoutes()); // mic input + spoken replies for the test page (Sarvam)

  app.get('/health', (c) => c.json({ status: 'ok' }));

  app.get('/', async (c) => c.html(await readFile(PAGE, 'utf8')));

  return app;
}
