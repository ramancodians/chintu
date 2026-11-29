CREATE TYPE "AuditSource" AS ENUM ('admin', 'mcp', 'agent');
CREATE TYPE "AuditOutcome" AS ENUM ('success', 'failure', 'denied');

CREATE TABLE "AuditEvent" (
    "id" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" "AuditSource" NOT NULL,
    "action" VARCHAR(64) NOT NULL,
    "outcome" "AuditOutcome" NOT NULL,
    "actorUserId" VARCHAR(64),
    "businessId" VARCHAR(64),
    "targetType" VARCHAR(64),
    "targetId" VARCHAR(64),
    "requestId" VARCHAR(64),
    "durationMs" INTEGER,
    "errorCode" VARCHAR(64),

    CONSTRAINT "AuditEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AuditEvent_createdAt_id_idx" ON "AuditEvent"("createdAt", "id");
CREATE INDEX "AuditEvent_source_createdAt_id_idx" ON "AuditEvent"("source", "createdAt", "id");
CREATE INDEX "AuditEvent_actorUserId_createdAt_id_idx" ON "AuditEvent"("actorUserId", "createdAt", "id");
CREATE INDEX "AuditEvent_businessId_createdAt_id_idx" ON "AuditEvent"("businessId", "createdAt", "id");
