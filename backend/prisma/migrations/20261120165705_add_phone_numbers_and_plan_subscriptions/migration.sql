-- CreateTable
CREATE TABLE "BusinessPhoneNumber" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "numberType" TEXT,
    "region" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PROVISIONING',
    "monthlyRentalRate" TEXT,
    "providerAppId" TEXT,
    "purchasedByUserId" TEXT NOT NULL,
    "activatedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "BusinessPlanSubscription" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'CREATED',
    "razorpaySubscriptionId" TEXT,
    "amountMinor" INTEGER,
    "currency" TEXT,
    "paidFrom" DATETIME,
    "paidThrough" DATETIME,
    "cancelledAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "BusinessPhoneNumber_businessId_key" ON "BusinessPhoneNumber"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessPhoneNumber_phoneNumber_key" ON "BusinessPhoneNumber"("phoneNumber");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessPlanSubscription_razorpaySubscriptionId_key" ON "BusinessPlanSubscription"("razorpaySubscriptionId");

-- CreateIndex
CREATE INDEX "BusinessPlanSubscription_businessId_paidThrough_idx" ON "BusinessPlanSubscription"("businessId", "paidThrough");
