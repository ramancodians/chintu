import type { Prisma, PrismaClient } from '../../generated/prisma/client';

/** Either the root client or an interactive-transaction client. */
export type BusinessDb = PrismaClient | Prisma.TransactionClient;

export type BusinessErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'INVALID_STATE'
  | 'POSSIBLE_DUPLICATE'
  | 'SLOT_UNAVAILABLE'
  | 'SCHEDULE_CONFLICT'
  | 'STALE_PREVIEW'
  | 'CONFLICT';

const HTTP_STATUS: Record<BusinessErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  INVALID_STATE: 409,
  POSSIBLE_DUPLICATE: 409,
  SLOT_UNAVAILABLE: 409,
  SCHEDULE_CONFLICT: 409,
  STALE_PREVIEW: 409,
  CONFLICT: 409,
};

/** Domain error; codes match D10's McpDomainError codes so the MCP layer can pass them through. */
export class BusinessError extends Error {
  constructor(
    public readonly code: BusinessErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BusinessError';
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }
}
