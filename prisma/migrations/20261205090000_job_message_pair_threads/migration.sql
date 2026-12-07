-- Per-pair message threads: poster side <-> one responder (privacy fix).
ALTER TABLE "JobMessage" ADD COLUMN "counterpartUserId" TEXT;

-- Backfill 1: a message sent by a responder belongs to that responder's thread.
UPDATE "JobMessage" m
SET "counterpartUserId" = m."senderUserId"
FROM "SupportRequest" j
WHERE j."id" = m."jobId"
  AND m."senderUserId" IS DISTINCT FROM j."postedByUserId"
  AND m."senderUserId" IS DISTINCT FROM j."forParticipantUserId";

-- Backfill 2: a message sent by the poster side goes to the selected responder,
-- else to the responder who most recently wrote before it, else the only applicant.
UPDATE "JobMessage" m
SET "counterpartUserId" = COALESCE(
  j."selectedApplicantUserId",
  (SELECT p."senderUserId" FROM "JobMessage" p
     WHERE p."jobId" = m."jobId"
       AND p."createdAt" <= m."createdAt"
       AND p."senderUserId" IS DISTINCT FROM j."postedByUserId"
       AND p."senderUserId" IS DISTINCT FROM j."forParticipantUserId"
     ORDER BY p."createdAt" DESC LIMIT 1),
  (SELECT MIN(a."applicantUserId") FROM "JobApplication" a
     WHERE a."jobId" = m."jobId"
     HAVING COUNT(DISTINCT a."applicantUserId") = 1)
)
FROM "SupportRequest" j
WHERE j."id" = m."jobId"
  AND m."counterpartUserId" IS NULL
  AND (m."senderUserId" IS NOT DISTINCT FROM j."postedByUserId"
       OR m."senderUserId" IS NOT DISTINCT FROM j."forParticipantUserId");

CREATE INDEX "JobMessage_jobId_counterpartUserId_createdAt_idx" ON "JobMessage"("jobId", "counterpartUserId", "createdAt");
