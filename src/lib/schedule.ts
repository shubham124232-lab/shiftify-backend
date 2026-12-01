// Plan Manager demo "Schedule to be agreed". A request's start and end columns are required, so an undecided
// schedule is stored as one fixed far-future placeholder. Web/lib/schedule.ts shows the words instead of the date.
export const SCHEDULE_TBC_START = new Date("2099-12-31T00:00:00.000Z");
export const SCHEDULE_TBC_END = new Date("2099-12-31T01:00:00.000Z");
export const SCHEDULE_TBC_LABEL = "Schedule to be agreed";

export function isScheduleTbc(start: Date | null | undefined): boolean {
  return !!start && start.getUTCFullYear() >= SCHEDULE_TBC_START.getUTCFullYear();
}
