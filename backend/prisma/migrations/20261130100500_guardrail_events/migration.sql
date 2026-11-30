-- CreateTable
CREATE TABLE "GuardrailEvent" (
    "id" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "businessId" VARCHAR(64) NOT NULL,
    "actorType" VARCHAR(16) NOT NULL,
    "actorUserId" VARCHAR(64),
    "actorAgentId" VARCHAR(64),
    "stage" VARCHAR(32) NOT NULL,
    "verdict" VARCHAR(8) NOT NULL,
    "categories" TEXT[],
    "reason" VARCHAR(500) NOT NULL,
    "excerpt" VARCHAR(300) NOT NULL,
    "toolName" VARCHAR(64),
    "layer" VARCHAR(16) NOT NULL,
    "latencyMs" INTEGER NOT NULL,

    CONSTRAINT "GuardrailEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GuardrailEvent_businessId_createdAt_idx" ON "GuardrailEvent"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "GuardrailEvent_businessId_verdict_createdAt_idx" ON "GuardrailEvent"("businessId", "verdict", "createdAt");
