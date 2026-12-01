import { z } from "zod";

const text = (max: number) => z.string().trim().max(max);
const optionalEmail = z.union([z.string().trim().email("Enter a valid email address"), z.literal("")]);

export const pmCaseDetailsSchema = z.object({
  contactEmail:     optionalEmail.optional(),
  postcode:         z.union([z.string().regex(/^\d{4}$/, "Enter a four-digit postcode"), z.literal("")]).optional(),
  ageGroup:         text(40).optional(),
  coordinatorName:  text(120).optional(),
  coordinatorEmail: optionalEmail.optional(),
  billingContact:   text(200).optional(),
  serviceNeeds:     text(2000).optional(),
  preferences:      text(2000).optional(),
  supportSummary:   text(2000).optional(),
}).strict();

export const PM_CASE_FILE_TYPES = ["Authority / consent", "Service agreement record", "Administration note", "Other"] as const;

export const closeReferralSchema = z.object({
  outcome:   z.enum(["CANCELLED", "SERVICE_GAP", "CLOSED_EXTERNALLY"]),
  reason:    z.string().trim().min(1, "Add a private reason").max(1000),
  confirmed: z.literal(true, { message: "Confirm that closing a referral doesn't cancel an agreement or existing support" }),
}).strict();
export type CloseReferralInput = z.infer<typeof closeReferralSchema>;

export const referralRecordSchema = z.object({
  ownerTeamMemberId: z.string().uuid().nullable().optional(),
  followUpAt:        z.string().datetime({ offset: true }).nullable().optional(),
}).strict();
export type ReferralRecordInput = z.infer<typeof referralRecordSchema>;

export const referralNoteSchema = z.object({
  text: z.string().trim().min(1, "Write the note first").max(4000),
}).strict();

export const pmItemSchema = z.object({
  kind:       z.enum(["MESSAGE_TEMPLATE", "CHECKLIST", "ADMIN_NOTE", "DOCUMENT_RECORD"]),
  name:       z.string().trim().min(1, "Enter a name").max(200),
  body:       text(4000).optional(),
  recordType: z.enum(["ORGANISATION_EVIDENCE", "ADMIN_TEMPLATE", "OTHER"]).optional(),
}).strict().superRefine((v, ctx) => {
  if (v.kind === "DOCUMENT_RECORD" && !v.recordType) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["recordType"], message: "Choose the record type" });
  }
  if (v.kind !== "DOCUMENT_RECORD" && !v.body) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body"], message: "Enter the template text" });
  }
});
export type PmItemInput = z.infer<typeof pmItemSchema>;
