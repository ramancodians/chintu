-- AlterTable
ALTER TABLE "BusinessFeature" ADD COLUMN "setupCompletedAt" DATETIME;

-- CreateTable
CREATE TABLE "CallingSetupRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "submittedByUserId" TEXT NOT NULL,
    "legalBusinessName" TEXT NOT NULL,
    "registrationDocumentType" TEXT NOT NULL,
    "registrationFilePath" TEXT NOT NULL,
    "registrationFileName" TEXT NOT NULL,
    "gstFilePath" TEXT NOT NULL,
    "gstFileName" TEXT NOT NULL,
    "requestedNumber" TEXT,
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "submittedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "CallingSetupRequest_businessId_key" ON "CallingSetupRequest"("businessId");
