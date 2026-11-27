-- CreateTable
CREATE TABLE "BusinessSpecialHours" (
    "businessId" TEXT NOT NULL,
    "localDate" TEXT NOT NULL,
    "windows" JSONB NOT NULL,
    "notice" TEXT,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("businessId", "localDate")
);

-- CreateTable
CREATE TABLE "OwnerLocation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "address" TEXT,
    "weeklyHours" JSONB NOT NULL,
    "resources" JSONB NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OwnerFieldJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "bookingId" TEXT,
    "locationId" TEXT,
    "resourceId" TEXT,
    "staffId" TEXT,
    "address" TEXT,
    "startsAt" DATETIME NOT NULL,
    "endsAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ASSIGNED',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OwnerOrder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "customerId" TEXT,
    "items" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OwnerStockItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "reorderLevel" INTEGER NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OwnerPurchaseOrder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "supplier" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "note" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "OwnerClass" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "locationId" TEXT,
    "startsAt" DATETIME NOT NULL,
    "endsAt" DATETIME NOT NULL,
    "capacity" INTEGER NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OwnerClassAttendee" (
    "classId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("classId", "customerId"),
    CONSTRAINT "OwnerClassAttendee_classId_fkey" FOREIGN KEY ("classId") REFERENCES "OwnerClass" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OwnerCustomerMembership" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "planName" TEXT NOT NULL,
    "startsAt" DATETIME NOT NULL,
    "endsAt" DATETIME NOT NULL,
    "includedVisits" INTEGER,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OwnerMarketingAction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "command" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "externalId" TEXT,
    "evidence" JSONB,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "OwnerLocation_businessId_name_idx" ON "OwnerLocation"("businessId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "OwnerFieldJob_bookingId_key" ON "OwnerFieldJob"("bookingId");

-- CreateIndex
CREATE INDEX "OwnerFieldJob_businessId_startsAt_idx" ON "OwnerFieldJob"("businessId", "startsAt");

-- CreateIndex
CREATE INDEX "OwnerFieldJob_businessId_locationId_resourceId_startsAt_idx" ON "OwnerFieldJob"("businessId", "locationId", "resourceId", "startsAt");

-- CreateIndex
CREATE INDEX "OwnerFieldJob_businessId_staffId_startsAt_idx" ON "OwnerFieldJob"("businessId", "staffId", "startsAt");

-- CreateIndex
CREATE INDEX "OwnerOrder_businessId_status_createdAt_idx" ON "OwnerOrder"("businessId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OwnerOrder_businessId_source_orderNumber_key" ON "OwnerOrder"("businessId", "source", "orderNumber");

-- CreateIndex
CREATE UNIQUE INDEX "OwnerStockItem_businessId_sku_key" ON "OwnerStockItem"("businessId", "sku");

-- CreateIndex
CREATE INDEX "OwnerPurchaseOrder_businessId_createdAt_idx" ON "OwnerPurchaseOrder"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "OwnerClass_businessId_startsAt_idx" ON "OwnerClass"("businessId", "startsAt");

-- CreateIndex
CREATE INDEX "OwnerClassAttendee_customerId_idx" ON "OwnerClassAttendee"("customerId");

-- CreateIndex
CREATE INDEX "OwnerCustomerMembership_businessId_endsAt_idx" ON "OwnerCustomerMembership"("businessId", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "OwnerCustomerMembership_businessId_customerId_planName_key" ON "OwnerCustomerMembership"("businessId", "customerId", "planName");

-- CreateIndex
CREATE INDEX "OwnerMarketingAction_businessId_channel_createdAt_idx" ON "OwnerMarketingAction"("businessId", "channel", "createdAt");
