-- SC feature guide (27 Oct 2026) and worker verification guide (30 Oct 2026).
CREATE TABLE "CoordinatorCase" (
    "id" TEXT NOT NULL,
    "coordinatorUserId" TEXT NOT NULL,
    "participantUserId" TEXT NOT NULL,
    "preferences" TEXT,
    "notes" JSONB NOT NULL DEFAULT '[]',
    "files" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CoordinatorCase_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CoordinatorCase_coordinatorUserId_participantUserId_key" ON "CoordinatorCase"("coordinatorUserId", "participantUserId");

CREATE TABLE "EngagementReview" (
    "id" TEXT NOT NULL,
    "reviewerUserId" TEXT NOT NULL,
    "reviewerRole" "UserRole" NOT NULL,
    "workerUserId" TEXT NOT NULL,
    "jobId" TEXT,
    "engagingParty" TEXT NOT NULL,
    "acknowledged" BOOLEAN NOT NULL DEFAULT true,
    "checksSnapshot" JSONB NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EngagementReview_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EngagementReview_reviewerUserId_workerUserId_idx" ON "EngagementReview"("reviewerUserId", "workerUserId");
CREATE INDEX "EngagementReview_jobId_idx" ON "EngagementReview"("jobId");
