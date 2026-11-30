-- Provider feature guide (5 Nov 2026): sales codes, subscription payments, commissions, referral rewards.
CREATE TABLE "SalesCode" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "salespersonName" TEXT NOT NULL,
    "salespersonEmail" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SalesCode_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SalesCode_code_key" ON "SalesCode"("code");

CREATE TABLE "SubscriptionPayment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "kind" TEXT NOT NULL,
    "listAmountAud" DECIMAL(10,2) NOT NULL,
    "discountAud" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "amountPaidAud" DECIMAL(10,2) NOT NULL,
    "discountSource" TEXT,
    "code" TEXT,
    "salesCodeId" TEXT,
    "referralId" TEXT,
    "rewardId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'SUCCEEDED',
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "mockReceiptRef" TEXT,
    "refundedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SubscriptionPayment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SubscriptionPayment_userId_createdAt_idx" ON "SubscriptionPayment"("userId", "createdAt");
CREATE INDEX "SubscriptionPayment_subscriptionId_periodStart_idx" ON "SubscriptionPayment"("subscriptionId", "periodStart");
CREATE INDEX "SubscriptionPayment_salesCodeId_idx" ON "SubscriptionPayment"("salesCodeId");

CREATE TABLE "SalesCommission" (
    "id" TEXT NOT NULL,
    "salesCodeId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amountAud" DECIMAL(10,2) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "availableAt" TIMESTAMP(3),
    "paidOutAt" TIMESTAMP(3),
    "reversedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SalesCommission_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SalesCommission_paymentId_key" ON "SalesCommission"("paymentId");
CREATE INDEX "SalesCommission_salesCodeId_status_idx" ON "SalesCommission"("salesCodeId", "status");

CREATE TABLE "ReferralReward" (
    "id" TEXT NOT NULL,
    "referrerUserId" TEXT NOT NULL,
    "milestone" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'UNLOCKED',
    "unlockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),
    "paymentId" TEXT,
    CONSTRAINT "ReferralReward_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReferralReward_referrerUserId_milestone_key" ON "ReferralReward"("referrerUserId", "milestone");
