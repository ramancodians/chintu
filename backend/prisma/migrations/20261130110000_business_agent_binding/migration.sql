CREATE TYPE "BusinessAgentStatus" AS ENUM ('QUEUED', 'STARTING', 'READY', 'FAILED');

CREATE TABLE "BusinessAgent" (
    "businessId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "profileName" TEXT NOT NULL,
    "profileVersion" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "status" "BusinessAgentStatus" NOT NULL DEFAULT 'QUEUED',
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "retryAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessAgent_pkey" PRIMARY KEY ("businessId")
);

CREATE UNIQUE INDEX "BusinessAgent_profileName_key" ON "BusinessAgent"("profileName");
CREATE INDEX "BusinessAgent_status_updatedAt_idx" ON "BusinessAgent"("status", "updatedAt");
ALTER TABLE "BusinessAgent" ADD CONSTRAINT "BusinessAgent_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Queue previously onboarded, verified businesses with the same profile key used by onboarding.
INSERT INTO "BusinessAgent" ("businessId", "ownerUserId", "profileName", "profileVersion", "updatedAt")
SELECT business."id", business."userId",
       'chintu-business-' || left(encode(sha256(
         convert_to('chintu-business-hermes/v1', 'UTF8') || decode('00', 'hex') ||
         convert_to(business."id", 'UTF8')
       ), 'hex'), 32),
       1, statement_timestamp() AT TIME ZONE 'UTC'
FROM "Business" business
JOIN "User" owner ON owner."id" = business."userId" AND owner."isVerified"
WHERE business."onboardedAt" IS NOT NULL
  AND business."id" ~ '^[a-zA-Z0-9_-]{1,128}$';
