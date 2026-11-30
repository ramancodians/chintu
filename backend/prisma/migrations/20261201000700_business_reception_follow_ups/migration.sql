ALTER TABLE "ScheduledJob"
  ADD COLUMN "receptionFollowUpKey" TEXT,
  ADD COLUMN "receptionFollowUp" JSONB;

CREATE UNIQUE INDEX "ScheduledJob_receptionFollowUpKey_key"
  ON "ScheduledJob"("receptionFollowUpKey");

CREATE INDEX "ScheduledJob_reception_follow_up_due_idx"
  ON "ScheduledJob"("nextRunAt", "id")
  WHERE "receptionFollowUpKey" IS NOT NULL AND "status" = 'ACTIVE';
