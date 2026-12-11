// Offer response deadline (booking flow spec, 11 Dec 2026).
// Response window by shift category, set when the offer is sent:
//   Last Minute (starts within 2h)    → 5 minutes
//   Urgent (over 2h – 6h)             → 15 minutes
//   Short Notice (over 6h – 48h)      → 30 minutes
//   Routine (over 48h)                → 2 hours
// Always capped so the offer closes TRAVEL_BUFFER_MS before shift start (travel time).
// An offer past its deadline can't be accepted, and workers who can't reach the shift in time never see it.

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** Travel allowance before shift start. Assumed default; change here if the business rule differs. */
export const TRAVEL_BUFFER_MS = 30 * MIN;

export type OfferCategory = "LAST_MINUTE" | "URGENT" | "SHORT_NOTICE" | "ROUTINE";

export function offerCategory(start: Date, now: Date = new Date()): OfferCategory {
  const h = (start.getTime() - now.getTime()) / HOUR;
  if (h <= 2) return "LAST_MINUTE";
  if (h <= 6) return "URGENT";
  if (h <= 48) return "SHORT_NOTICE";
  return "ROUTINE";
}

export const OFFER_WINDOW_MS: Record<OfferCategory, number> = {
  LAST_MINUTE: 5 * MIN,
  URGENT: 15 * MIN,
  SHORT_NOTICE: 30 * MIN,
  ROUTINE: 2 * HOUR,
};

/** Deadline for an offer sent at `sentAt` for a shift starting at `start`. */
export function offerDeadline(sentAt: Date, start: Date): Date {
  const window = OFFER_WINDOW_MS[offerCategory(start, sentAt)];
  return new Date(Math.min(sentAt.getTime() + window, start.getTime() - TRAVEL_BUFFER_MS));
}

export function offerIsLive(sentAt: Date | string | null | undefined, start: Date, now: Date = new Date()): boolean {
  if (!sentAt) return start.getTime() - TRAVEL_BUFFER_MS > now.getTime();
  const sent = typeof sentAt === "string" ? new Date(sentAt) : sentAt;
  if (Number.isNaN(sent.getTime())) return start.getTime() - TRAVEL_BUFFER_MS > now.getTime();
  return offerDeadline(sent, start) > now;
}

export const OFFER_EXPIRED_MESSAGE = "This offer has expired. Ask the sender to make a new offer if the shift is still available.";
