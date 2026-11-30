CREATE TYPE "BusinessReceptionBookingStatus" AS ENUM ('PREPARED', 'CANCELLED', 'BOOKED');

CREATE TABLE "BusinessReceptionBookingPolicy" (
    "businessId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "serviceIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessReceptionBookingPolicy_pkey" PRIMARY KEY ("businessId")
);

CREATE TABLE "BusinessReceptionBookingOperation" (
    "useId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "callBindingHash" TEXT NOT NULL,
    "policyVersion" INTEGER NOT NULL,
    "serviceId" TEXT NOT NULL,
    "serviceName" TEXT NOT NULL,
    "durationMinutes" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "timezone" TEXT NOT NULL,
    "customerName" TEXT,
    "status" "BusinessReceptionBookingStatus" NOT NULL DEFAULT 'PREPARED',
    "bookingId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BusinessReceptionBookingOperation_pkey" PRIMARY KEY ("useId")
);

CREATE UNIQUE INDEX "BusinessReceptionBookingOperation_operationId_key" ON "BusinessReceptionBookingOperation"("operationId");
CREATE UNIQUE INDEX "BusinessReceptionBookingOperation_bookingId_key" ON "BusinessReceptionBookingOperation"("bookingId");
ALTER TABLE "BusinessReceptionBookingPolicy" ADD CONSTRAINT "BusinessReceptionBookingPolicy_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessAgent"("businessId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionBookingOperation" ADD CONSTRAINT "BusinessReceptionBookingOperation_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessAgent"("businessId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessReceptionBookingOperation" ADD CONSTRAINT "BusinessReceptionBookingOperation_useId_fkey"
    FOREIGN KEY ("useId") REFERENCES "BusinessAgentUse"("id") ON DELETE CASCADE ON UPDATE CASCADE;
