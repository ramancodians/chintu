CREATE TYPE "BusinessReceptionFormStatus" AS ENUM ('DRAFT', 'SUBMITTED');

CREATE TABLE "BusinessReceptionFormRevision" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "formVersion" INTEGER NOT NULL,
    "variants" JSONB NOT NULL,
    "choiceLists" JSONB NOT NULL,
    "publishedByUserId" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BusinessReceptionFormRevision_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BusinessReceptionFormSelection" (
    "businessId" TEXT NOT NULL,
    "formRevisionId" TEXT NOT NULL,
    "selectedByUserId" TEXT NOT NULL,
    CONSTRAINT "BusinessReceptionFormSelection_pkey" PRIMARY KEY ("businessId")
);

CREATE TABLE "BusinessReceptionFormIntake" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "formRevisionId" TEXT NOT NULL,
    "callUseId" TEXT NOT NULL,
    "callBindingHash" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "answers" JSONB NOT NULL,
    "status" "BusinessReceptionFormStatus" NOT NULL DEFAULT 'DRAFT',
    "receiptId" TEXT,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessReceptionFormIntake_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BusinessReceptionFormRevision_businessId_id_key" ON "BusinessReceptionFormRevision"("businessId", "id");
CREATE UNIQUE INDEX "BusinessReceptionFormRevision_business_form_version_key" ON "BusinessReceptionFormRevision"("businessId", "formId", "formVersion");
CREATE UNIQUE INDEX "BusinessReceptionFormIntake_callUseId_key" ON "BusinessReceptionFormIntake"("callUseId");
CREATE UNIQUE INDEX "BusinessReceptionFormIntake_receiptId_key" ON "BusinessReceptionFormIntake"("receiptId");
CREATE INDEX "BusinessReceptionFormIntake_business_status_submitted_idx" ON "BusinessReceptionFormIntake"("businessId", "status", "submittedAt");

ALTER TABLE "BusinessReceptionFormRevision" ADD CONSTRAINT "BusinessReceptionFormRevision_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessAgent"("businessId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionFormSelection" ADD CONSTRAINT "BusinessReceptionFormSelection_businessId_formRevisionId_fkey"
    FOREIGN KEY ("businessId", "formRevisionId") REFERENCES "BusinessReceptionFormRevision"("businessId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionFormIntake" ADD CONSTRAINT "BusinessReceptionFormIntake_businessId_formRevisionId_fkey"
    FOREIGN KEY ("businessId", "formRevisionId") REFERENCES "BusinessReceptionFormRevision"("businessId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionFormIntake" ADD CONSTRAINT "BusinessReceptionFormIntake_callUseId_fkey"
    FOREIGN KEY ("callUseId") REFERENCES "BusinessAgentUse"("id") ON DELETE CASCADE ON UPDATE CASCADE;
