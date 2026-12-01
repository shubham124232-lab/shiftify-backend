// Participant authority review date (client demo sites, Nov 2026). Every grant by a participant is good for
// 30 days; after that the participant confirms it again. A null date (grants made before this existed) never lapses.
export const AUTHORITY_REVIEW_DAYS = 30;

export function nextAuthorityReview(): Date {
  return new Date(Date.now() + AUTHORITY_REVIEW_DAYS * 86400000);
}

export function authorityLapsed(grant: { authorityReviewAt: Date | null }): boolean {
  return !!grant.authorityReviewAt && grant.authorityReviewAt.getTime() <= Date.now();
}
