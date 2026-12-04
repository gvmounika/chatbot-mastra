# Daily Orders chatbot (Mastra + TypeScript sample)

The same chatbot as [`chatbot-agent`](https://github.com/gvmounika/chatbot-agent) (Python + Pydantic AI), rebuilt with
**TypeScript + Mastra + Hono**. It receives a chat message, lets a Mastra agent decide which OFBiz
tools to call, and returns a reply.

```
POST /chat  ->  ChatService  ->  Mastra agent  ->  tools  ->  OFBiz REST (/rest/suprabhat/...)
                    |                 |
          Mastra storage (LibSQL)   LLM (any provider via the model router, or the offline "demo" model)
          memory threads + runs waiting for approval
```

## Run it (no API key needed)

Needs Node.js 20.9 or newer.

```bash
cd chatbot-mastra
npm install
copy .env.example .env      # Linux/macOS: cp .env.example .env
npm run dev                 # or: npm start
```

Open http://127.0.0.1:8000 for the test chat page (chat button at the bottom right), or call the API:

```bash
curl -X POST http://127.0.0.1:8000/chat -H "Content-Type: application/json" \
  -d '{"tenant_id":"demo","retailer_id":"R1001","channel":"web","message":"20 toned milk 1 litre and 10 curd tomorrow"}'
```

Reply (abridged):

```json
{"reply": "Please confirm your order for 2026-12-04:\n- 20 x Toned Milk 1 L = Rs 1080.00\n- 10 x Curd 500 g = Rs 350.00\nTotal: Rs 1430.00\n\nReply YES to confirm or NO to cancel.",
 "awaiting_confirmation": true, "pending": [...], "usage": {"input_tokens": 410, "output_tokens": 38, "requests": 1}}
```

Send `"message": "yes"` to place it. Try also: `show products`, `my orders`, `what is my balance`.

Tests: `npm test` · Type check: `npm run typecheck`

## Use a real LLM

Set `CHATBOT_MODEL` in `.env` to a Mastra model-router id and add that provider's key:

| CHATBOT_MODEL | Key |
| --- | --- |
| `demo` | none (keyword rules, for trying the flow only) |
| `anthropic/claude-sonnet-5-5` | `ANTHROPIC_API_KEY` |
| `openai/<model>` | `OPENAI_API_KEY` |
| `openrouter/<vendor>/<model>` | `OPENROUTER_API_KEY` |

No code changes: Mastra's model router picks the provider from the id.

## Connect to live OFBiz

```
CHATBOT_OFBIZ_MODE=live
CHATBOT_OFBIZ_BASE_URL=https://<host>:8443/rest/suprabhat
CHATBOT_OFBIZ_USERNAME=<service account>
CHATBOT_OFBIZ_PASSWORD=<password>
```

| Tool | OFBiz endpoint |
| --- | --- |
| `get_retailer_profile` | `GET /getRetailerDetails` |
| `list_products` | `GET /getRetailerProducts` |
| `get_recent_orders` | `GET /getFacilityOrders` |
| `get_outstanding_balance` | `GET /getRetailerPartyLedger` |
| `place_order` | **not wired yet** in live mode (see TODO in `src/ofbiz/client.ts`: shopping-cart APIs) |

For a local OFBiz with a self-signed certificate, export the certificate as PEM and start Node with
`NODE_EXTRA_CA_CERTS=path/to/ofbiz-cert.pem` so it is trusted (do not turn TLS checks off).

## How it is built

| File | What it does |
| --- | --- |
| `src/index.ts` | Entry point: settings -> OFBiz client -> Mastra -> chat service -> HTTP server |
| `src/server.ts` | Hono app: `POST /chat`, `DELETE /sessions/:tenant/:channel/:retailer`, `GET /health`, test page |
| `src/chat-service.ts` | One turn: find a run waiting for approval, handle YES/NO, run the agent, build the reply |
| `src/mastra/agent.ts` | Mastra `Agent` (instructions, tools, `Memory`) and the `Mastra` instance with `LibSQLStore` |
| `src/mastra/tools.ts` | 5 tools made with `createTool`; `place_order` has `requireApproval: true` |
| `src/mastra/demo-model.ts` | Offline keyword "model" (AI SDK LanguageModelV2) so the demo runs without an API key |
| `src/ofbiz/client.ts` | `LiveOfbizClient` (REST via `fetch`) and `MockOfbizClient` (sample data) |
| `src/ofbiz/money.ts` | Money as integer paise (`bigint`), never floats |
| `src/config.ts` | Settings from `.env` / environment, validated with zod |
| `tests/chat.test.ts` | Offline tests (vitest): order + confirm, cancel, change of mind, tenant isolation, date validation, reset, restart |

### Python version vs this version

| Concern | chatbot-agent (Python) | chatbot-mastra (TypeScript) |
| --- | --- | --- |
| Agent framework | Pydantic AI `Agent` | Mastra `Agent` |
| Tools | `@agent.tool` functions, Pydantic types | `createTool` with zod `inputSchema` |
| Confirm before write | `requires_approval=True` -> `DeferredToolRequests` | `requireApproval: true` -> run `suspended`, then `approveToolCallGenerate` / `declineToolCallGenerate` |
| Caller identity in tools | `RunContext.deps` (`ChatDeps`) | `RequestContext` (`tenantId`, `retailerId`) |
| Conversation history | our own session store (Redis or memory), JSON history | Mastra `Memory` threads in `LibSQLStore` |
| Pending confirmation | saved in our session | Mastra storage (`agent.listSuspendedRuns`), survives restart |
| Loop limit | `UsageLimits(request_limit=8)` | `maxSteps: 8` |
| HTTP | FastAPI + Uvicorn | Hono + `@hono/node-server` |
| Offline model | `FunctionModel` | object implementing LanguageModelV2 |

Design points shown in the code:

- **Confirm before write:** `place_order` suspends the run. The confirmation text and total are computed from
  OFBiz prices, not written by the model.
- **Idempotency:** the tool call id (`ctx.agent.toolCallId`) is the idempotency key, so a double "yes" cannot
  create two orders.
- **Tenant isolation:** tenant and retailer come from the `RequestContext` set by the server, never from tool
  arguments.
- **Validation:** quantities must be 1 to 1000 and delivery dates cannot be in the past; invalid calls go back to
  the model to fix before the user is asked to confirm.
- **Limits:** at most 8 steps per turn; OFBiz errors return to the model as data so it can explain.

## Not production-ready yet

- `tenant_id` / `retailer_id` are taken from the request body. In production they must come from a verified
  identity (WhatsApp sender phone lookup or app JWT).
- No auth on `/chat`, no rate limiting, no WhatsApp webhook signature check yet.
- The per-conversation queue is in-process; with several server instances use a shared lock (e.g. Redis).
- Mastra storage has no TTL: old threads stay until deleted (pending approvals older than
  `CHATBOT_PENDING_TTL_HOURS` are ignored). For production use `@mastra/pg` or a hosted libSQL database.
- Live `place_order` is not implemented; the OFBiz password is sent as a query parameter because that is how the
  current REST module works. Move to token auth when wiring production.
