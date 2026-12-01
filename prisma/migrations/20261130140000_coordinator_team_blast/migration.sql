-- AlterTable
ALTER TABLE "ParticipantProfile" ADD COLUMN     "communicationPreferences" TEXT,
ADD COLUMN     "supportGoal" TEXT,
ADD COLUMN     "supportNeedsSummary" TEXT;

-- AlterTable
ALTER TABLE "SavedProfessional" ADD COLUMN     "tags" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "ProviderProfile" ADD COLUMN     "smsShiftOptIn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "smsShiftOptInAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "OrgTeamMember" (
    "id" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "ownerRole" "UserRole" NOT NULL,
    "name" TEXT,
    "email" TEXT NOT NULL,
    "memberRole" TEXT NOT NULL,
    "assignedCaseIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'INVITED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrgTeamMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftBlast" (
    "id" TEXT NOT NULL,
    "senderUserId" TEXT NOT NULL,
    "senderRole" "UserRole" NOT NULL,
    "jobId" TEXT NOT NULL,
    "recipientType" TEXT NOT NULL,
    "radiusKm" INTEGER NOT NULL,
    "availableNowOnly" BOOLEAN NOT NULL DEFAULT false,
    "recipientUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "messageText" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SIMULATED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShiftBlast_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrgTeamMember_ownerUserId_ownerRole_email_key" ON "OrgTeamMember"("ownerUserId", "ownerRole", "email");

-- CreateIndex
CREATE INDEX "ShiftBlast_senderUserId_createdAt_idx" ON "ShiftBlast"("senderUserId", "createdAt");

-- CreateIndex
CREATE INDEX "ShiftBlast_jobId_idx" ON "ShiftBlast"("jobId");

