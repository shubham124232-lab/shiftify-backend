-- Drop the roster (no-login) team member model. Every team member now has a login: the team record is ProviderWorkerLink.
-- Roster-only offers and availability replies are removed first, because their teamMemberId link is dropped with the table.
DELETE FROM "InternalShiftOffer" WHERE "memberType" = 'ROSTER';
DELETE FROM "TeamAvailabilityReply" WHERE "memberType" = 'ROSTER';

-- DropForeignKey
ALTER TABLE "ProviderTeamMember" DROP CONSTRAINT "ProviderTeamMember_branchId_fkey";

-- DropForeignKey
ALTER TABLE "ProviderTeamMember" DROP CONSTRAINT "ProviderTeamMember_claimedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "ProviderTeamMember" DROP CONSTRAINT "ProviderTeamMember_providerUserId_fkey";

-- DropForeignKey
ALTER TABLE "ProviderWorkerLink" DROP CONSTRAINT "ProviderWorkerLink_teamMemberId_fkey";

-- AlterTable
ALTER TABLE "InternalShiftOffer" DROP COLUMN "teamMemberId";

-- AlterTable
ALTER TABLE "ProviderWorkerLink" DROP COLUMN "teamMemberId";

-- AlterTable
ALTER TABLE "TeamAvailabilityReply" DROP COLUMN "teamMemberId";

-- DropTable
DROP TABLE "ProviderTeamMember";

