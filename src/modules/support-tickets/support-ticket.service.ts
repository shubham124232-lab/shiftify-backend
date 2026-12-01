import { randomInt } from "crypto";
import { prisma } from "../../lib/prisma";
import { BadRequestError, NotFoundError } from "../../lib/errors";
import { generateGetPresignedUrl, saveFile } from "../../lib/storage";

export const TICKET_CATEGORIES = [
  // Raise a ticket (approved Provider demo)
  "Account access", "Billing / subscription", "Technical issue", "Profile / documents", "Shift / request issue", "Privacy", "Other",
  // Billing "Support case" (approved Provider demo)
  "Billing", "Verification", "Staffing", "Housing",
  // Support Coordinator Help & Tickets and older tickets
  "Billing and plan", "Organisation and access", "Staffing requests", "Listings and enquiries", "Documents and compliance", "Participants and authority", "Support requests", "Something else",
  // Plan Manager Help & Tickets (Plan Manager demo)
  "Account", "Subscription / billing", "Privacy / permissions", "Request / response",
] as const;
export const TICKET_IMPACTS = ["General question", "Feature not working", "Cannot continue my task", "Minor problem", "Blocking my work", "Urgent",
  // Plan Manager demo
  "Question / low impact", "Feature blocked", "Multiple users affected"] as const;
export const TICKET_STATUSES = ["OPEN", "AWAITING_SUPPORT", "RESOLVED", "CLOSED"] as const;

interface CreateTicketInput { subject: string; category: string; impact: string; relatedRef?: string | null; description: string }

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
interface Attachment { buffer: Buffer; originalname: string; mimetype: string; size: number }

// The storage key stays on the server; the person only ever sees the file's name, type and size.
function publicTicket<T extends { attachmentPath: string | null }>(ticket: T): Omit<T, "attachmentPath"> {
  const { attachmentPath: _path, ...rest } = ticket;
  return rest;
}

export async function createTicket(userId: string, input: CreateTicketInput, file?: Attachment) {
  if (file && file.size > MAX_ATTACHMENT_BYTES) throw new BadRequestError("The attachment must be 5 MB or smaller.");
  const saved = file ? await saveFile({ buffer: file.buffer, originalName: file.originalname, mimeType: file.mimetype, userId, category: "support-attachments" }) : null;
  // Short human-readable reference the person can quote to support, e.g. TKT-482913.
  for (let attempt = 0; attempt < 5; attempt++) {
    const reference = `TKT-${randomInt(100000, 1000000)}`;
    const clash = await prisma.supportTicket.findUnique({ where: { reference }, select: { id: true } });
    if (clash) continue;
    return publicTicket(await prisma.supportTicket.create({
      data: {
        reference, userId, subject: input.subject, category: input.category, impact: input.impact, relatedRef: input.relatedRef ?? null, description: input.description,
        ...(saved ? { attachmentPath: saved.filePath, attachmentName: saved.fileName.slice(0, 200), attachmentMime: saved.mimeType, attachmentSize: saved.sizeBytes } : {}),
      },
    }));
  }
  throw new Error("Could not allocate a ticket reference");
}

export async function listTickets(userId: string, status?: string) {
  const tickets = await prisma.supportTicket.findMany({
    where: { userId, ...(status ? { status } : {}) },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return tickets.map(publicTicket);
}

async function ownTicket(userId: string, ticketId: string) {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
  if (!ticket || ticket.userId !== userId) throw new NotFoundError("Ticket not found");
  return ticket;
}

export async function getTicket(userId: string, ticketId: string) {
  const ticket = await ownTicket(userId, ticketId);
  const messages = await prisma.ticketMessage.findMany({ where: { ticketId }, orderBy: { createdAt: "asc" } });
  return { ticket: publicTicket(ticket), messages };
}

export async function getAttachment(userId: string, ticketId: string) {
  const ticket = await ownTicket(userId, ticketId);
  if (!ticket.attachmentPath) throw new NotFoundError("This ticket has no attachment");
  return { url: generateGetPresignedUrl({ fileKey: ticket.attachmentPath, expiresIn: 300 }), name: ticket.attachmentName };
}

// The person replies: the ticket now waits on support. Closed tickets must be reopened by support; resolved ones by the person.
export async function replyToTicket(userId: string, ticketId: string, body: string) {
  const ticket = await ownTicket(userId, ticketId);
  if (ticket.status === "CLOSED") throw new BadRequestError("This ticket is closed. Raise a new ticket if you still need help.");
  if (ticket.status === "RESOLVED") throw new BadRequestError("This ticket is resolved. Reopen it to reply.");
  const [message] = await prisma.$transaction([
    prisma.ticketMessage.create({ data: { ticketId, authorUserId: userId, authorKind: "USER", body } }),
    prisma.supportTicket.update({ where: { id: ticketId }, data: { status: "AWAITING_SUPPORT" } }),
  ]);
  return message;
}

export async function setTicketState(userId: string, ticketId: string, action: "resolve" | "reopen") {
  const ticket = await ownTicket(userId, ticketId);
  if (action === "resolve") {
    if (ticket.status === "CLOSED" || ticket.status === "RESOLVED") throw new BadRequestError("This ticket is already resolved or closed.");
    return publicTicket(await prisma.supportTicket.update({ where: { id: ticketId }, data: { status: "RESOLVED" } }));
  }
  if (ticket.status !== "RESOLVED") throw new BadRequestError("Only a resolved ticket can be reopened.");
  return publicTicket(await prisma.supportTicket.update({ where: { id: ticketId }, data: { status: "OPEN" } }));
}
