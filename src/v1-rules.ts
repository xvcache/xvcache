/**
 * V1 business rules decided by Julien on 24/11/2026 (relayed by Mochi). Local branch feat/v1-places-essai:
 * not published, not deployed, no Stripe call. Every value that may still change is a single named constant here.
 */

/** Plan ids of the public catalogue (plans.json). */
export const LAUNCH_PLAN_ID = "launch";

/** Only currency accepted for V1 payments (Stripe minor-unit codes are lowercase). Anything else is refused. */
export const EXPECTED_CURRENCY = "eur";

/**
 * V1 grid, excl. VAT, per month, in minor units: Essentiel 29 €, launch price 19 € (on Essentiel).
 * Cabinet (59 €) is planned but NOT sold in V1, so it is absent from this grid.
 */
export const V1_PLAN_PRICES: Readonly<Record<string, { amount: number; currency: string }>> = Object.freeze({
  essentiel: { amount: 2900, currency: EXPECTED_CURRENCY },
  launch: { amount: 1900, currency: EXPECTED_CURRENCY },
});
export const V1_SALEABLE_PLAN_IDS = ["essentiel", "launch"] as const;
export function isV1SaleablePlan(planId: string | undefined | null): boolean {
  return !!planId && (V1_SALEABLE_PLAN_IDS as readonly string[]).includes(planId);
}

/** 50 launch seats. A seat is taken at the FIRST SUCCESSFUL PAYMENT (amount > 0, EUR) of a launch subscription. */
export const LAUNCH_SEATS_MAX = 50;

/**
 * When a launch seat is released after a termination.
 * - "period_end": at the EFFECTIVE end of the paid period (Stripe subscription status becomes canceled,
 *   i.e. customer.subscription.deleted). OPEN POINT: Oracle proposal, NOT validated by Julien yet.
 * - "cancel_request": as soon as the cancellation is requested (cancel_at_period_end = true), or at the end.
 * A failed renewal (past_due) is not a termination: the seat is kept until the subscription actually ends.
 */
export type SeatReleasePolicy = "period_end" | "cancel_request";
export const LAUNCH_SEAT_RELEASE_POLICY: SeatReleasePolicy = "period_end";

export function launchSeatReleased(sub: { status: string; cancel_at_period_end?: boolean }, policy: SeatReleasePolicy = LAUNCH_SEAT_RELEASE_POLICY): boolean {
  if (sub.status === "canceled") return true;
  if (policy === "cancel_request" && sub.cancel_at_period_end === true) return true;
  return false;
}

/** The 14-day trial is part of V1. It never takes a launch seat. */
export const TRIAL_DAYS = 14;
export const TRIAL_CONSUMES_LAUNCH_SEAT = false;
/**
 * PDF reports stay downloadable this many days after the end of a trial key (value of branch feat/cle-essai-14j).
 * OPEN POINT: to align with Julien (paid subscriptions use POST_TERMINATION_ACCESS_DAYS = 365; CGV question 90/365).
 */
export const TRIAL_PDF_ACCESS_DAYS = 90;

/**
 * Public announcement of the trial (get_offer / present_to_client). Stays false until Julien switches it on
 * (sales are not open; the public texts still say "not on sale yet").
 */
export const TRIAL_LIVE = false;

/**
 * Trial wording validated by Sophie for the frozen branch feat/ouverture-vente (reserve/trial-strings.json).
 * Shown only when the trial is live. FR and EN only; other languages fall back to English.
 * TO REVIEW BY SOPHIE before any publication (the 90-day PDF access and "no launch seat" are not in these sentences).
 */
export const TRIAL_TEXTS: Readonly<Record<"en" | "fr", { short: string; details: string }>> = Object.freeze({
  en: {
    short: "14-day free trial, no card required · professionals only",
    details: "14-day free trial of the Essentiel plan, no card required and no automatic renewal, one trial per organisation (conditions: Terms, Article B5 bis).",
  },
  fr: {
    short: "Essai gratuit de 14 jours, sans carte bancaire · professionnels uniquement",
    details: "Essai gratuit de 14 jours de l'offre Essentiel, sans carte bancaire et sans reconduction automatique, un essai par organisation (conditions : CGV, article B5 bis).",
  },
});

export function trialOffer(lang: string, live: boolean = TRIAL_LIVE): null | Record<string, unknown> {
  if (!live) return null;
  const t = lang === "fr" ? TRIAL_TEXTS.fr : TRIAL_TEXTS.en;
  return {
    plan_id: "essentiel",
    days: TRIAL_DAYS,
    card_required: false,
    automatic_renewal: false,
    one_per_organisation: true,
    consumes_launch_seat: TRIAL_CONSUMES_LAUNCH_SEAT,
    pdf_access_days_after_end: TRIAL_PDF_ACCESS_DAYS,
    status: "announced",
    text: t.short,
    details: t.details,
  };
}
