import type { UserRole } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { NotFoundError, ForbiddenError, ApiError } from "../../lib/errors";
import { hasWorkerBasic } from "../subscriptions/subscription.service";
import { assertWorkerChecksReady } from "../worker-checks/worker-checks.service";
import type { CreateAvailabilityListingInput, UpdateAvailabilityListingInput } from "../../validators/availability-listing.schema";

// Support Worker guide (5 Nov 2026): My Schedule is included in Basic. Free or exhausted workers keep their existing
// records visible but need Basic to publish or re-activate a schedule.
async function requireBasicToPublish(workerUserId: string) {
  if (!(await hasWorkerBasic(workerUserId))) {
    throw new ApiError(403, "SUBSCRIPTION_REQUIRED", "My Schedule is included in Shiftify Basic. Choose Basic on the Membership page to publish working times.");
  }
}

export async function createAvailabilityListing(workerUserId: string, data: CreateAvailabilityListingInput) {
  await requireBasicToPublish(workerUserId); // new schedules are created ACTIVE
  await assertWorkerChecksReady(workerUserId);
  return prisma.availabilityListing.create({
    data: { workerUserId, ...data, startDate: data.startDate ?? new Date() },
  });
}

// SW doc Window 26 "Manage availability" — every listing the worker has posted,
// across all lifecycle states, newest first.
export async function listMyAvailabilityListings(workerUserId: string) {
  return prisma.availabilityListing.findMany({
    where: { workerUserId },
    orderBy: { createdAt: "desc" },
  });
}

async function requireOwnedListing(workerUserId: string, id: string) {
  const existing = await prisma.availabilityListing.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("Availability listing not found");
  if (existing.workerUserId !== workerUserId) throw new ForbiddenError("Not your availability listing");
  return existing;
}

export async function updateAvailabilityListing(workerUserId: string, id: string, data: UpdateAvailabilityListingInput) {
  const existing = await requireOwnedListing(workerUserId, id);
  if (data.status === "ACTIVE" && existing.status !== "ACTIVE") {
    await requireBasicToPublish(workerUserId);
    await assertWorkerChecksReady(workerUserId);
  }
  return prisma.availabilityListing.update({ where: { id }, data });
}

export async function deleteAvailabilityListing(workerUserId: string, id: string) {
  await requireOwnedListing(workerUserId, id);
  await prisma.availabilityListing.delete({ where: { id } });
}

// SW doc Windows 24-25 browse-side — requesters looking for a generally
// available worker rather than posting a specific job. ACTIVE + not-expired only.
const AUDIENCE_BY_ROLE: Partial<Record<UserRole, string>> = {
  PARTICIPANT: "PARTICIPANTS",
  COORDINATOR: "COORDINATORS",
  PROVIDER:    "PROVIDERS",
};

// "Pause when booked": a confirmed booking pauses the schedules the worker marked that way.
export async function pauseSchedulesOnBooking(workerUserId: string) {
  await prisma.availabilityListing.updateMany({
    where: { workerUserId, status: "ACTIVE", expiryMode: "PAUSE_WHEN_BOOKED" },
    data:  { status: "PAUSED" },
  });
}

export async function browseAvailabilityListings(filters: { category?: string; suburb?: string; state?: string }, viewerRole?: UserRole) {
  const now = new Date();
  const audience = viewerRole ? AUDIENCE_BY_ROLE[viewerRole] : undefined;
  return prisma.availabilityListing.findMany({
    where: {
      status: "ACTIVE",
      visibility: "ALL",
      AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        { OR: [{ audience: null }, ...(audience ? [{ audience }] : [])] },
      ],
      ...(filters.suburb ? { suburb: { contains: filters.suburb, mode: "insensitive" } } : {}),
      ...(filters.state ? { state: filters.state } : {}),
      ...(filters.category ? { services: { array_contains: filters.category } } : {}),
    },
    include: {
      worker: { select: { id: true, name: true, avatarUrl: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
}
