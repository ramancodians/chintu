CREATE TABLE "AiCreditAccount" (
    "businessId" TEXT NOT NULL PRIMARY KEY,
    "availableCredits" INTEGER NOT NULL DEFAULT 0,
    "heldCredits" INTEGER NOT NULL DEFAULT 0,
    "grantedCredits" INTEGER NOT NULL DEFAULT 0,
    "spentCredits" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiCreditAccount_nonnegative" CHECK (
        "availableCredits" >= 0 AND "heldCredits" >= 0 AND "grantedCredits" >= 0 AND "spentCredits" >= 0
    ),
    CONSTRAINT "AiCreditAccount_conservation" CHECK (
        "grantedCredits" = "availableCredits" + "heldCredits" + "spentCredits"
    )
);

CREATE TABLE "AiCreditJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "requestFingerprint" TEXT,
    "priceVersion" TEXT NOT NULL,
    "priceSnapshot" JSONB,
    "maxCredits" INTEGER NOT NULL,
    "chargedCredits" INTEGER,
    "deliveredUnits" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "result" JSONB,
    "resolvedBy" TEXT,
    "resolutionReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "settledAt" DATETIME,
    CONSTRAINT "AiCreditJob_amounts" CHECK (
        "maxCredits" >= 0 AND ("deliveredUnits" IS NULL OR "deliveredUnits" >= 0)
    ),
    CONSTRAINT "AiCreditJob_settlement_state" CHECK (
        ("status" = 'pending' AND "chargedCredits" IS NULL AND "settledAt" IS NULL) OR
        ("status" = 'succeeded' AND "chargedCredits" IS NOT NULL AND "chargedCredits" BETWEEN 0 AND "maxCredits" AND "settledAt" IS NOT NULL) OR
        ("status" = 'failed' AND "chargedCredits" IS NOT NULL AND "chargedCredits" = 0 AND "settledAt" IS NOT NULL)
    )
);

CREATE TABLE "AiCreditMovement" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "jobId" TEXT,
    "kind" TEXT NOT NULL,
    "credits" INTEGER NOT NULL,
    "availableDelta" INTEGER NOT NULL,
    "heldDelta" INTEGER NOT NULL,
    "actorId" TEXT NOT NULL,
    "reason" TEXT,
    "requestKey" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiCreditMovement_businessId_jobId_fkey" FOREIGN KEY ("businessId", "jobId") REFERENCES "AiCreditJob" ("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "AiCreditMovement_amounts" CHECK (
        "credits" >= 0 AND (
            ("kind" = 'grant' AND "jobId" IS NULL AND "requestKey" IS NOT NULL AND "credits" > 0 AND "availableDelta" = "credits" AND "heldDelta" = 0) OR
            ("kind" = 'hold' AND "jobId" IS NOT NULL AND "availableDelta" = -"credits" AND "heldDelta" = "credits") OR
            ("kind" = 'settle' AND "jobId" IS NOT NULL AND "availableDelta" = 0 AND "heldDelta" = -"credits") OR
            ("kind" = 'release' AND "jobId" IS NOT NULL AND "credits" > 0 AND "availableDelta" = "credits" AND "heldDelta" = -"credits")
        )
    )
);

CREATE TABLE "AiCreditCost" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "attemptKey" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "payer" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "costMicros" INTEGER,
    "currency" TEXT,
    "model" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cachedInputTokens" INTEGER,
    "reasoningTokens" INTEGER,
    "units" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiCreditCost_businessId_jobId_fkey" FOREIGN KEY ("businessId", "jobId") REFERENCES "AiCreditJob" ("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "AiCreditCost_amounts" CHECK (
        ("status" = 'unknown' AND "costMicros" IS NULL) OR
        ("status" = 'zero' AND "costMicros" IS NOT NULL AND "costMicros" = 0) OR
        ("status" IN ('reported', 'estimated') AND "costMicros" IS NOT NULL AND "costMicros" >= 0 AND "currency" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "AiCreditJob_businessId_id_key" ON "AiCreditJob"("businessId", "id");
CREATE UNIQUE INDEX "AiCreditJob_businessId_requestKey_key" ON "AiCreditJob"("businessId", "requestKey");
CREATE INDEX "AiCreditJob_businessId_status_createdAt_id_idx" ON "AiCreditJob"("businessId", "status", "createdAt", "id");
CREATE UNIQUE INDEX "AiCreditMovement_businessId_kind_requestKey_key" ON "AiCreditMovement"("businessId", "kind", "requestKey");
CREATE UNIQUE INDEX "AiCreditMovement_jobId_kind_key" ON "AiCreditMovement"("jobId", "kind");
CREATE INDEX "AiCreditMovement_businessId_createdAt_id_idx" ON "AiCreditMovement"("businessId", "createdAt", "id");
CREATE UNIQUE INDEX "AiCreditCost_businessId_jobId_attemptKey_key" ON "AiCreditCost"("businessId", "jobId", "attemptKey");
CREATE INDEX "AiCreditCost_businessId_jobId_createdAt_idx" ON "AiCreditCost"("businessId", "jobId", "createdAt");
