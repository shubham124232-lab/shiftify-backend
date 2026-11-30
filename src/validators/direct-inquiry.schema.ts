// SC-F06 "Message first" (Journey 9) — send a one-shot pre-connection
// message to a worker/provider before any job/connection exists. Deliberately
// flat/no-threading, see DirectInquiry model comment in schema.prisma.
import { z } from "zod";

export const sendDirectInquirySchema = z.object({
  recipientUserId: z.string().uuid(),
  body: z.string().trim().min(1, "Message can't be empty").max(2000),
  // Set when sent from SC Journey 9's participant-context selector.
  participantConnectionId: z.string().uuid().optional(),
  // PR-CP02 — the capacity or Home and Living listing the enquiry is about.
  listingId: z.string().uuid().optional(),
});

// One intake list for every enquiry type. QUALIFIED, COMPATIBILITY and IN_PROGRESS are older housing values on saved records.
const INTAKE_STATUSES = ["NEW", "RESPONDED", "FOLLOW_UP", "ASSESSMENT", "INSPECTION", "CONFIRMED", "CONVERTED", "UNSUITABLE", "CLOSED", "ARCHIVED"] as const;
export const INQUIRY_STATUSES = {
  DIRECT:      INTAKE_STATUSES,
  CAPACITY:    INTAKE_STATUSES,
  HOME_LIVING: [...INTAKE_STATUSES, "QUALIFIED", "COMPATIBILITY", "IN_PROGRESS"],
} as const;

export const updateInquiryStatusSchema = z.object({ status: z.string().min(1).max(30) }).strict();
export const saveIntakeSchema = z.object({
  ownerUserId:     z.string().uuid().nullable().optional(),
  internalNote:    z.string().max(2000).optional(),
  status:          z.string().min(1).max(30).optional(),
  appointmentAt:   z.string().datetime({ offset: true }).nullable().optional(),
  appointmentType: z.enum(["INTAKE_CALL", "PROPERTY_INSPECTION", "COMPATIBILITY_MEETING"]).nullable().optional(),
}).strict();
export const replyInquirySchema = z.object({ body: z.string().trim().min(1, "Message can't be empty").max(2000) }).strict();

export type SendDirectInquiryInput = z.infer<typeof sendDirectInquirySchema>;
