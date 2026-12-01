-- AlterTable
ALTER TABLE "ProviderProfile" ADD COLUMN     "businessVerificationReason" TEXT,
ADD COLUMN     "businessVerificationStatus" TEXT NOT NULL DEFAULT 'NOT_SUBMITTED',
ADD COLUMN     "businessVerificationSubmittedAt" TIMESTAMP(3),
ADD COLUMN     "businessVerifiedAt" TIMESTAMP(3);

