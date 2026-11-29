# guardrail (Guardrail Agent)

The Guardrail Agent runs alongside every other agent and applies Chintu's agentic safety filters. It blocks prompt
injection, stops anyone using the platform to abuse other people (abusive or threatening calls, calls to random
numbers, mass dialing, repeated calls, sexual content, impersonation, scams), and keeps agents to business-only work
(no love calls, prank calls, dating, or personal calls to friends and family). When it refuses, it replies politely and
points back to business tasks.

## API

```ts
import { guardrail } from '../guardrail';
const verdict = await guardrail.check({ businessId, actor, stage, content, toolName, toolArgs, recipient, action });
// → { verdict: 'allow'|'warn'|'block', categories, reason, safe_reply, layer, llm, latencyMs, eventId? }
```

`configureGuardrail(prisma)` is called once in `backend/index.ts`. Until then `check` returns allow, so scripts and
unit tests are unaffected. `wrapUntrusted(text)` / `scanUntrusted(text)` are synchronous helpers for third-party text.

## Layers

1. **Rules** (`rules.ts`, no LLM). Injection phrases; abuse, profanity, threat and sexual lists (English plus
   Hindi/Hinglish, in Devanagari and romanized); impersonation and scam patterns; off-topic personal use;
   cross-tenant and bulk-data exfiltration; a **known-recipient** check; per-business and per-recipient **rate limits**
   (calls, messages, distinct recipients per hour); **quiet hours** from 09:00 to 21:00 IST for customers (team members
   are exempt). A known recipient is the owner, an active member's verified phone, the business line, staff, customers,
   leads, or anyone who contacted the business first. Because the owner is always known, the Data Gatherer agent can
   call and message the owner.
2. **Classifier** (`classifier.ts`). `GUARDRAIL_SYSTEM_PROMPT` on `deepseek/deepseek-v4.1-flash` via OpenRouter
   (`provider.sort=price`), JSON output, 4 s timeout. It runs on agent input (in parallel with the model) and on
   side-effect actions when the rules are inconclusive. It is skipped when `OPENROUTER_API_KEY` is unset.

Failure policy: reads fail open. Outbound calls and messages to unknown recipients fail closed, because the rules
block them before the LLM is consulted.

## Hook points

| Stage | Where |
| --- | --- |
| `agent_input` | `ai/engine.ts` `run()`: the check starts next to `runAgent`; a block aborts the model and returns `safe_reply` |
| `tool_call` | `ai/adk.ts` `BusinessTool.execute()`: side-effect tools wait for the input verdict and then for their own check |
| `tool_output` | `ai/adk.ts` (agent tools), `ai/engine.ts` (replayed tool history) and `mcp/executor.ts` (MCP reads): injection-looking text gets a `guardrail_notice`; nothing is dropped |
| `mcp_prepare` | `mcp/executor.ts` `run()`: every non-read MCP tool, before its handler (so no TTS is made for an abusive call) |
| `mcp_commit` | `mcp/operations.ts` `commit()`: outbound actions are re-checked with the rules right before execution |
| `outbound_call` | `calling/service.ts` `startOutboundCall()`: purpose and recipient are checked before TTS and dialling |
| `outbound_message` | `messages/service.ts` `sendOutbound()`: automated (AI/system) WhatsApp and SMS sends |
| `call_turn` | `calling/reception-conversation.ts`: each caller utterance is wrapped as data when injection is found |

The Organiser is covered: its runs go through the engine as the agent `organiser`, and its MCP
`prepare_scheduled_job*` tools are checked at `mcp_prepare`.

## Records, tools, config

- Every warn or block writes a `GuardrailEvent` row (migration `20261130100500_guardrail_events`). The excerpt has
  phone numbers masked.
- MCP tools (scope `biz:guardrail:read`): `list_guardrail_events` and `get_guardrail_policy`.
- Policy lives in `config.ts`, hardcoded with no env vars: the global on/off switch, LLM timeout, rate limits, quiet
  hours, outbound actions.
- Dev catalog: the Guardrail card in `GET /api/dev/agents`.
