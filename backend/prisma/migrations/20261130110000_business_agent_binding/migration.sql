CREATE TYPE "BusinessAgentStatus" AS ENUM ('QUEUED', 'STARTING', 'READY', 'FAILED');

CREATE TABLE "BusinessAgent" (
    "businessId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "profileName" TEXT NOT NULL,
    "profileVersion" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "status" "BusinessAgentStatus" NOT NULL DEFAULT 'QUEUED',
    "readyAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessAgent_pkey" PRIMARY KEY ("businessId")
);

CREATE UNIQUE INDEX "BusinessAgent_profileName_key" ON "BusinessAgent"("profileName");
CREATE INDEX "BusinessAgent_status_updatedAt_idx" ON "BusinessAgent"("status", "updatedAt");
ALTER TABLE "BusinessAgent" ADD CONSTRAINT "BusinessAgent_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
