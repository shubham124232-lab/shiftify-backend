-- CreateTable
CREATE TABLE "ParticipantSupportPerson" (
    "id" TEXT NOT NULL,
    "participantUserId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "withdrawnAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParticipantSupportPerson_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ParticipantSupportPerson_participantUserId_idx" ON "ParticipantSupportPerson"("participantUserId");

