-- Additive: 10-minute worker window on internal shift offers.
ALTER TABLE "InternalShiftOffer" ADD COLUMN IF NOT EXISTS "windowExpiresAt" TIMESTAMP(3);
