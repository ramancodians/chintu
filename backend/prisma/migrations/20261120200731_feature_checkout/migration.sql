-- CreateTable
CREATE TABLE "FeatureOrder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "features" JSONB NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" TEXT NOT NULL DEFAULT 'CREATED',
    "razorpayOrderId" TEXT NOT NULL,
    "razorpayPaymentId" TEXT,
    "paidAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "BusinessFeature" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "featureId" TEXT NOT NULL,
    "paidThrough" DATETIME NOT NULL,
    "lastOrderId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "FeatureOrder_razorpayOrderId_key" ON "FeatureOrder"("razorpayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "FeatureOrder_razorpayPaymentId_key" ON "FeatureOrder"("razorpayPaymentId");

-- CreateIndex
CREATE INDEX "FeatureOrder_businessId_createdAt_idx" ON "FeatureOrder"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "BusinessFeature_businessId_paidThrough_idx" ON "BusinessFeature"("businessId", "paidThrough");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessFeature_businessId_featureId_key" ON "BusinessFeature"("businessId", "featureId");
