// Offer response deadline (client demos + team guides, 18 Nov 2026).
// Every offer has a response window set by the request's timing band when the offer is sent,
// always capped at the shift start:
//   Last Min (starts within 2h)       → 30 minutes
//   Urgent (over 2h – 6h)             → 2 hours
//   Short Notice (over 6h – 48h)      → 12 hours
//   Routine (over 48h)                → 24 hours
// An expired offer can't be accepted.

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

export type TimingBand = "LAST_MIN" | "URGENT" | "SHORT_NOTICE" | "ROUTINE";

export function timingBand(start: Date, now: Date = new Date()): TimingBand {
  const h = (start.getTime() - now.getTime()) / HOUR;
  if (h <= 2) return "LAST_MIN";
  if (h <= 6) return "URGENT";
  if (h <= 48) return "SHORT_NOTICE";
  return "ROUTINE";
}

export const OFFER_WINDOW_MS: Record<TimingBand, number> = {
  LAST_MIN: 30 * MIN,
  URGENT: 2 * HOUR,
  SHORT_NOTICE: 12 * HOUR,
  ROUTINE: 24 * HOUR,
};

/** Deadline for an offer sent at `sentAt` for a shift starting at `start`. */
export function offerDeadline(sentAt: Date, start: Date): Date {
  const window = OFFER_WINDOW_MS[timingBand(start, sentAt)];
  return new Date(Math.min(sentAt.getTime() + window, start.getTime()));
}

export function offerIsLive(sentAt: Date | string | null | undefined, start: Date, now: Date = new Date()): boolean {
  if (!sentAt) return start > now;
  const sent = typeof sentAt === "string" ? new Date(sentAt) : sentAt;
  if (Number.isNaN(sent.getTime())) return start > now;
  return offerDeadline(sent, start) > now;
}

export const OFFER_EXPIRED_MESSAGE = "This offer has expired. Ask the sender to make a new offer if the shift is still available.";
