// Worker Checks rules, as defined by the client demo sites (verification model, Nov 2026).
// Pure functions only: no database access.
//
//  • A check is "Checked" only when an authorised Shiftify reviewer records it. Uploading is not verification.
//  • Ready means every required check is Checked.
//  • A Checked result past its expiry date is Expired. Expired and revoked checks need new evidence.
//  • A new submission clears the checked date, reviewer, expiry and the replacement flag.

import { createHash } from "crypto";

export type CheckStatus =
  | "NOT_SUBMITTED" | "SUBMITTED" | "UNDER_REVIEW" | "CHECKED" | "MORE_INFO_NEEDED"
  | "UNABLE_TO_VERIFY" | "EXPIRED" | "SUSPENDED" | "REVOKED";

export const STATUS_LABEL: Record<CheckStatus, string> = {
  NOT_SUBMITTED: "Not submitted", SUBMITTED: "Submitted", UNDER_REVIEW: "Under review", CHECKED: "Checked",
  MORE_INFO_NEEDED: "More information needed", UNABLE_TO_VERIFY: "Unable to verify", EXPIRED: "Expired",
  SUSPENDED: "Suspended", REVOKED: "Revoked",
};

export const REVIEW_RESULTS = ["UNDER_REVIEW", "CHECKED", "MORE_INFO_NEEDED", "UNABLE_TO_VERIFY", "SUSPENDED", "REVOKED"] as const;
export type ReviewResult = (typeof REVIEW_RESULTS)[number];

export const SERVICE_FLAGS = ["children", "transport", "professional", "specialist", "qualification"] as const;
export type ServiceFlag = (typeof SERVICE_FLAGS)[number];

export type CheckConfig = Record<ServiceFlag | "independent", boolean>;
export type CheckScope = Partial<CheckConfig>;

export interface CheckDefinition {
  id: string;
  label: string;
  method: string;
  when: "all" | ServiceFlag | "independent";
  hasExpiry: boolean;
}

const define = (id: string, label: string, method: string, when: CheckDefinition["when"], hasExpiry: boolean): CheckDefinition =>
  ({ id, label, method, when, hasExpiry });

export const CHECK_DEFINITIONS: CheckDefinition[] = [
  define("contact", "Email and mobile", "Contact confirmation", "all", false),
  define("identity", "Identity", "Identity verification service or documented identity review", "all", false),
  define("screening", "NDIS Worker Screening", "Current status through an authorised screening route", "all", true),
  define("banning", "NDIS and aged care banning orders", "Relevant official registers and review of possible matches", "all", true),
  define("work", "Right to work", "Permitted evidence review including visa conditions where applicable", "all", true),
  define("firstaid", "First Aid", "Issuer or reliable certificate validation", "all", true),
  define("cpr", "CPR", "Issuer or reliable certificate validation", "all", true),
  define("declaration", "Worker conduct and accuracy declaration", "Recorded worker acknowledgement", "all", false),
  define("children", "Working with Children", "Relevant state or territory validation route", "children", true),
  define("licence", "Driver licence", "Appropriate licence evidence review", "transport", true),
  define("vehicle", "Vehicle and insurance", "Evidence covering participant transport", "transport", true),
  define("abn", "ABN", "Australian Business Register record", "independent", false),
  define("insurance", "Professional and public liability insurance", "Policy holder scope and currency review", "independent", true),
  define("registration", "Professional registration", "Relevant professional register including restrictions", "professional", true),
  define("competency", "Specialist training and competency", "Relevant training evidence and competence review", "specialist", true),
  define("qualification", "Claimed qualification", "Issuer or reliable credential validation", "qualification", false),
];

export const findDefinition = (id: string) => CHECK_DEFINITIONS.find((d) => d.id === id);

/** Contact and declaration are recorded by the account itself, so they need no reviewer record until one exists. */
export const SELF_RECORDED_CHECKS = ["contact", "declaration"];

export function explanationFor(d: CheckDefinition): string {
  if (d.id === "contact") return "Email and mobile confirmation does not establish identity.";
  if (d.id === "banning") return `${d.method}. Possible matches require human review. Restrictions depend on the order.`;
  if (d.id === "screening") return `${d.method}. Authorised status access must be confirmed.`;
  return `${d.method}. Scope and evidence must match the claimed service.`;
}

export interface StoredCheck {
  status: CheckStatus;
  version: number;
  expiresAt: Date | null;
  requiresReplacement: boolean;
}

export function effectiveStatus(check: Pick<StoredCheck, "status" | "expiresAt"> | undefined, now = new Date()): CheckStatus {
  if (!check) return "NOT_SUBMITTED";
  if (check.status === "CHECKED" && check.expiresAt && check.expiresAt <= now) return "EXPIRED";
  return check.status;
}

/** Expired, revoked or previously flagged evidence can't be marked Checked until new evidence is submitted. */
export function needsReplacement(check: StoredCheck | undefined, now = new Date()): boolean {
  if (!check) return false;
  const status = effectiveStatus(check, now);
  return check.requiresReplacement || status === "EXPIRED" || status === "REVOKED";
}

export function requiredDefinitions(config: CheckConfig, scope: CheckScope = {}): CheckDefinition[] {
  const merged: CheckConfig = { ...config, ...scope };
  return CHECK_DEFINITIONS.filter((d) => d.when === "all" || merged[d.when]);
}

/** Only the core, independent and qualification checks; service flags are then set by the request. */
export const CORE_SCOPE: CheckScope = { children: false, transport: false, professional: false, specialist: false };

/** Which extra checks one request needs, read from its own wording. */
export function requestScope(parts: unknown[]): CheckScope {
  const text = JSON.stringify(parts);
  return {
    children: /child|wwcc|young person|young people/i.test(text),
    transport: /transport|driving|drive participants/i.test(text),
    professional: /nurs|registered therapist/i.test(text),
    specialist: /high[ _.-]?intensity|complex care/i.test(text),
  };
}

export function fingerprint(rows: Array<{ id: string; status: CheckStatus; version: number; expiresAt: string | null }>): string {
  const text = rows.map((r) => `${r.id}:${r.status}:${r.version}:${r.expiresAt ?? ""}`).join("|");
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}
