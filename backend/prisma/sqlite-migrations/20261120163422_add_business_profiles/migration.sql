-- CreateTable
CREATE TABLE "BusinessProfile" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "placeId" TEXT NOT NULL,
    "businessId" TEXT,
    "requestedByUserId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "error" TEXT,
    "name" TEXT,
    "industry" TEXT,
    "category" TEXT,
    "description" TEXT,
    "address" JSONB,
    "lat" REAL,
    "lng" REAL,
    "phones" JSONB NOT NULL DEFAULT [],
    "emails" JSONB NOT NULL DEFAULT [],
    "website" TEXT,
    "socials" JSONB,
    "hours" JSONB,
    "services" JSONB NOT NULL DEFAULT [],
    "people" JSONB NOT NULL DEFAULT [],
    "rating" REAL,
    "reviewCount" INTEGER,
    "establishedYear" INTEGER,
    "businessStatus" TEXT,
    "googleMapsUrl" TEXT,
    "listings" JSONB NOT NULL DEFAULT [],
    "photos" JSONB NOT NULL DEFAULT [],
    "sources" JSONB NOT NULL DEFAULT [],
    "fieldSources" JSONB,
    "meta" JSONB,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "BusinessProfile_placeId_key" ON "BusinessProfile"("placeId");

-- CreateIndex
CREATE INDEX "BusinessProfile_businessId_idx" ON "BusinessProfile"("businessId");

-- CreateIndex
CREATE INDEX "BusinessProfile_status_idx" ON "BusinessProfile"("status");
