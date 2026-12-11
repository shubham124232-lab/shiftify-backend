-- Additive: optional part-day unavailability. NULL startTime/endTime = the whole day is blocked (existing rows).
ALTER TABLE "WorkerUnavailability" ADD COLUMN IF NOT EXISTS "startTime" TEXT, ADD COLUMN IF NOT EXISTS "endTime" TEXT;
