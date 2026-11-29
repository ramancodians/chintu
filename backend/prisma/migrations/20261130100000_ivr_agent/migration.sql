-- CreateTable
CREATE TABLE "IvrFormLog" (
    "id" UUID NOT NULL,
    "formId" UUID NOT NULL,
    "callId" VARCHAR(64) NOT NULL,
    "businessId" VARCHAR(64),
    "path" VARCHAR(16) NOT NULL,
    "formType" VARCHAR(16) NOT NULL,
    "question" VARCHAR(300) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "reserved" VARCHAR(16),
    "reason" VARCHAR(32),
    "value" JSONB,
    "label" VARCHAR(120),
    "digits" VARCHAR(32) NOT NULL,
    "attempts" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IvrFormLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IvrFormLog_formId_key" ON "IvrFormLog"("formId");

-- CreateIndex
CREATE INDEX "IvrFormLog_callId_createdAt_idx" ON "IvrFormLog"("callId", "createdAt");

-- CreateIndex
CREATE INDEX "IvrFormLog_businessId_createdAt_idx" ON "IvrFormLog"("businessId", "createdAt");
