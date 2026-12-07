-- Part B: self-declared NDIS registration on ProviderProfile (additive only).
ALTER TABLE "ProviderProfile" ADD COLUMN "registeredSupports" JSONB,
ADD COLUMN "registrationExpiryDate" TIMESTAMP(3),
ADD COLUMN "registrationDeclaredAt" TIMESTAMP(3);
