CREATE TABLE "SalesLead" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "contactName" TEXT,
    "customerId" TEXT,
    "conversationId" TEXT,
    "messageId" TEXT,
    "websiteInquiryId" TEXT,
    "serviceId" TEXT,
    "source" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'NEW',
    "bookingId" TEXT,
    "assignedUserId" TEXT,
    "nextStep" TEXT,
    "followUpAt" DATETIME,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "SalesTask" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT,
    "assignedUserId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "dueAt" DATETIME,
    "leadId" TEXT,
    "customerId" TEXT,
    "conversationId" TEXT,
    "bookingId" TEXT,
    "callId" TEXT,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "SalesQuote" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "leadId" TEXT,
    "bookingId" TEXT,
    "title" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "validUntil" DATETIME,
    "acceptedAt" DATETIME,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "SalesInvoice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "quoteId" TEXT,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "leadId" TEXT,
    "bookingId" TEXT,
    "sellerName" TEXT NOT NULL,
    "sellerTaxId" TEXT,
    "title" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "issuedAt" DATETIME NOT NULL,
    "dueAt" DATETIME,
    "createdBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "SalesInvoicePayment" (
    "businessId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("businessId", "paymentId"),
    CONSTRAINT "SalesInvoicePayment_businessId_invoiceId_fkey" FOREIGN KEY ("businessId", "invoiceId") REFERENCES "SalesInvoice" ("businessId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "SalesInvoiceCounter" (
    "businessId" TEXT NOT NULL PRIMARY KEY,
    "lastSeq" INTEGER NOT NULL
);

CREATE UNIQUE INDEX "SalesLead_businessId_messageId_key" ON "SalesLead"("businessId", "messageId");
CREATE UNIQUE INDEX "SalesLead_businessId_websiteInquiryId_key" ON "SalesLead"("businessId", "websiteInquiryId");
CREATE INDEX "SalesLead_businessId_stage_followUpAt_idx" ON "SalesLead"("businessId", "stage", "followUpAt");
CREATE INDEX "SalesLead_businessId_conversationId_stage_idx" ON "SalesLead"("businessId", "conversationId", "stage");
CREATE INDEX "SalesLead_businessId_customerId_createdAt_idx" ON "SalesLead"("businessId", "customerId", "createdAt");
CREATE INDEX "SalesLead_businessId_updatedAt_id_idx" ON "SalesLead"("businessId", "updatedAt", "id");

CREATE UNIQUE INDEX "SalesTask_businessId_callId_key" ON "SalesTask"("businessId", "callId");
CREATE INDEX "SalesTask_businessId_status_dueAt_idx" ON "SalesTask"("businessId", "status", "dueAt");
CREATE INDEX "SalesTask_businessId_assignedUserId_status_idx" ON "SalesTask"("businessId", "assignedUserId", "status");
CREATE INDEX "SalesTask_businessId_updatedAt_id_idx" ON "SalesTask"("businessId", "updatedAt", "id");

CREATE INDEX "SalesQuote_businessId_customerId_createdAt_idx" ON "SalesQuote"("businessId", "customerId", "createdAt");
CREATE INDEX "SalesQuote_businessId_status_createdAt_idx" ON "SalesQuote"("businessId", "status", "createdAt");
CREATE INDEX "SalesQuote_businessId_updatedAt_id_idx" ON "SalesQuote"("businessId", "updatedAt", "id");

CREATE UNIQUE INDEX "SalesInvoice_businessId_invoiceNumber_key" ON "SalesInvoice"("businessId", "invoiceNumber");
CREATE UNIQUE INDEX "SalesInvoice_businessId_quoteId_key" ON "SalesInvoice"("businessId", "quoteId");
CREATE UNIQUE INDEX "SalesInvoice_businessId_id_key" ON "SalesInvoice"("businessId", "id");
CREATE INDEX "SalesInvoice_businessId_customerId_issuedAt_idx" ON "SalesInvoice"("businessId", "customerId", "issuedAt");
CREATE INDEX "SalesInvoice_businessId_dueAt_idx" ON "SalesInvoice"("businessId", "dueAt");
CREATE INDEX "SalesInvoice_businessId_updatedAt_id_idx" ON "SalesInvoice"("businessId", "updatedAt", "id");

CREATE INDEX "SalesInvoicePayment_businessId_invoiceId_idx" ON "SalesInvoicePayment"("businessId", "invoiceId");

CREATE TABLE "SalesPaymentContext" (
    "businessId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "customerId" TEXT,
    "bookingId" TEXT,
    "leadId" TEXT,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    PRIMARY KEY ("businessId", "paymentId")
);

CREATE INDEX "SalesPaymentContext_businessId_customerId_updatedAt_idx" ON "SalesPaymentContext"("businessId", "customerId", "updatedAt");
CREATE INDEX "SalesPaymentContext_businessId_bookingId_idx" ON "SalesPaymentContext"("businessId", "bookingId");
CREATE INDEX "SalesPaymentContext_businessId_leadId_idx" ON "SalesPaymentContext"("businessId", "leadId");
