import { z } from "zod";

export const TEAM_MEMBER_ROLES = ["COORDINATOR", "CASE_OFFICER", "ADMINISTRATOR", "READ_ONLY"] as const;

const assignedCaseIds = z.array(z.string().uuid()).max(200);

export const inviteTeamMemberSchema = z.object({
  name:            z.string().trim().max(120).optional(),
  email:           z.string().trim().toLowerCase().email("Enter a valid email address"),
  memberRole:      z.enum(TEAM_MEMBER_ROLES),
  assignedCaseIds: assignedCaseIds.default([]),
}).strict();
export type InviteTeamMemberInput = z.infer<typeof inviteTeamMemberSchema>;

export const updateTeamMemberSchema = z.object({
  // Plan Manager demo "Manage staff access" edits the name and sets Invited, Active or Deactivated.
  name:            z.string().trim().max(120).optional(),
  memberRole:      z.enum(TEAM_MEMBER_ROLES).optional(),
  assignedCaseIds: assignedCaseIds.optional(),
  status:          z.enum(["INVITED", "ACTIVE", "DEACTIVATED"]).optional(),
}).strict();
export type UpdateTeamMemberInput = z.infer<typeof updateTeamMemberSchema>;
