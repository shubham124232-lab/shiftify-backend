-- M1 (approved 2026-12-08): actual human creator of a request. NULL for historical rows (never backfilled).
-- AlterTable
ALTER TABLE "SupportRequest" ADD COLUMN "createdByActorUserId" TEXT;

-- CreateIndex
CREATE INDEX "SupportRequest_createdByActorUserId_idx" ON "SupportRequest"("createdByActorUserId");

-- AddForeignKey
ALTER TABLE "SupportRequest" ADD CONSTRAINT "SupportRequest_createdByActorUserId_fkey" FOREIGN KEY ("createdByActorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
