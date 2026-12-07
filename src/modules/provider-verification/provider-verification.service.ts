// Provider minimum business checks (client demo sites, Nov 2026): the Provider submits, an authorised Shiftify
// reviewer records the result. Payment never approves a business. Blocking is switched on with
// ENABLE_PROVIDER_VERIFICATION_GATE=true; keep it off until the Verification centre and Admin review screens are live.
import { prisma } from "../../lib/prisma";
import { notify } from "../../lib/notify";
import { ApiError, BadRequestError, NotFoundError } from "../../lib/errors";
import { categoryLabel, registrationCategoryFor } from "../../lib/provider-categories";

// Booking flow v3 Part B: NDIA-managed, mixed and to-discuss funding need a self-declared NDIS registration.
export const NDIA_RULE_FUNDING_TYPES = ["NDIA_MANAGED", "MIXED", "DISCUSS"] as const;

export type NdiaJob = { fundingType: string | null; category: string | null; scheduledEndAt: Date };
export type NdiaProfile = { ndisRegistered: boolean; registeredSupports: unknown; registrationExpiryDate: Date | null };

/** Pure rule, so job lists can compute `ndiaEligible` from one profile read. Support Workers are never checked. */
export function ndiaEligibility(profile: NdiaProfile | null, job: NdiaJob): { eligible: boolean; reason: string | null } {
  if (!job.fundingType || !(NDIA_RULE_FUNDING_TYPES as readonly string[]).includes(job.fundingType)) return { eligible: true, reason: null };
  const need = registrationCategoryFor(job.category);
  const fundingNote = job.fundingType === "NDIA_MANAGED" ? "This request uses NDIA-managed funding." : "This request may use NDIA-managed funding.";
  if (!profile?.ndisRegistered) {
    return { eligible: false, reason: `${fundingNote} Add your NDIS provider registration in your profile to respond.` };
  }
  const supports = Array.isArray(profile.registeredSupports) ? profile.registeredSupports : [];
  if (!need || !supports.includes(need)) {
    return { eligible: false, reason: `${fundingNote} Add ${need ? categoryLabel(need) : "this support"} to your NDIS registered supports in your profile to respond.` };
  }
  if (profile.registrationExpiryDate && profile.registrationExpiryDate <= job.scheduledEndAt) {
    return { eligible: false, reason: "Your NDIS registration expires before this shift ends. Update your registration expiry date in your profile to respond." };
  }
  return { eligible: true, reason: null };
}

export async function assertNdiaEligible(providerUserId: string, job: NdiaJob): Promise<void> {
  const profile = await prisma.providerProfile.findUnique({
    where:  { userId: providerUserId },
    select: { ndisRegistered: true, registeredSupports: true, registrationExpiryDate: true },
  });
  const result = ndiaEligibility(profile, job);
  if (!result.eligible) throw new ApiError(403, "NOT_ELIGIBLE", result.reason ?? "Not eligible for this NDIA-managed request.");
}

export const BUSINESS_REVIEW_RESULTS = ["VERIFIED", "MORE_INFO_NEEDED", "UNABLE_TO_VERIFY"] as const;
export type BusinessReviewResult = (typeof BUSINESS_REVIEW_RESULTS)[number];

export const providerVerificationGateOn = () => process.env.ENABLE_PROVIDER_VERIFICATION_GATE === "true";

const STATUS_SELECT = {
  userId: true, businessName: true, abn: true, businessAddress: true, ndisRegistered: true,
  businessVerificationStatus: true, businessVerificationReason: true,
  businessVerificationSubmittedAt: true, businessVerifiedAt: true,
} as const;

async function profileOf(userId: string) {
  const profile = await prisma.providerProfile.findUnique({ where: { userId }, select: STATUS_SELECT });
  if (!profile) throw new NotFoundError("Complete your organisation details first.");
  return profile;
}

export function getBusinessVerification(userId: string) {
  return profileOf(userId);
}

export async function submitBusinessVerification(userId: string) {
  const p = await profileOf(userId);
  if (p.businessVerificationStatus === "SUBMITTED") throw new BadRequestError("Your business checks are already waiting for review.");
  if (p.businessVerificationStatus === "VERIFIED") throw new BadRequestError("Your business is already verified.");
  const missing = [!p.businessName?.trim() && "business name", !p.abn && "ABN", !p.businessAddress?.trim() && "business address"].filter(Boolean);
  if (missing.length) throw new BadRequestError(`Add your ${missing.join(", ")} before submitting.`);
  return prisma.providerProfile.update({
    where: { userId },
    data: { businessVerificationStatus: "SUBMITTED", businessVerificationReason: null, businessVerificationSubmittedAt: new Date() },
    select: STATUS_SELECT,
  });
}

export function listBusinessVerificationQueue() {
  return prisma.providerProfile.findMany({
    where: { businessVerificationStatus: "SUBMITTED" },
    orderBy: { businessVerificationSubmittedAt: "asc" },
    select: STATUS_SELECT,
  });
}

export async function reviewBusinessVerification(adminId: string, providerUserId: string, input: { result?: unknown; reason?: unknown }) {
  if (adminId === providerUserId) throw new BadRequestError("You can't review your own business.");
  const result = BUSINESS_REVIEW_RESULTS.find((r) => r === input.result);
  if (!result) throw new BadRequestError("Choose a review result.");
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason || reason.length > 300) throw new BadRequestError("Record a short reason, up to 300 characters.");
  const p = await profileOf(providerUserId);
  if (p.businessVerificationStatus === "NOT_SUBMITTED") throw new BadRequestError("This business hasn't been submitted for review.");
  const updated = await prisma.providerProfile.update({
    where: { userId: providerUserId },
    data: { businessVerificationStatus: result, businessVerificationReason: reason, businessVerifiedAt: result === "VERIFIED" ? new Date() : null },
    select: STATUS_SELECT,
  });
  void notify.sendPushNotification(providerUserId, "Business verification update",
    result === "VERIFIED" ? "Your minimum business checks passed." : "Your business checks need attention. Open the Verification centre for details.", {});
  return updated;
}

export async function assertProviderVerified(userId: string) {
  if (!providerVerificationGateOn()) return;
  const p = await prisma.providerProfile.findUnique({ where: { userId }, select: { businessVerificationStatus: true } });
  if (p?.businessVerificationStatus !== "VERIFIED") {
    throw new ApiError(403, "VERIFICATION_REQUIRED", "Your completed action is saved. Minimum business checks must pass before you can continue.");
  }
}
