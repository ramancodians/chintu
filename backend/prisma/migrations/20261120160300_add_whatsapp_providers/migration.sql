-- CreateTable
CREATE TABLE "WhatsAppWebSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QR_PENDING',
    "credsCiphertext" TEXT,
    "connectedAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "WhatsAppWebAuthKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "WhatsAppWebAuthKey_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "WhatsAppWebSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "WhatsAppAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "displayPhoneNumber" TEXT,
    "verifiedName" TEXT,
    "tokenCiphertext" TEXT NOT NULL,
    "tokenExpiresAt" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "metadata" JSONB,
    "connectedAt" DATETIME,
    "disconnectedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppWebSession_businessId_key" ON "WhatsAppWebSession"("businessId");

-- CreateIndex
CREATE INDEX "WhatsAppWebAuthKey_sessionId_category_idx" ON "WhatsAppWebAuthKey"("sessionId", "category");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppWebAuthKey_sessionId_category_keyId_key" ON "WhatsAppWebAuthKey"("sessionId", "category", "keyId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppAccount_phoneNumberId_key" ON "WhatsAppAccount"("phoneNumberId");

-- CreateIndex
CREATE INDEX "WhatsAppAccount_businessId_status_idx" ON "WhatsAppAccount"("businessId", "status");

-- CreateIndex
CREATE INDEX "WhatsAppAccount_wabaId_idx" ON "WhatsAppAccount"("wabaId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppAccount_businessId_wabaId_phoneNumberId_key" ON "WhatsAppAccount"("businessId", "wabaId", "phoneNumberId");
