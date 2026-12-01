-- CreateTable
CREATE TABLE "PmStoredFile" (
    "id" TEXT NOT NULL,
    "planManagerUserId" TEXT NOT NULL,
    "recordKey" TEXT NOT NULL,
    "filePath" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PmStoredFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PmStoredFile_planManagerUserId_recordKey_key" ON "PmStoredFile"("planManagerUserId", "recordKey");
