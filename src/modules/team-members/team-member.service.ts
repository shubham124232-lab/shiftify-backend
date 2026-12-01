// Organisation & team for Coordinators and Plan Managers: colleague invitation records and the cases
// assigned to each. The records do not give a colleague sign-in access to any case.

import type { UserRole } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { BadRequestError, ConflictError, NotFoundError } from "../../lib/errors";
import type { InviteTeamMemberInput, UpdateTeamMemberInput } from "../../validators/team-member.schema";

const ROLES_BY_OWNER: Partial<Record<UserRole, string[]>> = {
  COORDINATOR:  ["COORDINATOR", "ADMINISTRATOR", "READ_ONLY"],
  PLAN_MANAGER: ["CASE_OFFICER", "ADMINISTRATOR", "READ_ONLY"],
};

function assertMemberRole(ownerRole: UserRole, memberRole: string) {
  if (!ROLES_BY_OWNER[ownerRole]?.includes(memberRole)) {
    throw new BadRequestError("That team role isn't available for your organisation.");
  }
}

// Only participants the owner already has a case with can be assigned.
async function assertOwnCases(ownerUserId: string, ownerRole: UserRole, ids: string[]) {
  if (ids.length === 0) return;
  const own = new Set<string>();
  if (ownerRole === "PLAN_MANAGER") {
    const cases = await prisma.pmCase.findMany({ where: { planManagerUserId: ownerUserId }, select: { participantUserId: true } });
    cases.forEach((c) => own.add(c.participantUserId));
  } else {
    const [connections, managed] = await Promise.all([
      prisma.coordinatorParticipantConnection.findMany({ where: { coordinatorUserId: ownerUserId, status: "ACCEPTED" }, select: { participantUserId: true } }),
      prisma.user.findMany({ where: { parentUserId: ownerUserId, roles: { some: { role: "PARTICIPANT" } } }, select: { id: true } }),
    ]);
    connections.forEach((c) => own.add(c.participantUserId));
    managed.forEach((u) => own.add(u.id));
  }
  if (ids.some((id) => !own.has(id))) throw new BadRequestError("You can only assign your own participant cases.");
}

export async function listTeamMembers(ownerUserId: string, ownerRole: UserRole) {
  return prisma.orgTeamMember.findMany({ where: { ownerUserId, ownerRole }, orderBy: { createdAt: "desc" } });
}

export async function inviteTeamMember(ownerUserId: string, ownerRole: UserRole, input: InviteTeamMemberInput) {
  assertMemberRole(ownerRole, input.memberRole);
  await assertOwnCases(ownerUserId, ownerRole, input.assignedCaseIds);
  const existing = await prisma.orgTeamMember.findUnique({
    where: { ownerUserId_ownerRole_email: { ownerUserId, ownerRole, email: input.email } },
  });
  if (existing) throw new ConflictError("That email is already on your team.");
  return prisma.orgTeamMember.create({
    data: {
      ownerUserId,
      ownerRole,
      name: input.name,
      email: input.email,
      memberRole: input.memberRole,
      assignedCaseIds: [...new Set(input.assignedCaseIds)],
    },
  });
}

export async function updateTeamMember(ownerUserId: string, ownerRole: UserRole, id: string, input: UpdateTeamMemberInput) {
  const member = await prisma.orgTeamMember.findFirst({ where: { id, ownerUserId, ownerRole } });
  if (!member) throw new NotFoundError("Team member not found");
  if (input.memberRole) assertMemberRole(ownerRole, input.memberRole);
  if (input.assignedCaseIds) await assertOwnCases(ownerUserId, ownerRole, input.assignedCaseIds);
  return prisma.orgTeamMember.update({
    where: { id },
    data: {
      ...input,
      // Deactivating also removes the case assignments.
      ...(input.status === "DEACTIVATED" ? { assignedCaseIds: [] } : {}),
    },
  });
}
