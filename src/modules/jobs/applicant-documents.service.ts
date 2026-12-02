// Applicant documents (decided 2026-11-30). Documents are submit-only: Shiftify does not verify them.
// The account that posted the request can open every current document an applicant has uploaded,
// while the application is pending or offered, and for the selected applicant until the work ends.
// Declined, withdrawn and "request filled" applications give no access. Not opening them blocks nothing.
import { prisma } from "../../lib/prisma";
import { ForbiddenError, NotFoundError } from "../../lib/errors";
import { generateGetPresignedUrl } from "../../lib/storage";
import type { ApplicationStatus, JobStatus } from "@prisma/client";

export const APPLICANT_DOCUMENTS_DISCLAIMER =
  "Shiftify does not check or verify these documents. Open each one and check it yourself before you send an offer or go ahead with the booking. Expiry dates are entered by the applicant.";

const VIEW_URL_TTL_SECONDS = 300;
const PENDING_OR_OFFERED: ApplicationStatus[] = ["INTERESTED", "SHORTLISTED", "SELECTED"];
const NO_ACCESS_JOB_STATUSES: JobStatus[] = ["DRAFT", "COMPLETED", "CONFIRMED", "CANCELLED"];

async function assertPosterCanViewDocuments(jobId: string, appId: string, userId: string): Promise<string> {
  const app = await prisma.jobApplication.findUnique({
    where: { id: appId },
    select: {
      jobId: true, applicantUserId: true, status: true,
      job: { select: { postedByUserId: true, forParticipantUserId: true, status: true, selectedApplicantUserId: true } },
    },
  });
  if (!app || app.jobId !== jobId) throw new NotFoundError("Application not found");
  // The poster, and the participant the request was posted for (e.g. a Plan Manager or Coordinator referral), may check the documents.
  if (app.job.postedByUserId !== userId && app.job.forParticipantUserId !== userId) {
    throw new ForbiddenError("Only the person who posted this request, or the participant it is for, can open applicant documents.");
  }

  const selected = app.status === "SELECTED" || app.job.selectedApplicantUserId === app.applicantUserId;
  // Once work has started only the selected applicant is still active.
  const active = PENDING_OR_OFFERED.includes(app.status)
    && !NO_ACCESS_JOB_STATUSES.includes(app.job.status)
    && (app.job.status !== "IN_PROGRESS" || selected);
  if (!active) throw new ForbiddenError("These documents are no longer available because this application is not active.");
  return app.applicantUserId;
}

export async function listApplicantDocuments(jobId: string, appId: string, userId: string) {
  const applicantUserId = await assertPosterCanViewDocuments(jobId, appId, userId);
  const documents = await prisma.document.findMany({
    where: { userId: applicantUserId, supersededAt: null },
    orderBy: { uploadedAt: "desc" },
    select: {
      id: true, docType: true, title: true, fileName: true, mimeType: true,
      issuer: true, referenceNumber: true, issueDate: true, expiryDate: true, uploadedAt: true,
    },
  });
  return { disclaimer: APPLICANT_DOCUMENTS_DISCLAIMER, documents };
}

export async function getApplicantDocumentViewUrl(jobId: string, appId: string, documentId: string, userId: string) {
  const applicantUserId = await assertPosterCanViewDocuments(jobId, appId, userId);
  const doc = await prisma.document.findFirst({
    where: { id: documentId, userId: applicantUserId, supersededAt: null },
    select: { filePath: true },
  });
  if (!doc) throw new NotFoundError("Document not found");
  return {
    viewUrl: generateGetPresignedUrl({ fileKey: doc.filePath, expiresIn: VIEW_URL_TTL_SECONDS }),
    expiresIn: VIEW_URL_TTL_SECONDS,
  };
}
