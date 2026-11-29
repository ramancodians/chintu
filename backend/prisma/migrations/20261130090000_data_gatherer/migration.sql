-- CreateEnum
CREATE TYPE "GathererStatus" AS ENUM ('ACTIVE', 'PAUSED', 'OPTED_OUT', 'DONE');

-- CreateEnum
CREATE TYPE "GathererActionType" AS ENUM ('CALL', 'WHATSAPP', 'CALL_TURN', 'CHALLENGE', 'PAUSE', 'RESUME', 'OPT_OUT', 'PERSONA', 'SKIP');

-- CreateEnum
CREATE TYPE "GathererActionStatus" AS ENUM ('SCHEDULED', 'RUNNING', 'SENT', 'COMPLETED', 'SKIPPED', 'CANCELLED', 'FAILED');

-- CreateTable
CREATE TABLE "GathererState" (
    "businessId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "status" "GathererStatus" NOT NULL DEFAULT 'ACTIVE',
    "optedOutAt" TIMESTAMP(3),
    "optedOutVia" TEXT,
    "lastStopAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "pausedBy" TEXT,
    "pauseReason" TEXT,
    "completedAt" TIMESTAMP(3),
    "answers" JSONB NOT NULL DEFAULT '{}',
    "personaUpdatedAt" TIMESTAMP(3),
    "personaHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GathererState_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "GathererAction" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "type" "GathererActionType" NOT NULL,
    "status" "GathererActionStatus" NOT NULL DEFAULT 'SCHEDULED',
    "scheduledAt" TIMESTAMP(3),
    "executedAt" TIMESTAMP(3),
    "reason" TEXT NOT NULL,
    "targetItems" JSONB NOT NULL DEFAULT '[]',
    "outcome" TEXT,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "actor" TEXT NOT NULL DEFAULT 'gatherer',
    "callId" TEXT,
    "messageId" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GathererAction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GathererState_status_idx" ON "GathererState"("status");

-- CreateIndex
CREATE INDEX "GathererAction_businessId_createdAt_idx" ON "GathererAction"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "GathererAction_businessId_type_executedAt_idx" ON "GathererAction"("businessId", "type", "executedAt");

-- CreateIndex
CREATE INDEX "GathererAction_status_scheduledAt_idx" ON "GathererAction"("status", "scheduledAt");

-- CreateIndex
CREATE INDEX "GathererAction_callId_idx" ON "GathererAction"("callId");

