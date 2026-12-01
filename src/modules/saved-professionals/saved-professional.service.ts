import { prisma } from "../../lib/prisma";
import { NotFoundError, ConflictError, BadRequestError } from "../../lib/errors";
import type { CreateSavedProfessionalInput, UpdateSavedProfessionalInput } from "../../validators/saved-professional.schema";

// ─── Save a worker/provider profile (SC-SV01/02) ───────────────────────────────

export async function saveProfessional(ownerUserId: string, input: CreateSavedProfessionalInput) {
  const professional = await prisma.user.findUnique({
    where:   { id: input.professionalUserId },
    include: { roles: true },
  });
  if (!professional || !professional.roles.some((r) => ["SUPPORT_WORKER", "PROVIDER"].includes(r.role))) {
    throw new NotFoundError("Worker or provider not found");
  }

  const existing = await prisma.savedProfessional.findFirst({
    where: {
      ownerUserId,
      professionalUserId: input.professionalUserId,
      listType: input.listType,
      forParticipantUserId: input.forParticipantUserId ?? null,
    },
  });
  if (existing) throw new ConflictError("Already saved to this list");

  return prisma.savedProfessional.create({
    data: {
      ownerUserId,
      professionalUserId: input.professionalUserId,
      note: input.note,
      listType: input.listType,
      forParticipantUserId: input.forParticipantUserId,
      tags: input.tags ?? [],
    },
    include: {
      professional: {
        select: {
          id: true, name: true, avatarUrl: true,
          roles: { select: { role: true } },
          workerProfile:   { select: { rating: true, totalReviews: true, hourlyRate: true, servicesOffered: true, suburb: true, state: true } },
          providerProfile: { select: { averageRating: true, totalRatings: true, coreServices: true, businessName: true } },
        },
      },
    },
  });
}

// ─── Edit the private note and tags ────────────────────────────────────────────

export async function updateSavedProfessional(ownerUserId: string, id: string, input: UpdateSavedProfessionalInput) {
  const existing = await prisma.savedProfessional.findFirst({ where: { id, ownerUserId }, select: { id: true } });
  if (!existing) throw new NotFoundError("Not saved");
  return prisma.savedProfessional.update({ where: { id }, data: input });
}

// ─── "Do not invite" ───────────────────────────────────────────────────────────
// A general entry applies to every request the owner posts; an entry saved for one
// participant applies only to that participant's requests.

export async function listDoNotInviteIds(ownerUserId: string, forParticipantUserId: string | null): Promise<Set<string>> {
  const rows = await prisma.savedProfessional.findMany({
    where: {
      ownerUserId,
      listType: "DO_NOT_INVITE",
      OR: [{ forParticipantUserId: null }, ...(forParticipantUserId ? [{ forParticipantUserId }] : [])],
    },
    select: { professionalUserId: true },
  });
  return new Set(rows.map((r) => r.professionalUserId));
}

export async function assertNotDoNotInvite(ownerUserId: string, professionalUserId: string, forParticipantUserId: string | null) {
  if ((await listDoNotInviteIds(ownerUserId, forParticipantUserId)).has(professionalUserId)) {
    throw new BadRequestError("This professional is on your Do not invite list. Remove them from that list first.");
  }
}

// ─── List saved professionals ──────────────────────────────────────────────────

export async function listSavedProfessionals(ownerUserId: string, listType?: string) {
  return prisma.savedProfessional.findMany({
    where: { ownerUserId, ...(listType ? { listType } : {}) },
    orderBy: { createdAt: "desc" },
    include: {
      professional: {
        select: {
          id: true, name: true, avatarUrl: true,
          roles: { select: { role: true } },
          workerProfile:   { select: { rating: true, totalReviews: true, hourlyRate: true, servicesOffered: true, suburb: true, state: true, isAvailableNow: true, languagesSpoken: true, travelRadiusKm: true } },
          providerProfile: { select: { averageRating: true, totalRatings: true, coreServices: true, businessName: true } },
        },
      },
    },
  });
}

// ─── Remove a saved professional ───────────────────────────────────────────────

export async function removeSavedProfessional(
  ownerUserId: string,
  professionalUserId: string,
  listType: string = "GENERAL",
  forParticipantUserId?: string,
) {
  const existing = await prisma.savedProfessional.findFirst({
    where: {
      ownerUserId,
      professionalUserId,
      listType,
      forParticipantUserId: forParticipantUserId ?? null,
    },
  });
  if (!existing) throw new NotFoundError("Not saved");
  await prisma.savedProfessional.delete({ where: { id: existing.id } });
}
