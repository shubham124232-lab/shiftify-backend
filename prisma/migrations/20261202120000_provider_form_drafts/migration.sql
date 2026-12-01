-- CreateTable
CREATE TABLE "ProviderFormDraft" (
    "id" TEXT NOT NULL,
    "providerUserId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refId" TEXT NOT NULL DEFAULT 'new',
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderFormDraft_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderFormDraft_providerUserId_kind_refId_key" ON "ProviderFormDraft"("providerUserId", "kind", "refId");
