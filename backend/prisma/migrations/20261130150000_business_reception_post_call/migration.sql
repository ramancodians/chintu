CREATE TYPE "BusinessReceptionRecordingConsent" AS ENUM ('NOT_REQUESTED', 'PENDING', 'ACCEPTED', 'DECLINED');
CREATE TYPE "BusinessReceptionCaptureStatus" AS ENUM ('NONE', 'CAPTURING', 'RECORDED', 'UNAVAILABLE');
CREATE TYPE "BusinessReceptionPostCallJobStatus" AS ENUM ('NONE', 'PENDING', 'PROCESSING', 'COMPLETE', 'FAILED');

CREATE TABLE "BusinessReceptionRecordingPolicy" (
    "businessId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "modelLevel" TEXT NOT NULL DEFAULT 'fast',
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessReceptionRecordingPolicy_pkey" PRIMARY KEY ("businessId")
);

CREATE TABLE "BusinessReceptionPostCall" (
    "callId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "useId" TEXT NOT NULL,
    "callBindingHash" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "profileName" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "receptionPolicyVersion" INTEGER NOT NULL,
    "recordingPolicyVersion" INTEGER,
    "modelLevel" TEXT NOT NULL DEFAULT 'fast',
    "consentStatus" "BusinessReceptionRecordingConsent" NOT NULL DEFAULT 'NOT_REQUESTED',
    "consentAt" TIMESTAMP(3),
    "language" TEXT,
    "captureStatus" "BusinessReceptionCaptureStatus" NOT NULL DEFAULT 'NONE',
    "recordingId" TEXT,
    "recordingFingerprint" TEXT,
    "recordingDurationMs" INTEGER,
    "recordingTruncated" BOOLEAN NOT NULL DEFAULT false,
    "jobStatus" "BusinessReceptionPostCallJobStatus" NOT NULL DEFAULT 'NONE',
    "jobAttempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "jobLeaseToken" TEXT,
    "jobLeaseExpiresAt" TIMESTAMP(3),
    "receiptId" TEXT,
    "receipt" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessReceptionPostCall_pkey" PRIMARY KEY ("callId")
);

CREATE UNIQUE INDEX "BusinessReceptionPostCall_useId_key" ON "BusinessReceptionPostCall"("useId");
CREATE UNIQUE INDEX "BusinessReceptionPostCall_recordingId_key" ON "BusinessReceptionPostCall"("recordingId");
CREATE UNIQUE INDEX "BusinessReceptionPostCall_receiptId_key" ON "BusinessReceptionPostCall"("receiptId");
CREATE INDEX "BusinessReceptionPostCall_tenant_created_idx" ON "BusinessReceptionPostCall"("businessId", "createdAt");
CREATE INDEX "BusinessReceptionPostCall_job_due_idx" ON "BusinessReceptionPostCall"("jobStatus", "nextAttemptAt", "jobLeaseExpiresAt");

ALTER TABLE "BusinessReceptionRecordingPolicy" ADD CONSTRAINT "BusinessReceptionRecordingPolicy_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessAgent"("businessId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionPostCall" ADD CONSTRAINT "BusinessReceptionPostCall_callId_fkey"
    FOREIGN KEY ("callId") REFERENCES "Call"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionPostCall" ADD CONSTRAINT "BusinessReceptionPostCall_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessAgent"("businessId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionPostCall" ADD CONSTRAINT "BusinessReceptionPostCall_useId_fkey"
    FOREIGN KEY ("useId") REFERENCES "BusinessAgentUse"("id") ON DELETE CASCADE ON UPDATE CASCADE;
