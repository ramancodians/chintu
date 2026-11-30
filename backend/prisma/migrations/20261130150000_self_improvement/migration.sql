-- Self-Improving Agent: additive only (2 new tables + indexes).
-- CreateTable
CREATE TABLE "SelfImprovementRun" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION,
    "changesApplied" INTEGER NOT NULL DEFAULT 0,
    "changesProposed" INTEGER NOT NULL DEFAULT 0,
    "changesDropped" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SelfImprovementRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SelfImprovementChange" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "targetRef" TEXT NOT NULL,
    "before" TEXT,
    "after" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "category" TEXT NOT NULL,
    "sensitive" TEXT[],
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,

    CONSTRAINT "SelfImprovementChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SelfImprovementRun_businessId_startedAt_idx" ON "SelfImprovementRun"("businessId", "startedAt");

-- CreateIndex
CREATE INDEX "SelfImprovementRun_startedAt_idx" ON "SelfImprovementRun"("startedAt");

-- CreateIndex
CREATE INDEX "SelfImprovementChange_businessId_createdAt_idx" ON "SelfImprovementChange"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "SelfImprovementChange_businessId_status_createdAt_idx" ON "SelfImprovementChange"("businessId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "SelfImprovementChange_runId_idx" ON "SelfImprovementChange"("runId");
