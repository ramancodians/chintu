# modules/ai — basic AI engine

A small AI engine that runs inside the backend process on **Google ADK** (`@google/adk`, TypeScript) with
**Gemini** through a Gemini API key. Each run is one `LlmAgent` invocation on a fresh in-memory session
(`adk.ts` `runAgent()`), so the process keeps no conversation state; callers pass history in. The bounded tool loop
and per-run usage accounting keep the contract of `ai.dentnode.com`'s D10 agent (max 8 model calls by default).

| Piece                                                              | here                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Model                                                              | `adk.ts` `createModelFromEnv()`: ADK `Gemini` (API key) or the offline `MockLlm` |
| Bounded tool loop                                                  | ADK runner with `runConfig.maxLlmCalls` = `maxSteps` (default 8, ceiling 32)     |
| Tools                                                              | `tools/registry.ts` definitions, wrapped per run as ADK `BusinessTool`s          |
| trusted context (`business_id`, `user_id`), reserved-arg rejection | bound into `BusinessTool`; model args with those keys get `{ error }`            |
| Usage ledger                                                       | `AiRun` row per run (`prisma/schema/ai.prisma`)                                  |
| Model id, timeout, thinking level, price table                     | `config.ts` (hardcoded)                                                          |

## Model and config (`config.ts`)

- Model `gemini-3.8-flash` (Gemini 3.8 Flash: function calling + Grounding with Google Search). Thinking level
  `LOW`. 120 s per run.
- `costUsd` on each `AiRun` = Gemini API paid-tier list price from `MODEL_PRICES` ($0.75 / $3.75 per 1M input /
  output tokens through 2026-12-31, then $1.50 / $7.50; thinking tokens count as output). On the free tier the real
  cost is 0. A model without a price entry records `costUsd = null`.
- Temperature from callers is not sent: Google strongly recommends the default 1.0 for Gemini 3.

## Env vars

| Var              | Default                  | Notes                                                              |
| ---------------- | ------------------------ | ------------------------------------------------------------------ |
| `GEMINI_API_KEY` | _(unset → `mock` model)_ | Google AI Studio key. Passed explicitly to ADK (`vertexai: false`) |
| `AI_MODEL`       | `gemini-3.8-flash`       | Optional override; must support function calling                   |

A machine-wide `GOOGLE_API_KEY` / `GOOGLE_CLOUD_PROJECT` is never read.

When `GEMINI_API_KEY` is unset, the `mock` model runs inside the same ADK runner, so dev works offline. It echoes the
last user message (`Echo: …`). A message of the form `/tool get_current_time {"timezone":"Asia/Kolkata"}` makes it call
that tool, so you can try the loop without a key.

## ADK details

- The system prompt is passed as an instruction **function**, so ADK does not treat `{…}` in business names as
  session-state placeholders.
- Earlier tool calls in caller history are replayed as text: Gemini 3 rejects a replayed `functionCall` without the
  thought signature it was issued with. Within a run, ADK keeps signatures itself.
- Tool schemas go out as `parametersJsonSchema`, trimmed to Gemini's JSON Schema subset (`toGeminiSchema`).
- A failing tool returns `{ error: message }` to the model; a model/API failure throws a sanitized `ProviderError`
  (the route answers 502, which the cloudflare-safe-status middleware turns into 500).
- `generateText()` is a one-call, tool-free run (business-profiler extraction).

## HTTP (mount at `/api/ai`, user JWT required)

- `GET /health` → `{ provider, model, tools }`
- `POST /run` `{ messages: [{role:'user'|'assistant', content}], system? }` → `AiRunResult`
  `{ content, toolCalls, usage: { inputTokens, outputTokens, model, costUsd? }, steps, status }`.
  The business scope comes from the user's primary business on the server. The client never sends it.
  Each run is saved as an `AiRun` row. A provider failure returns 502.

## Default system prompt

When neither the caller (`system`) nor `createAiEngine({ defaultSystem })` gives one, each run builds a
default from the business (`system-prompt.ts`): "You are the assistant for {business name}, a {industry
name}…", using the industry template's labels (`shared/industries.ts` → `resolveLabels`, with
`Business.labels` overrides) so the assistant says "clients"/"stylists" for a salon. Without a business
(or without `prisma`) a generic service-business prompt is used.

## Using it from other modules (messages, calling)

Create one engine at startup and pass it in. Do not call the HTTP route.

```ts
import { createAiEngine, ToolRegistry, getCurrentTimeTool } from '../ai';

const engine = createAiEngine({
  prisma, // records AiRun rows; omit to skip persistence
  tools: new ToolRegistry([getCurrentTimeTool /*, your business-scoped tools */]),
});

const result = await engine.run({
  userId,
  businessId, // trusted, server-derived
  channel: 'messages', // or 'calling'
  system: 'You are the business receptionist…',
  messages: [{ role: 'user', content: inboundText }],
  maxSteps: 4, // optional, default 8, ceiling 32
  maxTokens: 180, // e.g. short voice replies
});
// result.content, result.toolCalls, result.usage
```

Adding a tool: write a `ToolDefinition` with `name`, `description`, JSON-schema `parameters` and
`handler(ctx, args)`. Scope every query by `ctx.businessId` and `ctx.userId`. Never read those ids from
`args`. Then register it with `registry.register(tool)` or pass it in `tools`. A handler that throws
does not stop the run: the model gets `{ error: message }` back and can recover, so keep error
messages free of sensitive data.

To use another ADK model, pass `createAiEngine({ model: { name, model, llm } })` with any ADK `BaseLlm`.
