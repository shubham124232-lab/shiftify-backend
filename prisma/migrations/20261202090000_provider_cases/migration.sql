-- CreateTable
CREATE TABLE "ProviderCase" (
    "id" TEXT NOT NULL,
    "providerUserId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "service" TEXT NOT NULL,
    "suburb" TEXT NOT NULL,
    "branchId" TEXT,
    "ownerName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "authorityRecordedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderCase_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "SupportRequest" ADD COLUMN "providerCaseId" TEXT;

-- CreateIndex
CREATE INDEX "ProviderCase_providerUserId_status_idx" ON "ProviderCase"("providerUserId", "status");

-- CreateIndex
CREATE INDEX "SupportRequest_providerCaseId_idx" ON "SupportRequest"("providerCaseId");
