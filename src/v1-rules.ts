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
 * When a launch seat is released after a termination — DECIDED by Julien (24/11/2026): at the EFFECTIVE end of the
 * subscription, after the paid period (Stripe status canceled, i.e. customer.subscription.deleted). This is the only
 * policy: a cancellation request (cancel_at_period_end = true) keeps the seat until the end; a failed renewal
 * (past_due) is not a termination; a renewal never takes a new seat. (The former "cancel_request" option was removed.)
 */
export type SeatReleasePolicy = "period_end";
export const LAUNCH_SEAT_RELEASE_POLICY: SeatReleasePolicy = "period_end";

export function launchSeatReleased(sub: { status: string; cancel_at_period_end?: boolean }): boolean {
  return sub.status === "canceled";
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

/**
 * Money received or about to be charged WITHOUT a launch seat — decisions of Julien (24/11/2026 12h12, and 12h13 via
 * Mochi). Nothing is ever executed automatically: the server records an operator action (owner, deadline, priority,
 * visible status: xvcache-remote --billing-actions) and raises an operator alert.
 * - Paid launch checkout while the seats are full (should be prevented before payment, see LAUNCH_SEAT_HOLD_DURING_CHECKOUT
 *   and the deactivate_launch_payment_link action): URGENT human review — first stop the next charges, then either refund +
 *   cancel, or offer Essentiel €29 excl. VAT / month ONLY with the customer's explicit consent.
 * - End of a launch trial while the seats are full: offer €29 excl. VAT / month with explicit consent; accepted → Essentiel;
 *   refused OR no answer → the trial ends with NO charge. Never an automatic switch from €19 to €29.
 */
export type PaidWithoutSeatOption = "stop_future_charges" | "refund_and_cancel" | "offer_essentiel_with_consent";
export type TrialEndSeatsFullOption = "offer_essentiel_with_consent" | "end_trial_without_charge";
export const FULL_SEATS_POLICY = "human_review" as const;
export const PAID_WITHOUT_SEAT_OPTIONS: readonly PaidWithoutSeatOption[] = Object.freeze(["stop_future_charges", "refund_and_cancel", "offer_essentiel_with_consent"]);
/** The same payment link (same pairing) paid a second time: second Stripe subscription, no key → refund + cancel (by a human). */
export const DUPLICATE_PAYMENT_POLICY = "refund_and_cancel" as const;
export const TRIAL_CONVERSION_FULL_POLICY = "offer_essentiel_with_consent_else_end_without_charge" as const;
export const TRIAL_END_SEATS_FULL_OPTIONS: readonly TrialEndSeatsFullOption[] = Object.freeze(["offer_essentiel_with_consent", "end_trial_without_charge"]);
/** What happens without an explicit "yes" from the customer before the end of the trial. */
export const TRIAL_END_WITHOUT_CONSENT: TrialEndSeatsFullOption = "end_trial_without_charge";
/** Automatic refunds / cancellations are out of V1 (Julien, 24/11): human queue + alert only. */
export const BILLING_ACTIONS_AUTOMATIC = false;
/**
 * OPEN QUESTION for Julien (not chosen here): hold a launch seat for the 24 h of a launch payment link (pending pairing),
 * so the availability check at request_upgrade is atomic and the 51st link is never handed out. Off = the check is
 * atomic against PAID seats only (several links can be handed out for the last seat).
 */
export const LAUNCH_SEAT_HOLD_DURING_CHECKOUT = false;

/**
 * Recette phase 2 bis (BH3, 24/11): a trial whose Stripe subscription keeps a card and ends with
 * missing_payment_method = "create_invoice" is charged automatically at J+14, even when no launch seat is left.
 * V1 trials must therefore be created WITHOUT card and end by CANCELLATION when no payment method was added
 * (Stripe Payment Link: payment_method_collection = "if_required" + subscription_data.trial_settings.end_behavior
 * .missing_payment_method = "cancel"). This matches the published trial text ("sans carte bancaire, sans reconduction
 * automatique"). The server REFUSES (no key, urgent operator action) a trial checkout that breaks either requirement.
 */
export const TRIAL_STRIPE_REQUIREMENTS = Object.freeze({ payment_method_collection: "if_required", missing_payment_method: "cancel" } as const);
export const TRIAL_GUARD_ENFORCED = true;
/** Options of the operator when a trial broke TRIAL_STRIPE_REQUIREMENTS (Stripe side, by a human: no key on the server). */
export const TRIAL_GUARD_VIOLATION_OPTIONS = Object.freeze(["end_trial_without_charge", "contact_customer"] as const);
/**
 * QUESTION FOR JULIEN (off by default): when a launch trial asks to continue (request_trial_conversion) and a seat is
 * free, hold that seat for it until the end of the trial (released if the trial ends without payment). Without the
 * hold, a payer may take the last seat between the request and J+14 (then: human review before the charge).
 */
export const LAUNCH_SEAT_HOLD_ON_TRIAL_CONVERSION = false;

/** Operator queue: default owner and deadlines (hours after the event) per action kind; urgent ones also have a hard date. */
export const OPERATOR_QUEUE_OWNER_DEFAULT = "operator";
export const OPERATOR_ACTION_DEADLINE_HOURS: Readonly<Record<string, number>> = Object.freeze({
  human_review_paid_without_seat: 4,
  refund_and_cancel: 24,
  trial_end_seats_full: 48,
  trial_guard_violation: 4,
  switch_to_essentiel_with_consent: 24,
  deactivate_launch_payment_link: 1,
  reactivate_launch_payment_link: 24,
  send_key_link: 4,
});

/** Key delivery — Julien (24/11, option B): only a secure one-time, time-limited link by email; never in the AI conversation. */
export const KEY_DELIVERY_CHANNEL = "email_link_only" as const;
/** New secure link without paying again (mail lost / link expired): previous link invalidated, frequency limited. */
export const KEY_LINK_RESEND = Object.freeze({ minIntervalMs: 10 * 60 * 1000, maxPer24h: 3 });

/** Product text (tool messages, not legal pages): the launch price depends on availability at the paid subscription. For Sophie's review. */
export const LAUNCH_AVAILABILITY_TEXTS: Readonly<Record<"en" | "fr", string>> = Object.freeze({
  en: "The launch price (€19 excl. VAT / month) is granted only if one of the 50 launch seats is still available at the moment of the paid subscription (for a trial: when the first payment would be taken). Otherwise no launch price is charged: you will be offered Essentiel at €29 excl. VAT / month, only with your explicit consent.",
  fr: "Le tarif de lancement (19 € HT / mois) n'est accordé que si l'une des 50 places de lancement est encore disponible au moment de la souscription payante (pour un essai : au moment du premier prélèvement). Sinon, aucun tarif de lancement n'est prélevé : l'offre Essentiel à 29 € HT / mois vous sera proposée, uniquement avec votre accord explicite.",
});
export function launchAvailabilityText(lang: string): string {
  return lang === "fr" ? LAUNCH_AVAILABILITY_TEXTS.fr : LAUNCH_AVAILABILITY_TEXTS.en;
}
