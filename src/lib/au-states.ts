import { z } from "zod";

// The eight Australian states and territories, stored everywhere as these codes.
export const AU_STATES = ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"] as const;
export type AuState = (typeof AU_STATES)[number];

const FULL_NAMES: Record<string, AuState> = {
  "AUSTRALIAN CAPITAL TERRITORY": "ACT", "NEW SOUTH WALES": "NSW", "NORTHERN TERRITORY": "NT",
  "QUEENSLAND": "QLD", "SOUTH AUSTRALIA": "SA", "TASMANIA": "TAS", "VICTORIA": "VIC", "WESTERN AUSTRALIA": "WA",
};

// Turns "nsw", " NSW " or "New South Wales" into "NSW"; anything else is left
// for the enum to reject.
function normaliseState(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const up = v.trim().toUpperCase();
  return FULL_NAMES[up] ?? up;
}

// Required state code.
export const auStateSchema = z.preprocess(normaliseState, z.enum(AU_STATES));

// Optional state code: an empty value counts as not given.
export const optionalAuStateSchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : normaliseState(v)),
  z.enum(AU_STATES).optional(),
);
