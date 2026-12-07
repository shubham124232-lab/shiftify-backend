-- Pending offers (ASSIGNED, not yet confirmed by the worker/provider) become OFFERED.
UPDATE "SupportRequest"
SET "status" = 'OFFERED'
WHERE "status" = 'ASSIGNED'
  AND "workerConfirmedAt" IS NULL
  AND "selectedAt" IS NOT NULL;
