CREATE TABLE "BusinessReviewLink" (
    "businessId" TEXT NOT NULL PRIMARY KEY,
    "url" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "BusinessKnowledgeEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "visibility" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "BusinessKnowledgeEntry_businessId_key_key" ON "BusinessKnowledgeEntry"("businessId", "key");
CREATE INDEX "BusinessKnowledgeEntry_businessId_active_visibility_idx" ON "BusinessKnowledgeEntry"("businessId", "active", "visibility");

CREATE TABLE "BusinessKnowledgeRevision" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "actorId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "BusinessKnowledgeRevision_entryId_version_key" ON "BusinessKnowledgeRevision"("entryId", "version");
CREATE INDEX "BusinessKnowledgeRevision_businessId_entryId_idx" ON "BusinessKnowledgeRevision"("businessId", "entryId");

CREATE TABLE "WebsiteCallToAction" (
    "businessId" TEXT NOT NULL PRIMARY KEY,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "phone" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "WebsiteInquiry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contact" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "serviceId" TEXT,
    "requestedDate" TEXT,
    "source" TEXT NOT NULL,
    "campaign" TEXT,
    "fingerprint" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "WebsiteInquiry_businessId_createdAt_idx" ON "WebsiteInquiry"("businessId", "createdAt");
CREATE INDEX "WebsiteInquiry_businessId_fingerprint_createdAt_idx" ON "WebsiteInquiry"("businessId", "fingerprint", "createdAt");

CREATE TABLE "GooglePresenceBinding" (
    "businessId" TEXT NOT NULL PRIMARY KEY,
    "account" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "GooglePresenceDraft" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "binding" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "providerRef" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    "completedAt" DATETIME
);
CREATE INDEX "GooglePresenceDraft_businessId_ownerId_expiresAt_idx" ON "GooglePresenceDraft"("businessId", "ownerId", "expiresAt");

CREATE TABLE "GooglePresenceBrowserSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "csrf" TEXT NOT NULL,
    "returnPath" TEXT NOT NULL,
    "stateHash" TEXT,
    "verifier" TEXT,
    "credential" TEXT,
    "expiresAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "GooglePresenceBrowserSession_stateHash_key" ON "GooglePresenceBrowserSession"("stateHash");
CREATE INDEX "GooglePresenceBrowserSession_expiresAt_idx" ON "GooglePresenceBrowserSession"("expiresAt");
