-- CreateEnum
CREATE TYPE "AiCreditJobStatus" AS ENUM ('pending', 'succeeded', 'failed');

-- CreateEnum
CREATE TYPE "AiCreditMovementKind" AS ENUM ('grant', 'hold', 'settle', 'release');

-- CreateEnum
CREATE TYPE "AiCreditCostStatus" AS ENUM ('reported', 'estimated', 'unknown', 'zero');

-- CreateEnum
CREATE TYPE "CustomerGender" AS ENUM ('MALE', 'FEMALE', 'OTHER');

-- CreateEnum
CREATE TYPE "CustomerStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('SCHEDULED', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "CallStatus" AS ENUM ('PREPARED', 'DIALING', 'RINGING', 'ANSWERED', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "CallDirection" AS ENUM ('INBOUND', 'OUTBOUND');

-- CreateEnum
CREATE TYPE "CallEndedBy" AS ENUM ('LOCAL', 'REMOTE', 'PROVIDER', 'SYSTEM', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "CallDisconnectReason" AS ENUM ('LOCAL_HANGUP', 'REMOTE_HANGUP', 'CALLER_CANCELLED', 'DECLINED', 'BUSY', 'NO_ANSWER', 'NETWORK_FAILURE', 'PROVIDER_FAILURE', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "SalesLeadStage" AS ENUM ('NEW', 'CONTACTED', 'BOOKED', 'WON', 'CLOSED');

-- CreateEnum
CREATE TYPE "SalesTaskStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SalesQuoteStatus" AS ENUM ('DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ConversationChannel" AS ENUM ('WHATSAPP', 'SMS', 'WEB', 'INTERNAL');

-- CreateEnum
CREATE TYPE "ConversationStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('INBOUND', 'OUTBOUND');

-- CreateEnum
CREATE TYPE "MessageAuthor" AS ENUM ('CONTACT', 'STAFF', 'AI', 'SYSTEM');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('RECEIVED', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED');

-- CreateEnum
CREATE TYPE "WhatsAppWebSessionStatus" AS ENUM ('QR_PENDING', 'CONNECTED', 'DISCONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "WhatsAppAccountStatus" AS ENUM ('PENDING', 'CONNECTED', 'DISCONNECTED', 'TOKEN_REVOKED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "PaymentMode" AS ENUM ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'OTHER');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUNDED');

-- CreateTable
CREATE TABLE "AiCreditAccount" (
    "businessId" TEXT NOT NULL,
    "availableCredits" INTEGER NOT NULL DEFAULT 0,
    "heldCredits" INTEGER NOT NULL DEFAULT 0,
    "grantedCredits" INTEGER NOT NULL DEFAULT 0,
    "spentCredits" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiCreditAccount_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "AiCreditJob" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "requestFingerprint" TEXT,
    "priceVersion" TEXT NOT NULL,
    "priceSnapshot" JSONB,
    "maxCredits" INTEGER NOT NULL,
    "chargedCredits" INTEGER,
    "deliveredUnits" INTEGER,
    "status" "AiCreditJobStatus" NOT NULL DEFAULT 'pending',
    "result" JSONB,
    "resolvedBy" TEXT,
    "resolutionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "AiCreditJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiCreditMovement" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "jobId" TEXT,
    "kind" "AiCreditMovementKind" NOT NULL,
    "credits" INTEGER NOT NULL,
    "availableDelta" INTEGER NOT NULL,
    "heldDelta" INTEGER NOT NULL,
    "actorId" TEXT NOT NULL,
    "reason" TEXT,
    "requestKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCreditMovement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiCreditCost" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "attemptKey" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "payer" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "status" "AiCreditCostStatus" NOT NULL,
    "costMicros" INTEGER,
    "currency" TEXT,
    "model" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cachedInputTokens" INTEGER,
    "reasoningTokens" INTEGER,
    "units" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCreditCost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiRun" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "businessId" TEXT,
    "channel" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "firstName" TEXT,
    "lastName" TEXT,
    "passwordHash" TEXT NOT NULL,
    "phone" TEXT,
    "phoneExt" TEXT,
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "isPhoneVerified" BOOLEAN NOT NULL DEFAULT false,
    "timezone" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "businessId" TEXT,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Business" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "placeId" TEXT,
    "phone" TEXT,
    "phoneExt" TEXT,
    "publicSlug" TEXT,
    "publicLogoUrl" TEXT,
    "email" TEXT,
    "website" TEXT,
    "about" TEXT,
    "brandColor" TEXT,
    "registrationNumber" TEXT,
    "taxNumber" TEXT,
    "industry" TEXT NOT NULL DEFAULT 'general',
    "labels" JSONB,
    "onboardedAt" TIMESTAMP(3),
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Business_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessMembership" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "scopes" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 1,
    "invitedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessMembership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VerificationToken" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'email',
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VerificationToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PasswordResetToken" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GoogleSignInAttempt" (
    "id" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "googleVerifier" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "returnUrl" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "callbackAt" TIMESTAMP(3),
    "codeHash" TEXT,
    "consumedAt" TIMESTAMP(3),
    "subject" TEXT,
    "email" TEXT,
    "displayName" TEXT,
    "avatarUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GoogleSignInAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessProfile" (
    "id" TEXT NOT NULL,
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
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "phones" JSONB NOT NULL DEFAULT '[]',
    "emails" JSONB NOT NULL DEFAULT '[]',
    "website" TEXT,
    "socials" JSONB,
    "hours" JSONB,
    "services" JSONB NOT NULL DEFAULT '[]',
    "people" JSONB NOT NULL DEFAULT '[]',
    "rating" DOUBLE PRECISION,
    "reviewCount" INTEGER,
    "establishedYear" INTEGER,
    "businessStatus" TEXT,
    "googleMapsUrl" TEXT,
    "listings" JSONB NOT NULL DEFAULT '[]',
    "photos" JSONB NOT NULL DEFAULT '[]',
    "sources" JSONB NOT NULL DEFAULT '[]',
    "fieldSources" JSONB,
    "meta" JSONB,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessSettings" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "slotMinutes" INTEGER NOT NULL DEFAULT 30,
    "bookingLeadMinutes" INTEGER NOT NULL DEFAULT 60,
    "bookingHorizonDays" INTEGER NOT NULL DEFAULT 90,
    "bookingVersion" INTEGER NOT NULL DEFAULT 0,
    "nextCustomerNumber" INTEGER NOT NULL DEFAULT 1,
    "hoursConfiguredAt" TIMESTAMP(3),
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessWeeklyHours" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "isoWeekday" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BusinessWeeklyHours_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Staff" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "title" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "bufferMinutes" INTEGER NOT NULL DEFAULT 0,
    "scheduleVersion" INTEGER NOT NULL DEFAULT 0,
    "hasCustomSchedule" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Staff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffWeeklySchedule" (
    "id" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "isoWeekday" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StaffWeeklySchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffLeave" (
    "id" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StaffLeave_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Customer" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "customerNumber" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "phone" TEXT,
    "phoneExt" TEXT,
    "email" TEXT,
    "dateOfBirth" TIMESTAMP(3),
    "gender" "CustomerGender",
    "notes" TEXT,
    "status" "CustomerStatus" NOT NULL DEFAULT 'ACTIVE',
    "creationKey" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Booking" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "staffId" TEXT,
    "serviceId" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'SCHEDULED',
    "businessTimezone" TEXT NOT NULL,
    "reason" TEXT,
    "cancellationReason" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "scheduleVersion" INTEGER NOT NULL DEFAULT 0,
    "idempotencyKey" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Booking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Service" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "description" TEXT,
    "durationMinutes" INTEGER NOT NULL DEFAULT 30,
    "priceAmount" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Service_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Call" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "idempotencyKey" TEXT,
    "direction" "CallDirection" NOT NULL DEFAULT 'OUTBOUND',
    "fromNumber" TEXT,
    "toNumber" TEXT,
    "remoteNumber" TEXT,
    "displayName" TEXT,
    "status" "CallStatus" NOT NULL DEFAULT 'PREPARED',
    "provider" TEXT NOT NULL,
    "providerStatus" TEXT,
    "providerCallId" TEXT,
    "disconnectReason" "CallDisconnectReason",
    "disconnectCode" TEXT,
    "endedBy" "CallEndedBy",
    "roomName" TEXT NOT NULL,
    "sipParticipantIdentity" TEXT NOT NULL,
    "failureReason" TEXT,
    "recordingObjectKey" TEXT,
    "ringingAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "answeredAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "durationSeconds" INTEGER,
    "eventSequence" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Call_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallEvent" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "providerEventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "sanitizedPayload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CallEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessPhoneNumber" (
    "id" TEXT NOT NULL,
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
    "activatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessPhoneNumber_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallBridgeFeed" (
    "businessId" TEXT NOT NULL,
    "sourceOrigin" TEXT NOT NULL,
    "externalTenantId" TEXT NOT NULL,
    "expectedPhone" TEXT NOT NULL,
    "scanAnchor" TIMESTAMP(3),
    "scanCursor" TEXT,
    "coverageFrom" TIMESTAMP(3),
    "coveredThrough" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),
    "failureCode" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CallBridgeFeed_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "CallBridgeProjection" (
    "callId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "externalTenantId" TEXT NOT NULL,
    "externalCallId" TEXT NOT NULL,
    "sourceUpdatedAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CallBridgeProjection_pkey" PRIMARY KEY ("callId")
);

-- CreateTable
CREATE TABLE "ConversationWork" (
    "conversationId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "assignedUserId" TEXT,
    "followUpAt" TIMESTAMP(3),
    "basedOnMessageAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConversationWork_pkey" PRIMARY KEY ("conversationId")
);

-- CreateTable
CREATE TABLE "ReceptionRule" (
    "businessId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "mode" TEXT NOT NULL,
    "localHours" JSONB NOT NULL,
    "approvedAnswers" JSONB NOT NULL,
    "allowBookings" BOOLEAN NOT NULL DEFAULT false,
    "fallback" TEXT NOT NULL,
    "forwardingPhone" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReceptionRule_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "WaitlistEntry" (
    "id" TEXT NOT NULL,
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
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaitlistEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunicationWorkflowRule" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "settings" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommunicationWorkflowRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunicationWorkflowRun" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "CommunicationWorkflowRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunicationPreference" (
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "optedIn" BOOLEAN NOT NULL,
    "destination" TEXT,
    "source" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommunicationPreference_pkey" PRIMARY KEY ("businessId","customerId","channel","purpose")
);

-- CreateTable
CREATE TABLE "BusinessReviewRequest" (
    "businessId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "messageId" TEXT,
    "operationId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BusinessReviewRequest_pkey" PRIMARY KEY ("businessId","bookingId")
);

-- CreateTable
CREATE TABLE "CommunicationCampaign" (
    "id" TEXT NOT NULL,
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
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pausedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "CommunicationCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunicationCampaignRecipient" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "providerMessageId" TEXT,
    "messageId" TEXT,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "CommunicationCampaignRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunicationDelivery" (
    "id" TEXT NOT NULL,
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
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "CommunicationDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessSpecialHours" (
    "businessId" TEXT NOT NULL,
    "localDate" TEXT NOT NULL,
    "windows" JSONB NOT NULL,
    "notice" TEXT,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessSpecialHours_pkey" PRIMARY KEY ("businessId","localDate")
);

-- CreateTable
CREATE TABLE "OwnerLocation" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "address" TEXT,
    "weeklyHours" JSONB NOT NULL,
    "resources" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerLocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerFieldJob" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "bookingId" TEXT,
    "locationId" TEXT,
    "resourceId" TEXT,
    "staffId" TEXT,
    "address" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ASSIGNED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerFieldJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerOrder" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "customerId" TEXT,
    "items" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerStockItem" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "reorderLevel" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerStockItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerPurchaseOrder" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "supplier" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "note" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerPurchaseOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerClass" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "locationId" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "capacity" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerClass_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerClassAttendee" (
    "classId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerClassAttendee_pkey" PRIMARY KEY ("classId","customerId")
);

-- CreateTable
CREATE TABLE "OwnerCustomerMembership" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "planName" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "includedVisits" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerCustomerMembership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerMarketingAction" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "command" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "externalId" TEXT,
    "evidence" JSONB,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerMarketingAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessReviewLink" (
    "businessId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessReviewLink_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "BusinessKnowledgeEntry" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "visibility" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessKnowledgeEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessKnowledgeRevision" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BusinessKnowledgeRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebsiteCallToAction" (
    "businessId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "phone" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WebsiteCallToAction_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "WebsiteInquiry" (
    "id" TEXT NOT NULL,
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
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebsiteInquiry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GooglePresenceBinding" (
    "businessId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GooglePresenceBinding_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "GooglePresenceDraft" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "binding" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "providerRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "GooglePresenceDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GooglePresenceBrowserSession" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "csrf" TEXT NOT NULL,
    "returnPath" TEXT NOT NULL,
    "stateHash" TEXT,
    "verifier" TEXT,
    "credential" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GooglePresenceBrowserSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SalesLead" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "contactName" TEXT,
    "customerId" TEXT,
    "conversationId" TEXT,
    "messageId" TEXT,
    "websiteInquiryId" TEXT,
    "serviceId" TEXT,
    "source" TEXT NOT NULL,
    "stage" "SalesLeadStage" NOT NULL DEFAULT 'NEW',
    "bookingId" TEXT,
    "assignedUserId" TEXT,
    "nextStep" TEXT,
    "followUpAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesLead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SalesTask" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT,
    "assignedUserId" TEXT,
    "status" "SalesTaskStatus" NOT NULL DEFAULT 'OPEN',
    "dueAt" TIMESTAMP(3),
    "leadId" TEXT,
    "customerId" TEXT,
    "conversationId" TEXT,
    "bookingId" TEXT,
    "callId" TEXT,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SalesQuote" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "leadId" TEXT,
    "bookingId" TEXT,
    "title" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "SalesQuoteStatus" NOT NULL DEFAULT 'DRAFT',
    "validUntil" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesQuote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SalesInvoice" (
    "id" TEXT NOT NULL,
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
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SalesInvoicePayment" (
    "businessId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalesInvoicePayment_pkey" PRIMARY KEY ("businessId","paymentId")
);

-- CreateTable
CREATE TABLE "SalesInvoiceCounter" (
    "businessId" TEXT NOT NULL,
    "lastSeq" INTEGER NOT NULL,

    CONSTRAINT "SalesInvoiceCounter_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "SalesPaymentContext" (
    "businessId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "customerId" TEXT,
    "bookingId" TEXT,
    "leadId" TEXT,
    "updatedBy" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesPaymentContext_pkey" PRIMARY KEY ("businessId","paymentId")
);

-- CreateTable
CREATE TABLE "McpOAuthClient" (
    "id" TEXT NOT NULL,
    "metadata" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpOAuthClient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpAuthorizationRequest" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "scopes" JSONB NOT NULL,
    "state" TEXT,
    "codeChallenge" TEXT NOT NULL,
    "codeHash" TEXT,
    "subjectUserId" TEXT,
    "grantId" TEXT,
    "approvedAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpAuthorizationRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpGrant" (
    "id" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "subjectUserId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "scopes" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "McpGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpToken" (
    "hash" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "scopes" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpToken_pkey" PRIMARY KEY ("hash")
);

-- CreateTable
CREATE TABLE "McpOperation" (
    "id" TEXT NOT NULL,
    "subjectUserId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "command" JSONB NOT NULL,
    "preview" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "executedAt" TIMESTAMP(3),

    CONSTRAINT "McpOperation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpAuditEvent" (
    "id" TEXT NOT NULL,
    "subjectUserId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessInvitation" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "scopes" JSONB NOT NULL DEFAULT '[]',
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "acceptedByUserId" TEXT,
    "revokedAt" TIMESTAMP(3),
    "invitedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessInvitation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Conversation" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "channel" "ConversationChannel" NOT NULL DEFAULT 'WHATSAPP',
    "contactPhone" TEXT NOT NULL,
    "contactName" TEXT,
    "customerId" TEXT,
    "status" "ConversationStatus" NOT NULL DEFAULT 'OPEN',
    "lastMessageAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Message" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "direction" "MessageDirection" NOT NULL,
    "author" "MessageAuthor" NOT NULL,
    "authorUserId" TEXT,
    "body" TEXT NOT NULL,
    "status" "MessageStatus" NOT NULL,
    "providerMessageId" TEXT,
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "failureMessage" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppWebSession" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "status" "WhatsAppWebSessionStatus" NOT NULL DEFAULT 'QR_PENDING',
    "credsCiphertext" TEXT,
    "connectedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppWebSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppWebAuthKey" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppWebAuthKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppAccount" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "displayPhoneNumber" TEXT,
    "verifiedName" TEXT,
    "tokenCiphertext" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3),
    "status" "WhatsAppAccountStatus" NOT NULL DEFAULT 'PENDING',
    "metadata" JSONB,
    "connectedAt" TIMESTAMP(3),
    "disconnectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payment" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "mode" "PaymentMode" NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'PAID',
    "payerName" TEXT NOT NULL,
    "payerPhone" TEXT,
    "reference" TEXT,
    "notes" TEXT,
    "receiptNumber" TEXT NOT NULL,
    "receiptSeq" INTEGER NOT NULL,
    "provider" TEXT,
    "providerOrderId" TEXT,
    "providerPaymentId" TEXT,
    "paymentLinkUrl" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentReceiptCounter" (
    "businessId" TEXT NOT NULL,
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentReceiptCounter_pkey" PRIMARY KEY ("businessId")
);

-- CreateTable
CREATE TABLE "BusinessPlanSubscription" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'CREATED',
    "razorpaySubscriptionId" TEXT,
    "amountMinor" INTEGER,
    "currency" TEXT,
    "paidFrom" TIMESTAMP(3),
    "paidThrough" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessPlanSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeatureOrder" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "features" JSONB NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" TEXT NOT NULL DEFAULT 'CREATED',
    "razorpayOrderId" TEXT NOT NULL,
    "razorpayPaymentId" TEXT,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FeatureOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessFeature" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "featureId" TEXT NOT NULL,
    "paidThrough" TIMESTAMP(3) NOT NULL,
    "lastOrderId" TEXT,
    "setupCompletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessFeature_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallingSetupRequest" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "submittedByUserId" TEXT NOT NULL,
    "legalBusinessName" TEXT NOT NULL,
    "registrationDocumentType" TEXT NOT NULL,
    "registrationFilePath" TEXT NOT NULL,
    "registrationFileName" TEXT NOT NULL,
    "gstFilePath" TEXT NOT NULL,
    "gstFileName" TEXT NOT NULL,
    "requestedNumber" TEXT,
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CallingSetupRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessWebsite" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "headline" TEXT,
    "tagline" TEXT,
    "services" JSONB NOT NULL DEFAULT '[]',
    "hours" JSONB NOT NULL DEFAULT '[]',
    "gallery" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessWebsite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiCreditJob_businessId_status_createdAt_id_idx" ON "AiCreditJob"("businessId", "status", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AiCreditJob_businessId_id_key" ON "AiCreditJob"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AiCreditJob_businessId_requestKey_key" ON "AiCreditJob"("businessId", "requestKey");

-- CreateIndex
CREATE INDEX "AiCreditMovement_businessId_createdAt_id_idx" ON "AiCreditMovement"("businessId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AiCreditMovement_businessId_kind_requestKey_key" ON "AiCreditMovement"("businessId", "kind", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "AiCreditMovement_jobId_kind_key" ON "AiCreditMovement"("jobId", "kind");

-- CreateIndex
CREATE INDEX "AiCreditCost_businessId_jobId_createdAt_idx" ON "AiCreditCost"("businessId", "jobId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AiCreditCost_businessId_jobId_attemptKey_key" ON "AiCreditCost"("businessId", "jobId", "attemptKey");

-- CreateIndex
CREATE INDEX "AiRun_userId_createdAt_idx" ON "AiRun"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "AiRun_businessId_createdAt_idx" ON "AiRun"("businessId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "User_businessId_key" ON "User"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Business_publicSlug_key" ON "Business"("publicSlug");

-- CreateIndex
CREATE INDEX "Business_userId_idx" ON "Business"("userId");

-- CreateIndex
CREATE INDEX "BusinessMembership_userId_status_idx" ON "BusinessMembership"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessMembership_businessId_userId_key" ON "BusinessMembership"("businessId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "VerificationToken_token_key" ON "VerificationToken"("token");

-- CreateIndex
CREATE UNIQUE INDEX "PasswordResetToken_token_key" ON "PasswordResetToken"("token");

-- CreateIndex
CREATE UNIQUE INDEX "GoogleSignInAttempt_stateHash_key" ON "GoogleSignInAttempt"("stateHash");

-- CreateIndex
CREATE UNIQUE INDEX "GoogleSignInAttempt_codeHash_key" ON "GoogleSignInAttempt"("codeHash");

-- CreateIndex
CREATE INDEX "GoogleSignInAttempt_expiresAt_idx" ON "GoogleSignInAttempt"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessProfile_placeId_key" ON "BusinessProfile"("placeId");

-- CreateIndex
CREATE INDEX "BusinessProfile_businessId_idx" ON "BusinessProfile"("businessId");

-- CreateIndex
CREATE INDEX "BusinessProfile_status_idx" ON "BusinessProfile"("status");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessSettings_businessId_key" ON "BusinessSettings"("businessId");

-- CreateIndex
CREATE INDEX "BusinessWeeklyHours_businessId_isoWeekday_idx" ON "BusinessWeeklyHours"("businessId", "isoWeekday");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessWeeklyHours_businessId_isoWeekday_startMinute_endMi_key" ON "BusinessWeeklyHours"("businessId", "isoWeekday", "startMinute", "endMinute");

-- CreateIndex
CREATE INDEX "Staff_businessId_active_idx" ON "Staff"("businessId", "active");

-- CreateIndex
CREATE INDEX "Staff_businessId_nameKey_idx" ON "Staff"("businessId", "nameKey");

-- CreateIndex
CREATE INDEX "StaffWeeklySchedule_staffId_isoWeekday_idx" ON "StaffWeeklySchedule"("staffId", "isoWeekday");

-- CreateIndex
CREATE INDEX "StaffLeave_staffId_startsAt_idx" ON "StaffLeave"("staffId", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_creationKey_key" ON "Customer"("creationKey");

-- CreateIndex
CREATE INDEX "Customer_businessId_nameKey_idx" ON "Customer"("businessId", "nameKey");

-- CreateIndex
CREATE INDEX "Customer_businessId_phone_idx" ON "Customer"("businessId", "phone");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_businessId_customerNumber_key" ON "Customer"("businessId", "customerNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Booking_idempotencyKey_key" ON "Booking"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Booking_businessId_startsAt_endsAt_idx" ON "Booking"("businessId", "startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "Booking_businessId_status_startsAt_idx" ON "Booking"("businessId", "status", "startsAt");

-- CreateIndex
CREATE INDEX "Booking_customerId_startsAt_idx" ON "Booking"("customerId", "startsAt");

-- CreateIndex
CREATE INDEX "Booking_staffId_startsAt_idx" ON "Booking"("staffId", "startsAt");

-- CreateIndex
CREATE INDEX "Service_businessId_active_sortOrder_idx" ON "Service"("businessId", "active", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "Service_businessId_nameKey_key" ON "Service"("businessId", "nameKey");

-- CreateIndex
CREATE UNIQUE INDEX "Call_providerCallId_key" ON "Call"("providerCallId");

-- CreateIndex
CREATE UNIQUE INDEX "Call_roomName_key" ON "Call"("roomName");

-- CreateIndex
CREATE INDEX "Call_businessId_createdAt_idx" ON "Call"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "Call_status_createdAt_idx" ON "Call"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Call_businessId_idempotencyKey_key" ON "Call"("businessId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "CallEvent_providerEventId_key" ON "CallEvent"("providerEventId");

-- CreateIndex
CREATE INDEX "CallEvent_callId_occurredAt_idx" ON "CallEvent"("callId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessPhoneNumber_businessId_key" ON "BusinessPhoneNumber"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessPhoneNumber_phoneNumber_key" ON "BusinessPhoneNumber"("phoneNumber");

-- CreateIndex
CREATE UNIQUE INDEX "CallBridgeFeed_expectedPhone_key" ON "CallBridgeFeed"("expectedPhone");

-- CreateIndex
CREATE UNIQUE INDEX "CallBridgeFeed_sourceOrigin_externalTenantId_key" ON "CallBridgeFeed"("sourceOrigin", "externalTenantId");

-- CreateIndex
CREATE INDEX "CallBridgeProjection_businessId_callId_idx" ON "CallBridgeProjection"("businessId", "callId");

-- CreateIndex
CREATE UNIQUE INDEX "CallBridgeProjection_businessId_externalTenantId_externalCa_key" ON "CallBridgeProjection"("businessId", "externalTenantId", "externalCallId");

-- CreateIndex
CREATE INDEX "ConversationWork_businessId_status_followUpAt_idx" ON "ConversationWork"("businessId", "status", "followUpAt");

-- CreateIndex
CREATE INDEX "WaitlistEntry_businessId_status_fromLocal_toLocal_idx" ON "WaitlistEntry"("businessId", "status", "fromLocal", "toLocal");

-- CreateIndex
CREATE INDEX "WaitlistEntry_businessId_customerId_idx" ON "WaitlistEntry"("businessId", "customerId");

-- CreateIndex
CREATE INDEX "CommunicationWorkflowRule_businessId_status_idx" ON "CommunicationWorkflowRule"("businessId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationWorkflowRule_businessId_trigger_key" ON "CommunicationWorkflowRule"("businessId", "trigger");

-- CreateIndex
CREATE INDEX "CommunicationWorkflowRun_businessId_createdAt_idx" ON "CommunicationWorkflowRun"("businessId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationWorkflowRun_businessId_ruleId_eventKey_key" ON "CommunicationWorkflowRun"("businessId", "ruleId", "eventKey");

-- CreateIndex
CREATE INDEX "CommunicationPreference_businessId_channel_purpose_optedIn_idx" ON "CommunicationPreference"("businessId", "channel", "purpose", "optedIn");

-- CreateIndex
CREATE INDEX "CommunicationPreference_businessId_destination_channel_purp_idx" ON "CommunicationPreference"("businessId", "destination", "channel", "purpose");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessReviewRequest_operationId_key" ON "BusinessReviewRequest"("operationId");

-- CreateIndex
CREATE INDEX "BusinessReviewRequest_businessId_customerId_createdAt_idx" ON "BusinessReviewRequest"("businessId", "customerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationCampaign_operationId_key" ON "CommunicationCampaign"("operationId");

-- CreateIndex
CREATE INDEX "CommunicationCampaign_businessId_createdAt_idx" ON "CommunicationCampaign"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "CommunicationCampaign_stage_createdAt_idx" ON "CommunicationCampaign"("stage", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationCampaignRecipient_providerMessageId_key" ON "CommunicationCampaignRecipient"("providerMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationCampaignRecipient_messageId_key" ON "CommunicationCampaignRecipient"("messageId");

-- CreateIndex
CREATE INDEX "CommunicationCampaignRecipient_businessId_campaignId_status_idx" ON "CommunicationCampaignRecipient"("businessId", "campaignId", "status");

-- CreateIndex
CREATE INDEX "CommunicationCampaignRecipient_status_startedAt_idx" ON "CommunicationCampaignRecipient"("status", "startedAt");

-- CreateIndex
CREATE INDEX "CommunicationCampaignRecipient_businessId_destination_creat_idx" ON "CommunicationCampaignRecipient"("businessId", "destination", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationCampaignRecipient_campaignId_destination_key" ON "CommunicationCampaignRecipient"("campaignId", "destination");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationDelivery_messageId_key" ON "CommunicationDelivery"("messageId");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationDelivery_operationId_key" ON "CommunicationDelivery"("operationId");

-- CreateIndex
CREATE UNIQUE INDEX "CommunicationDelivery_providerMessageId_key" ON "CommunicationDelivery"("providerMessageId");

-- CreateIndex
CREATE INDEX "CommunicationDelivery_status_createdAt_idx" ON "CommunicationDelivery"("status", "createdAt");

-- CreateIndex
CREATE INDEX "CommunicationDelivery_businessId_destination_bodyHash_statu_idx" ON "CommunicationDelivery"("businessId", "destination", "bodyHash", "status", "createdAt");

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

-- CreateIndex
CREATE INDEX "BusinessKnowledgeEntry_businessId_active_visibility_idx" ON "BusinessKnowledgeEntry"("businessId", "active", "visibility");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessKnowledgeEntry_businessId_key_key" ON "BusinessKnowledgeEntry"("businessId", "key");

-- CreateIndex
CREATE INDEX "BusinessKnowledgeRevision_businessId_entryId_idx" ON "BusinessKnowledgeRevision"("businessId", "entryId");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessKnowledgeRevision_entryId_version_key" ON "BusinessKnowledgeRevision"("entryId", "version");

-- CreateIndex
CREATE INDEX "WebsiteInquiry_businessId_createdAt_idx" ON "WebsiteInquiry"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "WebsiteInquiry_businessId_fingerprint_createdAt_idx" ON "WebsiteInquiry"("businessId", "fingerprint", "createdAt");

-- CreateIndex
CREATE INDEX "GooglePresenceDraft_businessId_ownerId_expiresAt_idx" ON "GooglePresenceDraft"("businessId", "ownerId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "GooglePresenceBrowserSession_stateHash_key" ON "GooglePresenceBrowserSession"("stateHash");

-- CreateIndex
CREATE INDEX "GooglePresenceBrowserSession_expiresAt_idx" ON "GooglePresenceBrowserSession"("expiresAt");

-- CreateIndex
CREATE INDEX "SalesLead_businessId_stage_followUpAt_idx" ON "SalesLead"("businessId", "stage", "followUpAt");

-- CreateIndex
CREATE INDEX "SalesLead_businessId_conversationId_stage_idx" ON "SalesLead"("businessId", "conversationId", "stage");

-- CreateIndex
CREATE INDEX "SalesLead_businessId_customerId_createdAt_idx" ON "SalesLead"("businessId", "customerId", "createdAt");

-- CreateIndex
CREATE INDEX "SalesLead_businessId_updatedAt_id_idx" ON "SalesLead"("businessId", "updatedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "SalesLead_businessId_messageId_key" ON "SalesLead"("businessId", "messageId");

-- CreateIndex
CREATE UNIQUE INDEX "SalesLead_businessId_websiteInquiryId_key" ON "SalesLead"("businessId", "websiteInquiryId");

-- CreateIndex
CREATE INDEX "SalesTask_businessId_status_dueAt_idx" ON "SalesTask"("businessId", "status", "dueAt");

-- CreateIndex
CREATE INDEX "SalesTask_businessId_assignedUserId_status_idx" ON "SalesTask"("businessId", "assignedUserId", "status");

-- CreateIndex
CREATE INDEX "SalesTask_businessId_updatedAt_id_idx" ON "SalesTask"("businessId", "updatedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "SalesTask_businessId_callId_key" ON "SalesTask"("businessId", "callId");

-- CreateIndex
CREATE INDEX "SalesQuote_businessId_customerId_createdAt_idx" ON "SalesQuote"("businessId", "customerId", "createdAt");

-- CreateIndex
CREATE INDEX "SalesQuote_businessId_status_createdAt_idx" ON "SalesQuote"("businessId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "SalesQuote_businessId_updatedAt_id_idx" ON "SalesQuote"("businessId", "updatedAt", "id");

-- CreateIndex
CREATE INDEX "SalesInvoice_businessId_customerId_issuedAt_idx" ON "SalesInvoice"("businessId", "customerId", "issuedAt");

-- CreateIndex
CREATE INDEX "SalesInvoice_businessId_dueAt_idx" ON "SalesInvoice"("businessId", "dueAt");

-- CreateIndex
CREATE INDEX "SalesInvoice_businessId_updatedAt_id_idx" ON "SalesInvoice"("businessId", "updatedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "SalesInvoice_businessId_invoiceNumber_key" ON "SalesInvoice"("businessId", "invoiceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "SalesInvoice_businessId_quoteId_key" ON "SalesInvoice"("businessId", "quoteId");

-- CreateIndex
CREATE UNIQUE INDEX "SalesInvoice_businessId_id_key" ON "SalesInvoice"("businessId", "id");

-- CreateIndex
CREATE INDEX "SalesInvoicePayment_businessId_invoiceId_idx" ON "SalesInvoicePayment"("businessId", "invoiceId");

-- CreateIndex
CREATE INDEX "SalesPaymentContext_businessId_customerId_updatedAt_idx" ON "SalesPaymentContext"("businessId", "customerId", "updatedAt");

-- CreateIndex
CREATE INDEX "SalesPaymentContext_businessId_bookingId_idx" ON "SalesPaymentContext"("businessId", "bookingId");

-- CreateIndex
CREATE INDEX "SalesPaymentContext_businessId_leadId_idx" ON "SalesPaymentContext"("businessId", "leadId");

-- CreateIndex
CREATE UNIQUE INDEX "McpAuthorizationRequest_codeHash_key" ON "McpAuthorizationRequest"("codeHash");

-- CreateIndex
CREATE INDEX "McpAuthorizationRequest_expiresAt_idx" ON "McpAuthorizationRequest"("expiresAt");

-- CreateIndex
CREATE INDEX "McpGrant_subjectUserId_revokedAt_idx" ON "McpGrant"("subjectUserId", "revokedAt");

-- CreateIndex
CREATE INDEX "McpGrant_businessId_idx" ON "McpGrant"("businessId");

-- CreateIndex
CREATE INDEX "McpToken_grantId_idx" ON "McpToken"("grantId");

-- CreateIndex
CREATE INDEX "McpToken_expiresAt_idx" ON "McpToken"("expiresAt");

-- CreateIndex
CREATE INDEX "McpOperation_businessId_createdAt_idx" ON "McpOperation"("businessId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "McpOperation_grantId_subjectUserId_idempotencyKey_key" ON "McpOperation"("grantId", "subjectUserId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "McpAuditEvent_businessId_createdAt_idx" ON "McpAuditEvent"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "McpAuditEvent_grantId_createdAt_idx" ON "McpAuditEvent"("grantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessInvitation_tokenHash_key" ON "BusinessInvitation"("tokenHash");

-- CreateIndex
CREATE INDEX "BusinessInvitation_businessId_createdAt_idx" ON "BusinessInvitation"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "BusinessInvitation_email_idx" ON "BusinessInvitation"("email");

-- CreateIndex
CREATE INDEX "Conversation_businessId_lastMessageAt_idx" ON "Conversation"("businessId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "Conversation_businessId_channel_lastMessageAt_idx" ON "Conversation"("businessId", "channel", "lastMessageAt");

-- CreateIndex
CREATE INDEX "Conversation_customerId_idx" ON "Conversation"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_businessId_channel_contactPhone_key" ON "Conversation"("businessId", "channel", "contactPhone");

-- CreateIndex
CREATE UNIQUE INDEX "Message_providerMessageId_key" ON "Message"("providerMessageId");

-- CreateIndex
CREATE INDEX "Message_conversationId_createdAt_idx" ON "Message"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "Message_status_idx" ON "Message"("status");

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

-- CreateIndex
CREATE UNIQUE INDEX "Payment_providerOrderId_key" ON "Payment"("providerOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_providerPaymentId_key" ON "Payment"("providerPaymentId");

-- CreateIndex
CREATE INDEX "Payment_businessId_createdAt_idx" ON "Payment"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_businessId_status_idx" ON "Payment"("businessId", "status");

-- CreateIndex
CREATE INDEX "Payment_businessId_mode_idx" ON "Payment"("businessId", "mode");

-- CreateIndex
CREATE INDEX "Payment_createdByUserId_idx" ON "Payment"("createdByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_businessId_receiptNumber_key" ON "Payment"("businessId", "receiptNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_businessId_receiptSeq_key" ON "Payment"("businessId", "receiptSeq");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessPlanSubscription_razorpaySubscriptionId_key" ON "BusinessPlanSubscription"("razorpaySubscriptionId");

-- CreateIndex
CREATE INDEX "BusinessPlanSubscription_businessId_paidThrough_idx" ON "BusinessPlanSubscription"("businessId", "paidThrough");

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

-- CreateIndex
CREATE UNIQUE INDEX "CallingSetupRequest_businessId_key" ON "CallingSetupRequest"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessWebsite_businessId_key" ON "BusinessWebsite"("businessId");

-- AddForeignKey
ALTER TABLE "AiCreditMovement" ADD CONSTRAINT "AiCreditMovement_businessId_jobId_fkey" FOREIGN KEY ("businessId", "jobId") REFERENCES "AiCreditJob"("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiCreditCost" ADD CONSTRAINT "AiCreditCost_businessId_jobId_fkey" FOREIGN KEY ("businessId", "jobId") REFERENCES "AiCreditJob"("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Business" ADD CONSTRAINT "Business_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusinessMembership" ADD CONSTRAINT "BusinessMembership_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusinessMembership" ADD CONSTRAINT "BusinessMembership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationToken" ADD CONSTRAINT "VerificationToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PasswordResetToken" ADD CONSTRAINT "PasswordResetToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusinessWeeklyHours" ADD CONSTRAINT "BusinessWeeklyHours_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "BusinessSettings"("businessId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffWeeklySchedule" ADD CONSTRAINT "StaffWeeklySchedule_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffLeave" ADD CONSTRAINT "StaffLeave_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallEvent" ADD CONSTRAINT "CallEvent_callId_fkey" FOREIGN KEY ("callId") REFERENCES "Call"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommunicationCampaignRecipient" ADD CONSTRAINT "CommunicationCampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "CommunicationCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerClassAttendee" ADD CONSTRAINT "OwnerClassAttendee_classId_fkey" FOREIGN KEY ("classId") REFERENCES "OwnerClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesInvoicePayment" ADD CONSTRAINT "SalesInvoicePayment_businessId_invoiceId_fkey" FOREIGN KEY ("businessId", "invoiceId") REFERENCES "SalesInvoice"("businessId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpAuthorizationRequest" ADD CONSTRAINT "McpAuthorizationRequest_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpAuthorizationRequest" ADD CONSTRAINT "McpAuthorizationRequest_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "McpGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpGrant" ADD CONSTRAINT "McpGrant_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpToken" ADD CONSTRAINT "McpToken_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "McpGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppWebAuthKey" ADD CONSTRAINT "WhatsAppWebAuthKey_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "WhatsAppWebSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Credit ledger invariants carried over from SQLite.
ALTER TABLE "AiCreditAccount" ADD CONSTRAINT "AiCreditAccount_nonnegative" CHECK (
        "availableCredits" >= 0 AND "heldCredits" >= 0 AND "grantedCredits" >= 0 AND "spentCredits" >= 0
    );

ALTER TABLE "AiCreditAccount" ADD CONSTRAINT "AiCreditAccount_conservation" CHECK (
        "grantedCredits" = "availableCredits" + "heldCredits" + "spentCredits"
    );

ALTER TABLE "AiCreditJob" ADD CONSTRAINT "AiCreditJob_amounts" CHECK (
        "maxCredits" >= 0 AND ("deliveredUnits" IS NULL OR "deliveredUnits" >= 0)
    );

ALTER TABLE "AiCreditJob" ADD CONSTRAINT "AiCreditJob_settlement_state" CHECK (
        ("status" = 'pending' AND "chargedCredits" IS NULL AND "settledAt" IS NULL) OR
        ("status" = 'succeeded' AND "chargedCredits" IS NOT NULL AND "chargedCredits" BETWEEN 0 AND "maxCredits" AND "settledAt" IS NOT NULL) OR
        ("status" = 'failed' AND "chargedCredits" IS NOT NULL AND "chargedCredits" = 0 AND "settledAt" IS NOT NULL)
    );

ALTER TABLE "AiCreditMovement" ADD CONSTRAINT "AiCreditMovement_amounts" CHECK (
        "credits" >= 0 AND (
            ("kind" = 'grant' AND "jobId" IS NULL AND "requestKey" IS NOT NULL AND "credits" > 0 AND "availableDelta" = "credits" AND "heldDelta" = 0) OR
            ("kind" = 'hold' AND "jobId" IS NOT NULL AND "availableDelta" = -"credits" AND "heldDelta" = "credits") OR
            ("kind" = 'settle' AND "jobId" IS NOT NULL AND "availableDelta" = 0 AND "heldDelta" = -"credits") OR
            ("kind" = 'release' AND "jobId" IS NOT NULL AND "credits" > 0 AND "availableDelta" = "credits" AND "heldDelta" = -"credits")
        )
    );

ALTER TABLE "AiCreditCost" ADD CONSTRAINT "AiCreditCost_amounts" CHECK (
        ("status" = 'unknown' AND "costMicros" IS NULL) OR
        ("status" = 'zero' AND "costMicros" IS NOT NULL AND "costMicros" = 0) OR
        ("status" IN ('reported', 'estimated') AND "costMicros" IS NOT NULL AND "costMicros" >= 0 AND "currency" IS NOT NULL)
    );
