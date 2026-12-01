// Participant case workspace (SC feature guide, 27 Oct 2026): preferences, private notes and file metadata.
// Only the coordinator with current authority for the participant (managed account they hold, or an accepted
// connection with "Can view approved information") can read or add to it. Selecting a participant in the header
// grants no new permission, so every call checks authority here. A filename is not verified evidence, and no
// document content is stored — only the metadata the coordinator types.

import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { BadRequestError, ForbiddenError } from "../../lib/errors";
import { authorityLapsed } from "../../lib/authority";

const db = prisma;

const FILE_CATEGORIES = ["Consent / authority", "Support instructions", "Behaviour support plan", "Other"] as const;
// Still accepted from older clients; existing records keep the category they were saved with.
const EARLIER_FILE_CATEGORIES = ["Plan or goals", "Service agreement", "Consent", "Risk or safety", "Correspondence", "Report"];

async function assertCaseAccess(coordinatorUserId: string, participantUserId: string) {
  const participant = await prisma.user.findUnique({ where: { id: participantUserId }, select: { parentUserId: true } });
  if (participant?.parentUserId === coordinatorUserId) return;
  const conn = await prisma.coordinatorParticipantConnection.findUnique({
    where: { coordinatorUserId_participantUserId: { coordinatorUserId, participantUserId } },
  });
  if (!conn || conn.status !== "ACCEPTED" || !conn.canViewInfo || authorityLapsed(conn)) {
    throw new ForbiddenError("You don't have current authority to view this participant's case workspace.");
  }
}

async function getOrCreate(coordinatorUserId: string, participantUserId: string) {
  return db.coordinatorCase.upsert({
    where:  { coordinatorUserId_participantUserId: { coordinatorUserId, participantUserId } },
    update: {},
    create: { coordinatorUserId, participantUserId },
  });
}

export async function getCase(coordinatorUserId: string, participantUserId: string) {
  await assertCaseAccess(coordinatorUserId, participantUserId);
  const row = await getOrCreate(coordinatorUserId, participantUserId);
  return { preferences: row.preferences ?? "", notes: row.notes ?? [], files: row.files ?? [], fileCategories: FILE_CATEGORIES, updatedAt: row.updatedAt };
}

export async function updatePreferences(coordinatorUserId: string, participantUserId: string, preferences: unknown) {
  await assertCaseAccess(coordinatorUserId, participantUserId);
  if (typeof preferences !== "string" || preferences.length > 4000) throw new BadRequestError("Preferences must be text up to 4,000 characters.");
  await getOrCreate(coordinatorUserId, participantUserId);
  await db.coordinatorCase.update({
    where: { coordinatorUserId_participantUserId: { coordinatorUserId, participantUserId } },
    data:  { preferences: preferences.trim() || null },
  });
  return getCase(coordinatorUserId, participantUserId);
}

async function authorName(userId: string) {
  return (await prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? "Coordinator";
}

export async function addNote(coordinatorUserId: string, participantUserId: string, body: unknown) {
  await assertCaseAccess(coordinatorUserId, participantUserId);
  if (typeof body !== "string" || !body.trim() || body.length > 4000) throw new BadRequestError("Enter a note of up to 4,000 characters.");
  const row = await getOrCreate(coordinatorUserId, participantUserId);
  const notes = [{ id: randomUUID(), body: body.trim(), authorName: await authorName(coordinatorUserId), createdAt: new Date().toISOString() }, ...((row.notes as Prisma.InputJsonValue[] | null) ?? [])].slice(0, 500);
  await db.coordinatorCase.update({ where: { id: row.id }, data: { notes } });
  return getCase(coordinatorUserId, participantUserId);
}

export async function addFile(coordinatorUserId: string, participantUserId: string, input: { fileName?: unknown; category?: unknown; note?: unknown }) {
  await assertCaseAccess(coordinatorUserId, participantUserId);
  const fileName = typeof input.fileName === "string" ? input.fileName.trim() : "";
  if (!fileName || fileName.length > 200) throw new BadRequestError("Enter the file name (up to 200 characters).");
  const category = typeof input.category === "string" && [...FILE_CATEGORIES, ...EARLIER_FILE_CATEGORIES].includes(input.category) ? input.category : "Other";
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 1000) : "";
  const row = await getOrCreate(coordinatorUserId, participantUserId);
  const files = [{ id: randomUUID(), fileName, category, note: note || null, addedByName: await authorName(coordinatorUserId), createdAt: new Date().toISOString() }, ...((row.files as Prisma.InputJsonValue[] | null) ?? [])].slice(0, 500);
  await db.coordinatorCase.update({ where: { id: row.id }, data: { files } });
  return getCase(coordinatorUserId, participantUserId);
}
