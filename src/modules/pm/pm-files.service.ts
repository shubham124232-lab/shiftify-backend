// Stored files behind the Plan Manager's file records (organisation documents and case files). The record keeps the
// name; the storage key lives only here, so it never travels inside a case or item response.
import { prisma } from "../../lib/prisma";
import { saveFile, deleteFile, generateGetPresignedUrl } from "../../lib/storage";
import { NotFoundError } from "../../lib/errors";

export interface Upload { buffer: Buffer; originalname: string; mimetype: string }

export async function storeRecordFile(pmUserId: string, recordKey: string, file: Upload) {
  const saved = await saveFile({ buffer: file.buffer, originalName: file.originalname, mimeType: file.mimetype, userId: pmUserId, category: "pm-records" });
  const data = { filePath: saved.filePath, fileName: saved.fileName.slice(0, 200), mimeType: saved.mimeType, sizeBytes: saved.sizeBytes };
  await prisma.pmStoredFile.upsert({
    where: { planManagerUserId_recordKey: { planManagerUserId: pmUserId, recordKey } },
    create: { planManagerUserId: pmUserId, recordKey, ...data },
    update: data,
  });
}

export async function recordFileLink(pmUserId: string, recordKey: string) {
  const row = await prisma.pmStoredFile.findUnique({ where: { planManagerUserId_recordKey: { planManagerUserId: pmUserId, recordKey } } });
  if (!row) throw new NotFoundError("Only the file name was recorded for this record.");
  return { url: generateGetPresignedUrl({ fileKey: row.filePath, expiresIn: 300 }), name: row.fileName };
}

/** Deleting a record removes its stored file too. A storage failure leaves the object behind, never the record. */
export async function removeRecordFile(pmUserId: string, recordKey: string) {
  const row = await prisma.pmStoredFile.findUnique({ where: { planManagerUserId_recordKey: { planManagerUserId: pmUserId, recordKey } } });
  if (!row) return;
  await prisma.pmStoredFile.delete({ where: { id: row.id } });
  await deleteFile(row.filePath, pmUserId).catch(() => {});
}
