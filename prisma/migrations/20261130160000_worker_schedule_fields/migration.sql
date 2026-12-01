-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AvailabilityListingType" ADD VALUE 'SPECIFIC_DATE';
ALTER TYPE "AvailabilityListingType" ADD VALUE 'WEEKLY';
ALTER TYPE "AvailabilityListingType" ADD VALUE 'WEEKEND';
ALTER TYPE "AvailabilityListingType" ADD VALUE 'OVERNIGHT';
ALTER TYPE "AvailabilityListingType" ADD VALUE 'TEMPORARY_COVER';

-- AlterTable
ALTER TABLE "AvailabilityListing" ADD COLUMN     "audience" TEXT,
ADD COLUMN     "days" TEXT,
ADD COLUMN     "expiryMode" TEXT,
ADD COLUMN     "rateDisplay" TEXT,
ADD COLUMN     "timeBlock" TEXT;

