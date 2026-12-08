-- M2 (approved 2026-12-08): managed worker <-> Provider branch link. Additive; no existing rows are linked.
-- CreateTable
CREATE TABLE "ProviderWorkerLink" (
    "id" TEXT NOT NULL,
    "providerUserId" TEXT NOT NULL,
    "workerUserId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "teamMemberId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "ProviderWorkerLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderWorkerLink_workerUserId_idx" ON "ProviderWorkerLink"("workerUserId");

-- CreateIndex
CREATE INDEX "ProviderWorkerLink_branchId_idx" ON "ProviderWorkerLink"("branchId");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderWorkerLink_providerUserId_workerUserId_branchId_key" ON "ProviderWorkerLink"("providerUserId", "workerUserId", "branchId");

-- AddForeignKey
ALTER TABLE "ProviderWorkerLink" ADD CONSTRAINT "ProviderWorkerLink_providerUserId_fkey" FOREIGN KEY ("providerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderWorkerLink" ADD CONSTRAINT "ProviderWorkerLink_workerUserId_fkey" FOREIGN KEY ("workerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderWorkerLink" ADD CONSTRAINT "ProviderWorkerLink_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "ProviderBranch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderWorkerLink" ADD CONSTRAINT "ProviderWorkerLink_teamMemberId_fkey" FOREIGN KEY ("teamMemberId") REFERENCES "ProviderTeamMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderWorkerLink" ADD CONSTRAINT "ProviderWorkerLink_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
