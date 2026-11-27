CREATE TABLE "ConversationWork" (
    "conversationId" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "assignedUserId" TEXT,
    "followUpAt" DATETIME,
    "basedOnMessageAt" DATETIME,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "ReceptionRule" (
    "businessId" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "mode" TEXT NOT NULL,
    "localHours" JSONB NOT NULL,
    "approvedAnswers" JSONB NOT NULL,
    "allowBookings" BOOLEAN NOT NULL DEFAULT false,
    "fallback" TEXT NOT NULL,
    "forwardingPhone" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "WaitlistEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "serviceId" TEXT,
    "bookingId" TEXT,
    "fromLocal" TEXT NOT NULL,
    "toLocal" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'WAITING',
    "notes" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "CommunicationWorkflowRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "settings" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "CommunicationWorkflowRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME
);

CREATE TABLE "CommunicationPreference" (
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "optedIn" BOOLEAN NOT NULL,
    "destination" TEXT,
    "source" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,
    PRIMARY KEY ("businessId", "customerId", "channel", "purpose")
);

CREATE TABLE "BusinessReviewRequest" (
    "businessId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "messageId" TEXT,
    "operationId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("businessId", "bookingId")
);

CREATE TABLE "CommunicationCampaign" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerPhoneId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "templateLanguage" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "criteria" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'QUEUED',
    "createdBy" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pausedAt" DATETIME,
    "finishedAt" DATETIME
);

CREATE TABLE "CommunicationCampaignRecipient" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "providerMessageId" TEXT,
    "messageId" TEXT,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    CONSTRAINT "CommunicationCampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "CommunicationCampaign" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ConversationWork_businessId_status_followUpAt_idx" ON "ConversationWork"("businessId", "status", "followUpAt");
CREATE INDEX "WaitlistEntry_businessId_status_fromLocal_toLocal_idx" ON "WaitlistEntry"("businessId", "status", "fromLocal", "toLocal");
CREATE INDEX "WaitlistEntry_businessId_customerId_idx" ON "WaitlistEntry"("businessId", "customerId");
CREATE INDEX "CommunicationWorkflowRule_businessId_status_idx" ON "CommunicationWorkflowRule"("businessId", "status");
CREATE UNIQUE INDEX "CommunicationWorkflowRule_businessId_trigger_key" ON "CommunicationWorkflowRule"("businessId", "trigger");
CREATE INDEX "CommunicationWorkflowRun_businessId_createdAt_idx" ON "CommunicationWorkflowRun"("businessId", "createdAt");
CREATE UNIQUE INDEX "CommunicationWorkflowRun_businessId_ruleId_eventKey_key" ON "CommunicationWorkflowRun"("businessId", "ruleId", "eventKey");
CREATE INDEX "CommunicationPreference_businessId_channel_purpose_optedIn_idx" ON "CommunicationPreference"("businessId", "channel", "purpose", "optedIn");
CREATE INDEX "CommunicationPreference_businessId_destination_channel_purpose_idx" ON "CommunicationPreference"("businessId", "destination", "channel", "purpose");
CREATE UNIQUE INDEX "BusinessReviewRequest_operationId_key" ON "BusinessReviewRequest"("operationId");
CREATE INDEX "BusinessReviewRequest_businessId_customerId_createdAt_idx" ON "BusinessReviewRequest"("businessId", "customerId", "createdAt");
CREATE UNIQUE INDEX "CommunicationCampaign_operationId_key" ON "CommunicationCampaign"("operationId");
CREATE INDEX "CommunicationCampaign_businessId_createdAt_idx" ON "CommunicationCampaign"("businessId", "createdAt");
CREATE INDEX "CommunicationCampaign_stage_createdAt_idx" ON "CommunicationCampaign"("stage", "createdAt");
CREATE UNIQUE INDEX "CommunicationCampaignRecipient_providerMessageId_key" ON "CommunicationCampaignRecipient"("providerMessageId");
CREATE UNIQUE INDEX "CommunicationCampaignRecipient_messageId_key" ON "CommunicationCampaignRecipient"("messageId");
CREATE INDEX "CommunicationCampaignRecipient_businessId_campaignId_status_idx" ON "CommunicationCampaignRecipient"("businessId", "campaignId", "status");
CREATE INDEX "CommunicationCampaignRecipient_status_startedAt_idx" ON "CommunicationCampaignRecipient"("status", "startedAt");
CREATE INDEX "CommunicationCampaignRecipient_businessId_destination_createdAt_idx" ON "CommunicationCampaignRecipient"("businessId", "destination", "createdAt");
CREATE UNIQUE INDEX "CommunicationCampaignRecipient_campaignId_destination_key" ON "CommunicationCampaignRecipient"("campaignId", "destination");

CREATE TABLE "CommunicationDelivery" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "businessId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "subjectUserId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "requiredScopes" JSONB NOT NULL,
    "destination" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "bodyHash" TEXT NOT NULL,
    "context" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "providerMessageId" TEXT,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "finishedAt" DATETIME
);

CREATE UNIQUE INDEX "CommunicationDelivery_messageId_key" ON "CommunicationDelivery"("messageId");
CREATE UNIQUE INDEX "CommunicationDelivery_operationId_key" ON "CommunicationDelivery"("operationId");
CREATE UNIQUE INDEX "CommunicationDelivery_providerMessageId_key" ON "CommunicationDelivery"("providerMessageId");
CREATE INDEX "CommunicationDelivery_status_createdAt_idx" ON "CommunicationDelivery"("status", "createdAt");
CREATE INDEX "CommunicationDelivery_businessId_destination_bodyHash_status_createdAt_idx" ON "CommunicationDelivery"("businessId", "destination", "bodyHash", "status", "createdAt");
