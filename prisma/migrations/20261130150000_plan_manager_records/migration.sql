-- AlterTable
ALTER TABLE "PmCase" ADD COLUMN     "details" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "PmReferralRecord" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "planManagerUserId" TEXT NOT NULL,
    "ownerTeamMemberId" TEXT,
    "followUpAt" TIMESTAMP(3),
    "notes" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PmReferralRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PmWorkspaceItem" (
    "id" TEXT NOT NULL,
    "planManagerUserId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "body" TEXT,
    "recordType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PmWorkspaceItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PmReferralRecord_jobId_key" ON "PmReferralRecord"("jobId");

-- CreateIndex
CREATE INDEX "PmReferralRecord_planManagerUserId_followUpAt_idx" ON "PmReferralRecord"("planManagerUserId", "followUpAt");

-- CreateIndex
CREATE INDEX "PmWorkspaceItem_planManagerUserId_kind_idx" ON "PmWorkspaceItem"("planManagerUserId", "kind");

