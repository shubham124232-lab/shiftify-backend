import type { Request, Response } from "express";
import { createWorkerSchema, createParticipantSchema, sendParticipantInvitationSchema, transferParticipantSchema } from "../../validators/linking.schema";
import { workerProfileSchema } from "../../validators/profile-worker.schema";
import { participantProfileSchema } from "../../validators/profile-participant.schema";
import { uploadDocumentSchema } from "../../validators/document.schema";
import * as linkingService from "./linking.service";
import { success } from "../../utils/response";
import { UnauthorizedError, BadRequestError, ValidationError, NotFoundError } from "../../lib/errors";

function parseOrThrow<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { issues: { path: PropertyKey[]; message: string }[] } } }, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ValidationError(
      result.error!.issues[0]?.message ?? "Invalid input",
      result.error!.issues.map((e) => ({ path: e.path.map(String).join("."), message: e.message })),
    );
  }
  return result.data!;
}

// POST /linking/workers — Provider creates a MANAGED SUPPORT_WORKER sub-account
// in DRAFT status. Profile, availability, service area and documents are added
// afterwards from the worker's edit page, then the provider explicitly activates it.
export async function createWorker(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const body = createWorkerSchema.parse(req.body);
  const worker = await linkingService.createWorker({
    parentUserId: req.user.id,
    username:     body.username,
    password:     body.password,
    name:         body.name,
  });
  success(res, { user: worker }, 201);
}

// GET /linking/workers/:id/onboarding-status — completeness check for a draft worker.
export async function getWorkerOnboardingStatus(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const status = await linkingService.getWorkerOnboardingStatus({
    parentUserId: req.user.id,
    workerId:     req.params.id,
  });
  success(res, status);
}

// POST /linking/workers/:id/activate — Provider explicitly finishes setup,
// flipping the worker from DRAFT to ACTIVE once onboarding is complete.
export async function activateWorker(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const worker = await linkingService.activateWorker({
    parentUserId: req.user.id,
    workerId:     req.params.id,
  });
  success(res, { user: worker });
}

// POST /linking/workers/:id/profile — Provider fills the managed worker's profile.
export async function upsertWorkerProfile(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parseOrThrow(workerProfileSchema, req.body);
  const profile = await linkingService.upsertManagedWorkerProfile({
    parentUserId: req.user.id,
    workerId:     req.params.id,
    data,
  });
  success(res, { profile });
}

// POST /linking/workers/:id/documents — Provider uploads a document for the worker.
export async function uploadWorkerDocument(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  if (!req.file) throw new BadRequestError("No file uploaded");
  const data = parseOrThrow(uploadDocumentSchema, req.body);
  const document = await linkingService.uploadManagedWorkerDocument({
    parentUserId: req.user.id,
    workerId:     req.params.id,
    file:         req.file,
    data,
  });
  success(res, { document }, 201);
}

// GET /linking/workers/:id/documents — Provider lists the worker's documents.
export async function listWorkerDocuments(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const documents = await linkingService.listManagedWorkerDocuments({
    parentUserId: req.user.id,
    workerId:     req.params.id,
  });
  success(res, { documents });
}

// DELETE /linking/workers/:id/documents/:docId
export async function deleteWorkerDocument(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  await linkingService.deleteManagedWorkerDocument({
    parentUserId: req.user.id,
    workerId:     req.params.id,
    documentId:   req.params.docId,
  });
  success(res, { ok: true });
}

// POST /linking/participants/:id/profile — Coordinator fills the participant's profile.
export async function upsertParticipantProfile(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const data = parseOrThrow(participantProfileSchema, req.body);
  const profile = await linkingService.upsertManagedParticipantProfile({
    parentUserId:  req.user.id,
    participantId: req.params.id,
    data,
  });
  success(res, { profile });
}

// GET /linking/participants/:id/profile — Coordinator reads a managed participant's
// profile (used to prefill a job posted on the participant's behalf).
export async function getParticipantProfile(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const profile = await linkingService.getManagedParticipantProfile({
    parentUserId:  req.user.id,
    participantId: req.params.id,
  });
  success(res, { profile });
}

// GET /linking/workers — Provider lists their managed workers.
export async function listWorkers(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const workers = await linkingService.listWorkers(req.user.id);
  success(res, { users: workers });
}

// POST /linking/participants — Coordinator creates a MANAGED PARTICIPANT sub-account.
export async function createParticipant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const body = createParticipantSchema.parse(req.body);
  const participant = await linkingService.createParticipant({
    parentUserId: req.user.id,
    username: body.username,
    password: body.password,
    name: body.name,
    preferredName: body.preferredName,
    ageGroup: body.ageGroup,
    suburb: body.suburb,
    postcode: body.postcode,
    state: body.state,
    contactEmail: body.contactEmail,
    contactPhone: body.contactPhone,
    participantType: body.participantType,
    authorisingPersonName: body.authorisingPersonName,
    authorisingPersonRelationship: body.authorisingPersonRelationship,
    authorisingPersonNote: body.authorisingPersonNote,
  });
  success(res, { user: participant }, 201);
}

// POST /linking/participants/:id/invite — SC-N04 "Send invitation now."
export async function sendParticipantInvitation(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const body = sendParticipantInvitationSchema.parse(req.body);
  const result = await linkingService.sendParticipantInvitation({
    parentUserId: req.user.id,
    participantId: req.params.id,
    method: body.method,
  });
  success(res, result);
}

// GET /linking/participants — Coordinator lists their managed participants.
export async function listParticipants(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  const participants = await linkingService.listParticipants(req.user.id);
  success(res, { users: participants });
}

// DELETE /linking/workers/:id — Provider (or admin) unlinks a managed worker.
export async function unlinkWorker(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  await linkingService.unlinkWorker({
    callerId: req.user.id,
    callerIsAdmin: req.activeRole === "ADMIN",
    workerId: req.params.id,
  });
  success(res, { ok: true });
}

// DELETE /linking/participants/:id — Coordinator (or admin) unlinks a managed participant.
export async function transferParticipant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  if (process.env.ENABLE_MANAGED_TRANSFER !== "true") {
    throw new NotFoundError("Not found");
  }
  const body = parseOrThrow(transferParticipantSchema, req.body);
  await linkingService.transferParticipant({
    callerId: req.user.id,
    callerIsAdmin: req.activeRole === "ADMIN",
    participantId: req.params.id,
    newCoordinatorUserId: body.newCoordinatorUserId,
  });
  success(res, { ok: true });
}

export async function unlinkParticipant(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  await linkingService.unlinkParticipant({
    callerId: req.user.id,
    callerIsAdmin: req.activeRole === "ADMIN",
    participantId: req.params.id,
  });
  success(res, { ok: true });
}
