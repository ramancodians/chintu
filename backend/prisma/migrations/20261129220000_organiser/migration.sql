-- CreateEnum
CREATE TYPE "ScheduledJobKind" AS ENUM ('ONCE', 'INTERVAL', 'CRON');

-- CreateEnum
CREATE TYPE "ScheduledJobStatus" AS ENUM ('ACTIVE', 'PAUSED', 'DONE');

-- CreateEnum
CREATE TYPE "ScheduledJobRunStatus" AS ENUM ('RUNNING', 'OK', 'SILENT', 'ERROR');

-- CreateTable
CREATE TABLE "ScheduledJob" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "scheduleKind" "ScheduledJobKind" NOT NULL,
    "scheduleExpr" TEXT NOT NULL,
    "scheduleDisplay" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastStatus" "ScheduledJobRunStatus",
    "lastError" TEXT,
    "status" "ScheduledJobStatus" NOT NULL DEFAULT 'ACTIVE',
    "runCount" INTEGER NOT NULL DEFAULT 0,
    "maxRuns" INTEGER,
    "deliver" TEXT NOT NULL DEFAULT 'internal',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduledJobRun" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" "ScheduledJobRunStatus" NOT NULL DEFAULT 'RUNNING',
    "output" TEXT,
    "error" TEXT,
    "delivered" BOOLEAN NOT NULL DEFAULT false,
    "aiRunId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "ScheduledJobRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ScheduledJob_businessId_status_idx" ON "ScheduledJob"("businessId", "status");

-- CreateIndex
CREATE INDEX "ScheduledJobRun_jobId_startedAt_idx" ON "ScheduledJobRun"("jobId", "startedAt");

-- CreateIndex
CREATE INDEX "ScheduledJobRun_businessId_startedAt_idx" ON "ScheduledJobRun"("businessId", "startedAt");

-- AddForeignKey
ALTER TABLE "ScheduledJobRun" ADD CONSTRAINT "ScheduledJobRun_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ScheduledJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
