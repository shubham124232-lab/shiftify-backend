-- Plan Manager guide (5 Nov 2026): a participant case per Plan Manager — authority, chosen permissions,
-- private notes and file records. Permissions are approved by the participant (or verified representative).
CREATE TABLE "PmCase" (
    "id" TEXT NOT NULL,
    "planManagerUserId" TEXT NOT NULL,
    "participantUserId" TEXT NOT NULL,
    "preferredName" TEXT,
    "area" TEXT,
    "fundingRoute" TEXT,
    "authorisingRole" TEXT,
    "authorisingPerson" TEXT,
    "sourcingAuthority" BOOLEAN NOT NULL DEFAULT false,
    "requestedPermissions" JSONB NOT NULL DEFAULT '[]',
    "approvedPermissions" JSONB NOT NULL DEFAULT '[]',
    "permissionStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "approvedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "notes" JSONB NOT NULL DEFAULT '[]',
    "files" JSONB NOT NULL DEFAULT '[]',
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PmCase_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PmCase_planManagerUserId_participantUserId_key" ON "PmCase"("planManagerUserId", "participantUserId");
CREATE INDEX "PmCase_participantUserId_idx" ON "PmCase"("participantUserId");
