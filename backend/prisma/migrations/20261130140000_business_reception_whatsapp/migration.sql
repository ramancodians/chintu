CREATE TYPE "BusinessReceptionWhatsAppStatus" AS ENUM ('PENDING', 'DISPATCHING', 'ACCEPTED', 'REJECTED', 'UNCERTAIN');

CREATE TABLE "BusinessReceptionWhatsAppAsset" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "formRevisionId" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "flowId" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "templateLanguage" TEXT NOT NULL,
    "approvalFingerprint" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessReceptionWhatsAppAsset_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BusinessReceptionWhatsAppHandoff" (
    "id" TEXT NOT NULL,
    "intakeId" TEXT NOT NULL,
    "expectedRevision" INTEGER NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "assetFingerprint" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "status" "BusinessReceptionWhatsAppStatus" NOT NULL DEFAULT 'PENDING',
    "attemptToken" TEXT,
    "claimExpiresAt" TIMESTAMP(3),
    "providerMessageId" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessReceptionWhatsAppHandoff_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BusinessReceptionWhatsAppAsset_tenant_revision_locale_key" ON "BusinessReceptionWhatsAppAsset"("businessId", "formRevisionId", "language");
CREATE UNIQUE INDEX "BusinessReceptionWhatsAppHandoff_intakeId_key" ON "BusinessReceptionWhatsAppHandoff"("intakeId");
CREATE UNIQUE INDEX "BusinessReceptionWhatsAppHandoff_tokenHash_key" ON "BusinessReceptionWhatsAppHandoff"("tokenHash");
CREATE UNIQUE INDEX "BusinessReceptionWhatsAppHandoff_providerMessageId_key" ON "BusinessReceptionWhatsAppHandoff"("providerMessageId");
CREATE INDEX "BusinessReceptionWhatsAppHandoff_status_created_idx" ON "BusinessReceptionWhatsAppHandoff"("status", "createdAt");
CREATE INDEX "BusinessReceptionWhatsAppHandoff_status_claim_idx" ON "BusinessReceptionWhatsAppHandoff"("status", "claimExpiresAt");

ALTER TABLE "BusinessReceptionWhatsAppAsset" ADD CONSTRAINT "BusinessReceptionWhatsAppAsset_businessId_formRevisionId_fkey"
    FOREIGN KEY ("businessId", "formRevisionId") REFERENCES "BusinessReceptionFormRevision"("businessId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionWhatsAppHandoff" ADD CONSTRAINT "BusinessReceptionWhatsAppHandoff_intakeId_fkey"
    FOREIGN KEY ("intakeId") REFERENCES "BusinessReceptionFormIntake"("id") ON DELETE CASCADE ON UPDATE CASCADE;
