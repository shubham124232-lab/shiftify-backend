import { prisma } from "../../lib/prisma";
import { BadRequestError, ConflictError, NotFoundError } from "../../lib/errors";

// M2 managed worker ↔ branch links. Only the owner and ADMINISTRATOR create or remove them (enforced in the controller).
// Links are never created automatically: every link is an explicit action by an owner or administrator.

export async function listWorkerLinks(orgId: string) {
  return prisma.providerWorkerLink.findMany({
    where:   { providerUserId: orgId, removedAt: null },
    select:  {
      id: true, workerUserId: true, branchId: true, teamMemberId: true, createdAt: true,
      worker: { select: { id: true, name: true } },
      branch: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: "asc" },
  });
}

export async function createWorkerLink(
  orgId: string,
  actorPersonId: string,
  input: { workerUserId: string; branchId: string; teamMemberId?: string | null },
) {
  const branch = await prisma.providerBranch.findFirst({
    where:  { id: input.branchId, providerUserId: orgId, isActive: true },
    select: { id: true },
  });
  if (!branch) throw new NotFoundError("That branch isn't on your organisation.");

  const worker = await prisma.user.findUnique({
    where:  { id: input.workerUserId },
    select: { id: true, status: true, accountType: true, parentUserId: true, roles: { select: { role: true } } },
  });
  if (!worker || worker.parentUserId !== orgId || worker.accountType !== "MANAGED") {
    throw new BadRequestError("That isn't a worker on your team.");
  }
  if (!worker.roles.some((r) => r.role === "SUPPORT_WORKER")) throw new BadRequestError("That user is not a support worker.");
  if (worker.status !== "ACTIVE") throw new BadRequestError("That worker's setup isn't finished yet.");

  if (input.teamMemberId) {
    const roster = await prisma.providerTeamMember.findFirst({
      where:  { id: input.teamMemberId, providerUserId: orgId, removedAt: null },
      select: { id: true },
    });
    if (!roster) throw new NotFoundError("That roster record isn't on your organisation.");
  }

  const key = { providerUserId: orgId, workerUserId: input.workerUserId, branchId: input.branchId };
  const existing = await prisma.providerWorkerLink.findUnique({ where: { providerUserId_workerUserId_branchId: key } });
  if (existing && !existing.removedAt) throw new ConflictError("This worker is already linked to that branch.");
  if (existing) {
    return prisma.providerWorkerLink.update({
      where:  { id: existing.id },
      data:   { removedAt: null, teamMemberId: input.teamMemberId ?? null, createdByUserId: actorPersonId },
      select: { id: true, workerUserId: true, branchId: true, teamMemberId: true },
    });
  }
  return prisma.providerWorkerLink.create({
    data:   { ...key, teamMemberId: input.teamMemberId ?? null, createdByUserId: actorPersonId },
    select: { id: true, workerUserId: true, branchId: true, teamMemberId: true },
  });
}

export async function removeWorkerLink(orgId: string, linkId: string) {
  const link = await prisma.providerWorkerLink.findFirst({ where: { id: linkId, providerUserId: orgId, removedAt: null }, select: { id: true } });
  if (!link) throw new NotFoundError("That link wasn't found.");
  await prisma.providerWorkerLink.update({ where: { id: linkId }, data: { removedAt: new Date() } });
  return { ok: true };
}
