-- CreateTable
CREATE TABLE "WorkerCheckRecord" (
    "id" TEXT NOT NULL,
    "workerUserId" TEXT NOT NULL,
    "checkId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NOT_SUBMITTED',
    "version" INTEGER NOT NULL DEFAULT 0,
    "documentId" TEXT,
    "consentAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "reviewerUserId" TEXT,
    "reviewerName" TEXT,
    "reason" TEXT,
    "requiresReplacement" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkerCheckRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkerCheckAudit" (
    "id" TEXT NOT NULL,
    "workerUserId" TEXT NOT NULL,
    "checkId" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorLabel" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkerCheckAudit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkerCheckConfig" (
    "workerUserId" TEXT NOT NULL,
    "independent" BOOLEAN NOT NULL DEFAULT true,
    "children" BOOLEAN NOT NULL DEFAULT false,
    "transport" BOOLEAN NOT NULL DEFAULT false,
    "professional" BOOLEAN NOT NULL DEFAULT false,
    "specialist" BOOLEAN NOT NULL DEFAULT false,
    "qualification" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkerCheckConfig_pkey" PRIMARY KEY ("workerUserId")
);

-- CreateIndex
CREATE INDEX "WorkerCheckRecord_status_idx" ON "WorkerCheckRecord"("status");

-- CreateIndex
CREATE UNIQUE INDEX "WorkerCheckRecord_workerUserId_checkId_key" ON "WorkerCheckRecord"("workerUserId", "checkId");

-- CreateIndex
CREATE INDEX "WorkerCheckAudit_workerUserId_createdAt_idx" ON "WorkerCheckAudit"("workerUserId", "createdAt");

