import { z } from "zod";

export const SUPPORT_PERSON_ROLES = [
  "SUPPORT_COORDINATOR",
  "PLAN_MANAGER",
  "AUTHORISED_REPRESENTATIVE",
  "FAMILY_OTHER",
] as const;

export const SUPPORT_PERSON_PERMISSIONS = [
  "VIEW_SUPPORT_INFO",
  "POST_REQUESTS",
  "REVIEW_RESPONSES",
  "MESSAGE_PROFESSIONALS",
  "CONFIRM_SUPPORT",
  "MANAGE_UPCOMING",
] as const;

export const createSupportPersonSchema = z.object({
  name:        z.string().trim().min(1, "Enter a name").max(120),
  role:        z.enum(SUPPORT_PERSON_ROLES),
  permissions: z.array(z.enum(SUPPORT_PERSON_PERMISSIONS)).max(SUPPORT_PERSON_PERMISSIONS.length).default([]),
}).strict();
export type CreateSupportPersonInput = z.infer<typeof createSupportPersonSchema>;
