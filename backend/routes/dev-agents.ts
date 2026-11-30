/**
 * DEV ONLY: GET /api/dev/agents — every agent in Chintu, its tools and the exact instructions it follows.
 * Pulled from the real code (prompt builders, MCP registry), so it stays truthful. Mounted only when
 * NODE_ENV !== 'production' (see backend/index.ts); powers the frontend /agents page.
 */
import { Router } from 'express';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { featureForTool } from '../../shared/features';
import { DEFAULT_MODEL } from '../modules/ai/config';
import { TTS_MODEL } from '../modules/audio-maker/config';
import { IMAGE_MODEL } from '../modules/image-maker/config';
import { DEFAULT_MAX_STEPS } from '../modules/ai/engine';
import { buildSystemPrompt, GENERIC_SYSTEM_PROMPT } from '../modules/ai/system-prompt';
import { defaultTools } from '../modules/ai/tools/registry';
import {
  buildAudioMakerPrompt,
  describeAudioMakerAgentTools,
  MAX_AUDIO_JOB_CLIPS,
} from '../modules/audio-maker/service';
import { buildImageMakerPrompt, describeImageMakerAgentTools } from '../modules/image-maker/service';
import { PROFILER_SYSTEM_PROMPT } from '../modules/business-profiler/merge';
import { buildListingSearchPrompt } from '../modules/business-profiler/sources/web-search';
import { INSTRUCTIONS as MCP_INSTRUCTIONS } from '../modules/mcp/server';
import { createMcpRegistry, type McpRegisteredTool } from '../modules/mcp/registry';
import {
  MAX_SCHEDULED_JOBS_PER_BUSINESS,
  ORGANISER_SYSTEM_PROMPT,
  organiserAssistantTools,
} from '../modules/organiser';
import { buildRunInstruction } from '../modules/organiser/prompt';
import { GUARDRAIL_CONFIG, GUARDRAIL_SYSTEM_PROMPT } from '../modules/guardrail';
import type { McpModuleContribution } from '../modules/mcp/contracts';
import {
  ASK_KEYPAD_DESCRIPTION,
  ASK_KEYPAD_PARAMETERS,
  IVR_AGENT_CONFIG,
  IVR_AGENT_SYSTEM_PROMPT,
  IVR_USAGE_RULES,
  RESERVED_KEYS,
} from '../modules/ivr-agent';
import {
  fillerLines,
  getFillerLibrary,
  silenceKillerLimits,
  silenceKillerTimings,
} from '../modules/silence-killer';
import { fillerStyle, fillerVoice, toolCategoryRules } from '../modules/silence-killer/config';
import { SELF_IMPROVE_CONFIG, SELF_IMPROVE_MODEL_ID, SELF_IMPROVE_SYSTEM_PROMPT } from '../modules/self-improve';
import { DATA_GATHERER_SYSTEM_PROMPT, GATHERER_CONFIG, gathererAssistantTools, ITEM_DEFINITIONS } from '../modules/data-gatherer';

const MODULES_DIR = path.join(import.meta.dir, '../modules');

/** First prose paragraph of a module README (skips the title and headings). */
function readmeSummary(module: string): string | null {
  try {
    const text = readFileSync(path.join(MODULES_DIR, module, 'README.md'), 'utf8');
    const paragraphs = text.split(/\r?\n\s*\r?\n/).map((p) => p.trim());
    const first = paragraphs.find((p) => p && !p.startsWith('#') && !p.startsWith('```'));
    return first ? first.replace(/\*\*|`/g, '').replace(/\s+/g, ' ') : null;
  } catch {
    return null;
  }
}

const describeTool = (tool: McpRegisteredTool) => {
  const readOnly = tool.annotations?.readOnlyHint ?? !/^(prepare_|commit_)/.test(tool.name);
  return {
    name: tool.name,
    description: tool.description,
    scope: tool.scope,
    requiredScopes: tool.requiredScopes ?? [],
    ownerOnly: !!tool.ownerOnly,
    kind: tool.name.startsWith('prepare_') ? 'prepare' : readOnly ? 'read' : 'write',
    feature: featureForTool(tool.name) ?? null,
    inputSchema: tool.inputSchema,
  };
};

const SAMPLE_BUSINESS = { name: 'Glow Studio', industry: 'salon' };

export function createDevAgentsRouter(contributions: Record<string, McpModuleContribution>) {
  const router = Router();

  router.get('/agents', (_req, res) => {
    const model = DEFAULT_MODEL;
    const registry = createMcpRegistry(Object.values(contributions));
    const coreTools = registry.tools.filter((t) => t.core).map(describeTool);

    const aiAgents = [
      {
        id: 'assistant',
        name: 'Assistant',
        type: 'ai-agent',
        module: 'ai',
        model,
        maxSteps: DEFAULT_MAX_STEPS,
        summary: readmeSummary('ai'),
        tools: defaultTools.map(({ name, description }) => ({ name, description })),
        instructions: [
          { label: 'Generic (no business)', text: GENERIC_SYSTEM_PROMPT },
          {
            label: `Example: ${SAMPLE_BUSINESS.name} (${SAMPLE_BUSINESS.industry})`,
            text: buildSystemPrompt(SAMPLE_BUSINESS),
          },
        ],
      },
      {
        id: 'organiser',
        name: 'Organiser',
        type: 'ai-agent',
        module: 'organiser',
        model,
        maxSteps: DEFAULT_MAX_STEPS,
        summary: readmeSummary('organiser'),
        tools: [
          ...organiserAssistantTools.map(({ name, description }) => ({
            name,
            description: `[Assistant] ${description}`,
          })),
          ...(contributions.organiser?.mcpTools ?? []).map(({ name, description }) => ({
            name,
            description: `[MCP] ${description}`,
          })),
        ],
        instructions: [
          {
            label: `Organiser agent (max ${MAX_SCHEDULED_JOBS_PER_BUSINESS} jobs)`,
            text: ORGANISER_SYSTEM_PROMPT,
          },
          {
            label: 'Scheduled run (prepended to the stored prompt on each fire)',
            text: buildRunInstruction({ name: 'Order stock', timezone: 'Asia/Kolkata' }, '1 Dec 2026, 09:00'),
          },
        ],
      },
      {
        id: 'data-gatherer',
        name: 'Aggressive Data Gatherer',
        type: 'ai-agent',
        module: 'data-gatherer',
        model,
        mediaModel: 'Gemini TTS via OpenRouter (call audio)',
        maxSteps: GATHERER_CONFIG.maxTurnsPerCall,
        summary: readmeSummary('data-gatherer'),
        tools: [
          ...gathererAssistantTools.map(({ name, description }) => ({ name, description: `[Assistant] ${description}` })),
          ...(contributions['data-gatherer']?.mcpTools ?? []).map(({ name, description }) => ({
            name,
            description: `[MCP] ${description}`,
          })),
        ],
        guardrails: [
          `Kill switch per environment (modules/data-gatherer/config.ts): ${JSON.stringify(GATHERER_CONFIG.enabledIn)}`,
          'Contacts only the business owner on their verified User.phone; never customers or contacts',
          '10:00–19:00 Asia/Kolkata only; never on a day the owner said stop',
          `>= ${GATHERER_CONFIG.minCallSpacingMinutes / 60}h between calls, max ${GATHERER_CONFIG.maxCallsPerDay} calls and ${GATHERER_CONFIG.maxWhatsAppPerDay} WhatsApp follow-ups per day`,
          'Every call opens with the press-9 notice; 9 (or a spoken stop) = permanent opt-out + all jobs cancelled',
          'WhatsApp STOP / रुको / band karo = permanent opt-out',
          'Opt-out lasts until the owner re-enables it (app or MCP, owner only); a supervisor pause always wins',
          'Checklist 100% = DONE, all outreach cancelled',
          'Grants only via in-app/WhatsApp connect links; never stores passwords, OTPs or card numbers',
          'Every decision logged as a GathererAction with its justification',
        ],
        checklist: Object.values(ITEM_DEFINITIONS).map(({ id, label, why }) => ({ id, label, why })),
        instructions: [{ label: 'System prompt (DATA_GATHERER_SYSTEM_PROMPT)', text: DATA_GATHERER_SYSTEM_PROMPT }],
      },
      {
        id: 'audio-maker',
        name: 'Audio Maker',
        type: 'ai-agent',
        module: 'audio-maker',
        model,
        mediaModel: TTS_MODEL,
        maxSteps: 16,
        summary: readmeSummary('audio-maker'),
        tools: describeAudioMakerAgentTools(),
        instructions: [
          {
            label: `Example: ${SAMPLE_BUSINESS.name}`,
            text: `${buildAudioMakerPrompt(SAMPLE_BUSINESS)} This request allows up to ${MAX_AUDIO_JOB_CLIPS} new clips.`,
          },
        ],
      },
      {
        id: 'image-maker',
        name: 'Image Maker',
        type: 'ai-agent',
        module: 'image-maker',
        model,
        mediaModel: IMAGE_MODEL,
        maxSteps: 5,
        summary: readmeSummary('image-maker'),
        tools: describeImageMakerAgentTools(),
        instructions: [{ label: 'Example: 1 image, 1K', text: buildImageMakerPrompt(1, '1K') }],
      },
      {
        id: 'business-profiler',
        name: 'Business Profiler',
        type: 'ai-agent',
        module: 'business-profiler',
        model,
        maxSteps: 2,
        summary: readmeSummary('business-profiler'),
        tools: [
          { name: 'web', description: 'OpenRouter web search (Exa, 5 results; listing discovery only).' },
        ],
        instructions: [
          { label: 'Profile merge (system)', text: PROFILER_SYSTEM_PROMPT },
          { label: 'Listing search (prompt, example)', text: buildListingSearchPrompt('Glow Studio Jaipur') },
        ],
      },
      {
        id: 'self-improve',
        name: 'Self-Improving Agent',
        type: 'ai-agent',
        module: 'self-improve',
        // Raman 2026-11-30: the only agent on Claude Opus 5.5; everything else stays on DeepSeek.
        model: SELF_IMPROVE_MODEL_ID,
        maxSteps: 1,
        summary: readmeSummary('self-improve'),
        tools: (contributions['self-improve']?.mcpTools ?? []).map(({ name, description }) => ({
          name,
          description: `[MCP] ${description}`,
        })),
        guardrails: [
          `Nightly ${SELF_IMPROVE_CONFIG.cron} ${SELF_IMPROVE_CONFIG.timezone}, businesses active in the last ${SELF_IMPROVE_CONFIG.activityWindowHours}h only`,
          `One Opus call per business: <= ${SELF_IMPROVE_CONFIG.maxInputTokensPerBusiness} input + ${SELF_IMPROVE_CONFIG.maxOutputTokensPerBusiness} output tokens; daily budget $${SELF_IMPROVE_CONFIG.dailyBudgetUsd}`,
          'Every change cites a quote verified against the run inputs; unverifiable changes are dropped',
          'Prices, hours, phones, addresses, legal/medical claims and payments become owner proposals',
          'Edits that remove or reword safety/guardrail lines are dropped; owner-rejected changes are never repeated',
        ],
        instructions: [{ label: 'System prompt (SELF_IMPROVE_SYSTEM_PROMPT)', text: SELF_IMPROVE_SYSTEM_PROMPT }],
      },
      {
        id: 'mcp-server',
        name: 'MCP Server (external clients)',
        type: 'ai-agent',
        module: 'mcp',
        model: 'Client-side (Claude / ChatGPT / Codex)',
        maxSteps: null,
        summary: readmeSummary('mcp'),
        tools: coreTools.map(({ name, description }) => ({ name, description })),
        instructions: [{ label: 'Server instructions sent on connect', text: MCP_INSTRUCTIONS }],
      },
      {
        id: 'ivr-agent',
        name: 'IVR Agent (keypad forms)',
        type: 'ai-agent',
        module: 'ivr-agent',
        model: null,
        mediaModel: TTS_MODEL,
        maxSteps: null,
        summary: readmeSummary('ivr-agent'),
        purpose:
          'Builds keypad (DTMF) forms on the fly during a call so any voice agent gets a reliable answer instead of speech recognition.',
        formTypes: {
          confirm: '1 = haan, 2 = na',
          choice: 'up to 8 options on keys 1-8',
          number: 'digits ended by # (quantity, pincode, phone, amount, time HHMM)',
          date: '1 aaj, 2 kal, 3 parson, 4 other date (DDMM + #)',
          rating: '1-5',
        },
        reservedKeys: {
          [RESERVED_KEYS.optOut]: 'opt_out (stop calls)',
          [RESERVED_KEYS.repeat]: 'repeat the question',
          [RESERVED_KEYS.voice]: 'switch back to voice',
        },
        config: IVR_AGENT_CONFIG,
        toolSchema: { name: 'ask_keypad', description: ASK_KEYPAD_DESCRIPTION, parameters: ASK_KEYPAD_PARAMETERS },
        tools: [
          { name: 'ask_keypad', description: `[Voice agents, live calls only] ${ASK_KEYPAD_DESCRIPTION}` },
          ...(contributions['ivr-agent']?.mcpTools ?? []).map(({ name, description }) => ({
            name,
            description: `[MCP] ${description}`,
          })),
        ],
        instructions: [
          { label: 'IVR Agent', text: IVR_AGENT_SYSTEM_PROMPT },
          { label: 'IVR_USAGE_RULES (appended to every voice agent prompt)', text: IVR_USAGE_RULES },
        ],
      },
      {
        id: 'silence-killer',
        name: 'Silence Killer',
        type: 'voice-agent',
        module: 'silence-killer',
        model: null,
        mediaModel: TTS_MODEL,
        maxSteps: null,
        summary: readmeSummary('silence-killer'),
        tools: [],
        voice: { voice: fillerVoice, style: fillerStyle },
        timings: silenceKillerTimings,
        limits: silenceKillerLimits,
        toolCategories: toolCategoryRules.map(({ category, pattern }) => ({
          category,
          pattern: pattern.source,
        })),
        library: (() => {
          const loaded = new Map(getFillerLibrary().clips.map((c) => [c.text, c]));
          return fillerLines.map((line) => ({
            ...line,
            clipId: loaded.get(line.text)?.id ?? null,
            durationMs: loaded.get(line.text)?.durationMs ?? null,
          }));
        })(),
        hookPoints: [
          'onCallerTurnEnd: calling/reception-live.ts (openrouter utterance end, gemini-flash-lite final transcript, gemini-live local VAD)',
          'onToolCallStart: reception-conversation onToolCall, Gemini Live toolCall, ai engine AiRunInput.onToolCallStart',
          'onReplyAudioReady: conversation play() and first Gemini Live audio part',
          'onCallerSpeechStart: utterance onStart / interim transcript / Gemini interrupted',
          'onCallEnd: reception-live finish() (logs [silence-killer] call_summary)',
        ],
        instructions: [],
      },
      {
        id: 'guardrail',
        name: 'Guardrail Agent',
        type: 'ai-agent',
        module: 'guardrail',
        model: GUARDRAIL_CONFIG.llm.model,
        maxSteps: 1,
        summary: readmeSummary('guardrail'),
        tools: (contributions.guardrail?.mcpTools ?? []).map(({ name, description }) => ({
          name,
          description: `[MCP] ${description}`,
        })),
        layers: [
          'Layer 1 rules (guardrail/rules.ts, no LLM): injection phrases; abuse/profanity/threat/sexual lists (English + Hindi/Hinglish, Devanagari + romanized); impersonation/scam; off-topic personal use; known-recipient check (owner, verified member phones, business line, staff, customers, leads, inbound contacts); per-business + per-recipient rate limits; quiet hours 09:00–21:00 IST.',
          `Layer 2 classifier (guardrail/classifier.ts): ${GUARDRAIL_CONFIG.llm.model} via OpenRouter, provider sort=price, JSON verdict, ${GUARDRAIL_CONFIG.llm.timeoutMs} ms timeout. Runs on agent input (in parallel with the model) and side-effect actions when rules are inconclusive.`,
          'Failure policy: reads fail open; outbound calls/messages to unknown recipients fail closed.',
        ],
        hookPoints: [
          'ai/engine.ts run(): agent_input check in parallel with runAgent; a block aborts the model and returns safe_reply',
          'ai/adk.ts BusinessTool.execute(): side-effect tools await the verdict (tool_call); tool output scanned for injection (tool_output)',
          'mcp/executor.ts run(): every non-read MCP tool (prepare_*, run_*) checked before its handler (mcp_prepare); read results scanned (tool_output)',
          'mcp/operations.ts commit(): outbound actions re-checked with rules right before execution (mcp_commit)',
          'calling/service.ts startOutboundCall(): purpose + recipient before TTS/dial (outbound_call)',
          'messages/service.ts sendOutbound(): automated WhatsApp/SMS sends (outbound_message)',
          'calling/reception-conversation.ts: each caller turn wrapped as data when injection is detected (call_turn)',
        ],
        instructions: [{ label: 'GUARDRAIL_SYSTEM_PROMPT (classifier)', text: GUARDRAIL_SYSTEM_PROMPT }],
      },
      {
        id: 'ai-answering',
        name: 'AI Call Answering',
        type: 'ai-agent',
        module: 'calling',
        model: null,
        maxSteps: null,
        summary:
          'Interface only (calling/ai-answering.ts AiAnsweringHook). No receptionist agent or prompt is wired in Chintu yet.',
        tools: [],
        instructions: [],
      },
    ];

    const toolkits = [
      ...Object.entries(contributions).map(([module, contribution]) => ({
        id: `mcp:${module}`,
        name: module,
        type: 'mcp-toolkit',
        module,
        summary: readmeSummary(module),
        tools: (contribution.mcpTools as McpRegisteredTool[]).map(describeTool),
        operations: (contribution.mcpOperations ?? []).map((op) => ({
          action: op.action,
          scopes: op.scopes,
        })),
      })),
      {
        id: 'mcp:mcp-call-bridge',
        name: 'mcp-call-bridge',
        type: 'mcp-toolkit',
        module: 'mcp-call-bridge',
        summary: readmeSummary('mcp-call-bridge'),
        tools: [],
        operations: [],
      },
    ];

    res.json({
      model,
      llmProvider: 'openrouter (provider sort: price, require_parameters)',
      agents: aiAgents,
      toolkits,
      coreTools,
      totals: { agents: aiAgents.length, toolkits: toolkits.length, mcpTools: registry.tools.length },
    });
  });

  return router;
}
