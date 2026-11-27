CREATE TABLE "CallBridgeFeed" (
    "businessId" TEXT NOT NULL PRIMARY KEY,
    "sourceOrigin" TEXT NOT NULL,
    "externalTenantId" TEXT NOT NULL,
    "expectedPhone" TEXT NOT NULL,
    "scanAnchor" DATETIME,
    "scanCursor" TEXT,
    "coverageFrom" DATETIME,
    "coveredThrough" DATETIME,
    "lastSyncedAt" DATETIME,
    "failureCode" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CallBridgeFeed_expectedPhone_key" ON "CallBridgeFeed"("expectedPhone");
CREATE UNIQUE INDEX "CallBridgeFeed_sourceOrigin_externalTenantId_key" ON "CallBridgeFeed"("sourceOrigin", "externalTenantId");

CREATE TABLE "CallBridgeProjection" (
    "callId" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "externalTenantId" TEXT NOT NULL,
    "externalCallId" TEXT NOT NULL,
    "sourceUpdatedAt" DATETIME NOT NULL,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CallBridgeProjection_businessId_externalTenantId_externalCallId_key" ON "CallBridgeProjection"("businessId", "externalTenantId", "externalCallId");
CREATE INDEX "CallBridgeProjection_businessId_callId_idx" ON "CallBridgeProjection"("businessId", "callId");
