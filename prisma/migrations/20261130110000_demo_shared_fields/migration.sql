-- AlterTable
ALTER TABLE "WorkerProfile" ADD COLUMN     "smsShiftOptIn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "smsShiftOptInAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "PmCase" ADD COLUMN     "authorityReviewAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "CoordinatorParticipantConnection" ADD COLUMN     "authorityReviewAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SupportTicket" ADD COLUMN     "attachmentMime" TEXT,
ADD COLUMN     "attachmentName" TEXT,
ADD COLUMN     "attachmentPath" TEXT,
ADD COLUMN     "attachmentSize" INTEGER;

