ALTER TABLE "BusinessAgent" ADD COLUMN "lastRequestedAt" TIMESTAMP(3);

CREATE INDEX "BusinessAgent_lastRequestedAt_idx" ON "BusinessAgent"("lastRequestedAt");

CREATE TYPE "BusinessAgentUseKind" AS ENUM ('CALL', 'OWNER');
CREATE TYPE "BusinessAgentUseStatus" AS ENUM ('WAITING', 'RESERVED', 'ACTIVE', 'COMPLETED');

CREATE TABLE "BusinessAgentUse" (
    "id" TEXT NOT NULL,
    "businessId" TEXT,
    "generation" INTEGER NOT NULL,
    "kind" "BusinessAgentUseKind" NOT NULL,
    "requestKey" TEXT NOT NULL,
    "status" "BusinessAgentUseStatus" NOT NULL DEFAULT 'WAITING',
    "useToken" TEXT,
    "runtimeLeaseToken" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessAgentUse_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BusinessAgentUse_kind_requestKey_key" ON "BusinessAgentUse"("kind", "requestKey");
CREATE INDEX "BusinessAgentUse_runtime_use_expiry_idx" ON "BusinessAgentUse"("businessId", "generation", "runtimeLeaseToken", "status", "expiresAt");
ALTER TABLE "BusinessAgentUse" ADD CONSTRAINT "BusinessAgentUse_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessAgent"("businessId") ON DELETE SET NULL ON UPDATE CASCADE;
