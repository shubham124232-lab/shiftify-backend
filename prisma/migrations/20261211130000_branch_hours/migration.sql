-- Additive: branch weekly hours and branch unavailability (booking flow spec: hours are set per branch, not per worker).
CREATE TABLE "BranchAvailability" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "dayOfWeek" "WeekDay" NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BranchAvailability_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BranchAvailability_branchId_dayOfWeek_idx" ON "BranchAvailability"("branchId", "dayOfWeek");

ALTER TABLE "BranchAvailability" ADD CONSTRAINT "BranchAvailability_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "ProviderBranch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "BranchUnavailability" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "startTime" TEXT,
    "endTime" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BranchUnavailability_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BranchUnavailability_branchId_date_idx" ON "BranchUnavailability"("branchId", "date");

ALTER TABLE "BranchUnavailability" ADD CONSTRAINT "BranchUnavailability_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "ProviderBranch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
