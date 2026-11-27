import { z } from 'zod';
import { McpDomainError, type McpInputSchema } from '../mcp/contracts';

export const idempotencyKey = z.string().trim().min(8).max(200).optional();
export const text = (max: number) => z.string().trim().min(1).max(max);

export function schema(input: z.ZodObject): McpInputSchema {
  const { properties, required } = z.toJSONSchema(input, { io: 'input' });
  return {
    type: 'object',
    properties: properties ?? {},
    ...(Array.isArray(required) && required.length ? { required: required as string[] } : {}),
    additionalProperties: false,
  };
}

export function requireCurrent(actual: number | string | null, expected: number | string | null) {
  if (actual !== expected)
    throw new McpDomainError('STALE_PREVIEW', 'This record has changed. Review a fresh preview.');
}

export function httpsUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url;
  } catch {
    // Invalid or relative URL.
  }
  return null;
}

export const calendarDate = z.iso.date();
