/**
 * MCP tools for the business profiler: read a public-data profile of a Google place, or start building one.
 * The profile holds only public information (Google Places, the business's website, public listings).
 * Starting a run calls Google Places and, when configured, the AI provider (metered externally).
 */
import { z } from 'zod';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpInputSchema,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import { BusinessProfilerError, getBusinessProfiler, linkableBusinessId } from './service';

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

const placeId = z.string().min(10).max(512).describe('Google Place ID (Places API), e.g. ChIJ...');
const schemas = {
  get_business_profile: z.object({ place_id: placeId }).strict(),
  run_business_profiler: z
    .object({
      place_id: placeId,
      refresh: z.boolean().default(false).describe('Re-gather even if a profile already exists.'),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(90)
        .default(0)
        .describe('Wait up to this long for the result.'),
    })
    .strict(),
};

async function asDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof BusinessProfilerError)
      throw new McpDomainError(
        error.status === 400 ? 'INVALID_ARGUMENT' : error.status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE',
        error.message,
      );
    throw error;
  }
}

async function getProfile(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:business:read');
  const input = schemas.get_business_profile.parse(args);
  return asDomain(async () => {
    const profile = await getBusinessProfiler(ctx.prisma).get(input.place_id);
    if (!profile)
      throw new McpDomainError('NOT_FOUND', 'No profile for that place yet. Run run_business_profiler.');
    return { profile } as JsonObject;
  });
}

async function runProfiler(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:business:read');
  requireMcpScope(ctx.principal, 'biz:ai:use');
  const input = schemas.run_business_profiler.parse(args);
  return asDomain(async () => {
    const service = getBusinessProfiler(ctx.prisma);
    const businessId = await linkableBusinessId(ctx.prisma, ctx.principal.businessId, input.place_id);
    const { started } = await service.start({
      placeId: input.place_id,
      refresh: input.refresh,
      userId: ctx.principal.subjectUserId,
      businessId,
      creditBusinessId: ctx.principal.businessId,
      channel: 'mcp',
    });
    if (input.wait_seconds > 0) await service.waitFor(input.place_id.trim(), input.wait_seconds * 1_000);
    const profile = await service.get(input.place_id);
    return { started, profile } as JsonObject;
  });
}

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'get_business_profile',
    description:
      'Return the public-data business profile built for a Google Place ID (name, category, address, phones, emails, website, socials, hours, services, people, rating, listings) with the source URL and confidence of each field, plus its status (PENDING, RUNNING, DONE, FAILED).',
    scope: 'biz:business:read',
    inputSchema: inputSchema(schemas.get_business_profile),
    annotations: {
      title: 'Get business profile',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: getProfile,
  },
  {
    name: 'run_business_profiler',
    description:
      'Start building (or return) the public-data profile for a Google Place ID from Google Places, the business website and public listings. Requires a place id; a business name is not accepted. Returns the current status; set wait_seconds to wait for completion. Calls external services.',
    scope: 'biz:ai:use',
    requiredScopes: ['biz:business:read'],
    inputSchema: inputSchema(schemas.run_business_profiler),
    annotations: {
      title: 'Run business profiler',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: runProfiler,
  },
];
