// A participant's own list of the people who help them, with the permissions the
// participant chose to record. The records are not linked to accounts and grant
// no access — account access is handled by coordinator and Plan Manager connections.

import { prisma } from "../../lib/prisma";
import { BadRequestError, NotFoundError } from "../../lib/errors";
import type { CreateSupportPersonInput } from "../../validators/support-person.schema";

async function ownRecord(participantUserId: string, id: string) {
  const record = await prisma.participantSupportPerson.findFirst({ where: { id, participantUserId } });
  if (!record) throw new NotFoundError("Support person not found");
  return record;
}

export async function listSupportPersons(participantUserId: string) {
  return prisma.participantSupportPerson.findMany({
    where: { participantUserId },
    orderBy: { createdAt: "desc" },
  });
}

export async function addSupportPerson(participantUserId: string, input: CreateSupportPersonInput) {
  return prisma.participantSupportPerson.create({
    data: {
      participantUserId,
      name: input.name,
      role: input.role,
      permissions: [...new Set(input.permissions)],
    },
  });
}

export async function withdrawSupportPerson(participantUserId: string, id: string) {
  const record = await ownRecord(participantUserId, id);
  if (record.status === "WITHDRAWN") throw new BadRequestError("Access for this person is already withdrawn");
  return prisma.participantSupportPerson.update({
    where: { id },
    data: { status: "WITHDRAWN", withdrawnAt: new Date() },
  });
}

// "Remove record" is offered only after access has been withdrawn.
export async function removeSupportPerson(participantUserId: string, id: string) {
  const record = await ownRecord(participantUserId, id);
  if (record.status !== "WITHDRAWN") throw new BadRequestError("Withdraw access before removing this record");
  await prisma.participantSupportPerson.delete({ where: { id } });
}
