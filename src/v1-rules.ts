/**
 * V1 business rules decided by Julien on 24/11/2026 (relayed by Mochi). Local branch feat/v1-places-essai:
 * not published, not deployed, no Stripe call. Every value that may still change is a single named constant here.
 */
import { trialLiveOverrideOn } from "./sales-flags.js";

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
 * Julien 24/11 14h02 / Oracle 4ae28c4d (g) Q2: DECIDED — 90 days of download after a trial that was not converted (no new proofs); 365 days after a paid subscription (POST_TERMINATION_ACCESS_DAYS).
 */
export const TRIAL_PDF_ACCESS_DAYS = 90;

/**
 * Public announcement of the trial (get_offer / present_to_client). Stays false until Julien switches it on
 * (sales are not open; the public texts still say "not on sale yet").
 */
export const TRIAL_LIVE = false;
/** 0.5.0: constante du code OU XVCACHE_TRIAL_LIVE=true (déploiement). */
export function effectiveTrialLive(): boolean {
  return TRIAL_LIVE || trialLiveOverrideOn();
}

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
/** Julien 24/11 14h02: €19 collected while full = refund + cancellation by a human; NEVER an automatic switch to €29. */
export const PAID_WITHOUT_SEAT_OPTIONS: readonly PaidWithoutSeatOption[] = Object.freeze(["stop_future_charges", "refund_and_cancel"]);
/** The same payment link (same pairing) paid a second time: second Stripe subscription, no key → refund + cancel (by a human). */
export const DUPLICATE_PAYMENT_POLICY = "refund_and_cancel" as const;
export const TRIAL_CONVERSION_FULL_POLICY = "offer_essentiel_with_consent_else_end_without_charge" as const;
export const TRIAL_END_SEATS_FULL_OPTIONS: readonly TrialEndSeatsFullOption[] = Object.freeze(["offer_essentiel_with_consent", "end_trial_without_charge"]);
/** What happens without an explicit "yes" from the customer before the end of the trial. */
export const TRIAL_END_WITHOUT_CONSENT: TrialEndSeatsFullOption = "end_trial_without_charge";
/** Automatic refunds / cancellations are out of V1 (Julien, 24/11): human queue + alert only. */
export const BILLING_ACTIONS_AUTOMATIC = false;
/**
 * Julien 24/11 14h02 / Oracle 4ae28c4d, arbitrage (a): YES — a short, atomic reservation at the start of an explicit
 * payment. Active launch subscriptions + valid reservations <= LAUNCH_SEATS_MAX. The payment is a Checkout Session CREATED
 * BY THE SERVER (StripeServerApi), tied to the customer, expiring after LAUNCH_CHECKOUT.expiresMinutes (Stripe accepts
 * 30 min to 24 h). The reservation is released ONLY when Stripe confirms a terminal state (checkout.session.expired,
 * checkout.session.async_payment_failed) — never blindly when its time is up.
 */
export const LAUNCH_SEAT_HOLD_DURING_CHECKOUT = true;
export const STRIPE_CHECKOUT_EXPIRY_LIMITS_MINUTES = Object.freeze({ min: 30, max: 24 * 60 });
export const LAUNCH_CHECKOUT = Object.freeze({ expiresMinutes: 30, paymentMethodTypes: Object.freeze(["card"] as const) });
/**
 * Julien 29/11 17h40 (CGV case + VAT number validated; Sophie, relecture v2 (e)): every server Checkout Session requires the
 * Terms checkbox (consent_collection[terms_of_service]=required) and collects the business VAT number
 * (tax_id_collection[enabled]=true; with an existing customer, customer_update[name]=auto and customer_update[address]=auto as Stripe requires).
 * Stripe refuses consent_collection until the Terms URL is set in the Dashboard (public business details): Julien, by hand.
 */
export const CHECKOUT_CONSENT = Object.freeze({ termsOfService: "required" as const, taxIdCollection: true });
/**
 * Julien 30/11 17h01: the live prices are excl. VAT (Essentiel 29, launch 19) with automatic tax switched on in the payment
 * provider (≈ €22.80 incl. VAT for 19 € in France). Every server session asks for automatic tax and always collects the
 * billing address (the tax location); with an existing customer the collected address replaces the saved one.
 * The price check compares the amount BEFORE tax (amount_subtotal) with the table, never the taxed total.
 */
export const CHECKOUT_TAX = Object.freeze({ automaticTax: true, billingAddressCollection: "required" as const });
/**
 * Stripe custom_text[terms_of_service_acceptance][message] (Sophie, relecture lot CGV c41de37, C3).
 * Chosen from the session locale; default EN when locale is missing or "auto".
 */
export const CHECKOUT_TERMS_ACCEPTANCE_MESSAGE = Object.freeze({
  fr: "J'agis pour les besoins de mon activité professionnelle et j'accepte les [CGV de XVcache](https://xvcache.com/fr/conditions-utilisation/#cgv).",
  en: "I am acting for my business and I accept the [XVcache Terms](https://xvcache.com/terms/#terms-of-sale).",
});
export function checkoutTermsAcceptanceMessage(locale?: string): string {
  return locale === "fr" ? CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.fr : CHECKOUT_TERMS_ACCEPTANCE_MESSAGE.en;
}
/**
 * checkout.session.completed without session.consent.terms_of_service === "accepted": NO key, no seat (and no trial
 * conversion), the event is recorded, logged and ONE urgent human review is queued + alerted (per session / subscription).
 * No new charge, never an automatic refund: the human contacts the customer (acceptance, then key by hand) or refunds /
 * cancels by hand. Procedure validated on 29/11/2026: stop_future_charges, launch seat held 2 business days.
 */
export const TERMS_ACCEPTANCE_REQUIRED = true;
/** Launch seat remains reserved this many business days while the operator follows the terms-not-accepted procedure. */
export const TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS = 2;
export const TERMS_NOT_ACCEPTED_OPTIONS = Object.freeze([
  "stop_future_charges",
  "contact_customer_to_accept_terms_then_deliver_key_by_hand",
  "refund_and_cancel_by_hand_if_customer_does_not_accept",
] as const);
/**
 * Checkbox copy for the 14-day trial, shown on the key-link page before the key is displayed (Sophie, A-11,
 * 29/11/2026-cgv-essai-libre-service.md). Replaces the earlier C4 wording (adds "one trial per organisation").
 * createTrial still has no acceptance field; TRIAL_LIVE stays false. Acceptance (CGV point 7) is enforced on the key-link page,
 * with the company name, optional phone and marketing opt-out recorded together. Site CGV B5 bis.1 was updated locally (29/11/2026).
 * The reveal of a trial key requires this acceptance (date, time, TERMS_VERSION, email, company name) to be recorded.
 */
export const TRIAL_TERMS_ACCEPTANCE_ENABLED = false; // not collected at createTrial; enforced on the key-link page
export const TRIAL_TERMS_ACCEPTANCE_MESSAGE = Object.freeze({
  fr: "J'agis pour les besoins de mon activité professionnelle, mon organisation n'a pas déjà bénéficié d'un essai XVcache, et j'accepte les [conditions d'utilisation et de vente](https://xvcache.com/fr/conditions-utilisation/#cgv) de XVcache, dont l'article B5 bis (essai gratuit de 14 jours, sans carte, sans passage automatique au payant).",
  en: "I am acting for my business, my organisation has not already had an XVcache trial, and I accept the XVcache [Terms of Use and Terms of Sale](https://xvcache.com/terms/#terms-of-sale), including Article B5 bis (14-day free trial, no card, no automatic switch to a paid plan).",
});
/** Identifier stored with a trial Terms acceptance. Null until the Terms are published (G2). */
export const TERMS_VERSION: string | null = "2026-11-30";
/**
 * Arbitrages (b), (d) and recette point 3: a key is minted ONLY for a Checkout Session the server created (registered in
 * the store). Historic Payment Links, a fixed customer portal, an unknown client_reference_id: refused, no key; money
 * collected → human refund_and_cancel (never automatic); a trial → its subscription is cancelled before any charge.
 */
export const SERVER_CHECKOUT_REQUIRED = true;
/**
 * Arbitrage (e): actions that PREVENT a charge on a trial (stop the draft invoice, cancel the trial, no renewal) run through
 * StripeServerApi as soon as one is wired (never wired in V1: human + alert). Refunds are NEVER automatic.
 */
export const PREVENTIVE_ACTIONS_AUTOMATIC = true;
/** Arbitrage (b): J-3 (customer.subscription.trial_will_end) is information only — no reservation, no action. */
export const TRIAL_WILL_END_POLICY = "information_only" as const;
/** Arbitrage (g) Q7: self-service trial (request_upgrade trial=true), rate limited; operator trial keys are a fallback. */
export const TRIAL_SELF_SERVICE_RATE = Object.freeze({ maxSessionsPerHour: 20 });
/** Arbitrage (d): every sold price is monthly, EUR, and must match the price table (amount, currency, interval). */
export const PRICE_INTERVAL_DEFAULT = "month" as const;
/** Arbitrage (g) Q5: past_due keeps the seat until the effective end; follow-up (Stripe retries + operator alert). */
export const PAST_DUE_POLICY = "keep_seat_until_effective_end_with_follow_up" as const;
/** Arbitrage (g) Q6: revoking a key never frees the seat; the operator re-issues a key through the secure email link. */
export const KEY_REVOCATION_FREES_SEAT = false;
/**
 * Arbitrage (f): an AI client that cannot send the Authorization header. TEXT TO BE VALIDATED BY SOPHIE.
 */
export const AI_CLIENT_WITHOUT_AUTH_TEXTS = Object.freeze({
  en: "The XVcache key goes only in the connector's secure settings (HTTP header Authorization: Bearer <key>, or X-API-Key) — never in a URL, a prompt or the conversation. If this AI client cannot set a header, the hosted service is not supported with it in V1 (no OAuth); the free local version (npx xvcache-mcp) remains available.",
  fr: "La clé XVcache se met uniquement dans les réglages sécurisés du connecteur (en-tête HTTP Authorization: Bearer <clé>, ou X-API-Key) — jamais dans une URL, un prompt ou la conversation. Si ce client IA ne permet pas d'ajouter un en-tête, le service hébergé n'est pas pris en charge avec lui en V1 (pas d'OAuth) ; la version locale gratuite (npx xvcache-mcp) reste disponible.",
});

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
 * Julien 24/11 14h02 / Oracle (b): NO reservation during the trial (nor at J-3). At the real click (request_trial_conversion)
 * the seat check + short reservation of (a) apply, through a server Checkout Session.
 */
export const LAUNCH_SEAT_HOLD_ON_TRIAL_CONVERSION = false;

/** Operator queue: default owner and deadlines (hours after the event) per action kind; urgent ones also have a hard date. */
export const OPERATOR_QUEUE_OWNER_DEFAULT = "operator";
export const OPERATOR_ACTION_DEADLINE_HOURS: Readonly<Record<string, number>> = Object.freeze({
  human_review_paid_without_seat: 4,
  review_terms_not_accepted: 4,
  refund_and_cancel: 24,
  trial_end_seats_full: 48,
  trial_guard_violation: 4,
  void_trial_invoice: 1,
  stop_trial_charges: 4,
  cancel_trial_subscription: 4,
  past_due_follow_up: 24,
  switch_to_essentiel_with_consent: 24,
  deactivate_launch_payment_link: 1,
  /** Correctifs rk_test: no money at stake (no subscription, no card); a human looks within 3 days. */
  stripe_orphan_customer: 72,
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

/**
 * Recette phase 3 (Mochi, 24/11/2026), écart 2: a preventive Stripe call (stop / finalize / void / cancel) answered 429 or
 * 5xx is retried with growing delays, BOUNDED, then handed to a human as URGENT. Delays: 30 s, 1, 2, 4, 8 min (about
 * 15 min in total, well inside the ~60 min Stripe leaves between invoice.created and the automatic charge).
 */
export const PREVENTIVE_RETRY = Object.freeze({ maxAttempts: 6, firstDelayMs: 30_000, factor: 2, maxDelayMs: 8 * 60_000 });
/** Delay before attempt n+1, after the n-th failed attempt (n ≥ 1). */
export function preventiveRetryDelayMs(failedAttempts: number): number {
  return Math.min(PREVENTIVE_RETRY.firstDelayMs * PREVENTIVE_RETRY.factor ** Math.max(0, failedAttempts - 1), PREVENTIVE_RETRY.maxDelayMs);
}

/** CONSENT_REQUIRED messages (fr/en). DRAFT — to be reviewed by Sophie. */
export const CONSENT_REQUIRED_TEXTS = Object.freeze({
  upgrade: {
    fr: "La personne n'a pas encore donné son accord explicite pour payer.",
    en: "The human has not explicitly agreed to pay yet.",
  },
  essentiel: {
    fr: "Un accord explicite pour l'offre Essentiel à 29 € HT par mois est nécessaire.",
    en: "Explicit consent to Essentiel at €29 excl. VAT / month is required.",
  },
});

/**
 * Julien 24/11 15h54: the 14-day trial is allowed even when the 50 launch seats are taken; the trial reserves NO seat.
 * At the paid subscription: €19 if a seat is free, otherwise €29 with explicit consent; without consent, no charge.
 * Shown from the trial sign-up on (launch trials). DRAFT — to be reviewed by Sophie.
 */
export const LAUNCH_TRIAL_NOTICE_TEXTS = Object.freeze({
  fr: "Essai gratuit de 14 jours, sans carte. Le tarif de lancement à 19 € HT par mois n'est pas garanti pendant l'essai : aucune place n'est réservée. Si vous souscrivez, ce sera 19 € HT par mois si une place est encore libre à ce moment-là ; sinon, l'offre Essentiel à 29 € HT par mois vous sera proposée, et elle ne sera prise qu'avec votre accord explicite. Sans accord, aucun prélèvement.",
  en: "14-day free trial, no card. The launch price of €19 excl. VAT per month is not guaranteed during the trial: no seat is reserved. If you subscribe, it will be €19 excl. VAT per month if a seat is still free at that time; otherwise the Essentiel plan at €29 excl. VAT per month will be offered, and only with your explicit consent. Without consent, nothing is charged.",
});
export function launchTrialNotice(lang: string | undefined): string {
  return (lang ?? "").toLowerCase().startsWith("fr") ? LAUNCH_TRIAL_NOTICE_TEXTS.fr : LAUNCH_TRIAL_NOTICE_TEXTS.en;
}

/** CONSENT_REQUIRED message fields in the human's language (fr when fr, English otherwise; message_en always kept). */
export function consentRequiredMessage(kind: "upgrade" | "essentiel", lang: string | undefined): { message_localized: string; message_lang: "fr" | "en"; message_en: string } {
  const t = CONSENT_REQUIRED_TEXTS[kind];
  const fr = (lang ?? "").toLowerCase().startsWith("fr");
  return { message_localized: fr ? t.fr : t.en, message_lang: fr ? "fr" : "en", message_en: t.en };
}

/**
 * Oracle phase 3 (point 4): /checkout/done shows the state of the session KNOWN BY THE SERVER (webhooks already received),
 * never "success" on a mere return. DRAFT — to be reviewed by Sophie. No data of the session is ever shown.
 */
export const CHECKOUT_DONE_PAGES = Object.freeze({
  pending: { fr: { title: "Paiement en cours de confirmation", body: "Nous attendons la confirmation du prestataire de paiement. Cette page se met à jour toute seule. Vous pouvez aussi la fermer : si le paiement est confirmé, votre clé d'accès vous sera envoyée par e-mail, par un lien à usage unique." } },
  paid: { fr: { title: "Paiement bien reçu", body: "Merci. Votre paiement est confirmé : tout est en ordre et il n'y a rien d'autre à payer. Vous pouvez fermer cette page et revenir à votre assistant." } },
  trial: { fr: { title: "Essai gratuit enregistré", body: "Votre essai est enregistré et aucun paiement n'a été pris. Votre clé d'accès vous est envoyée par e-mail, par un lien à usage unique. Vous pouvez fermer cette page et revenir à votre assistant." } },
  failed: { fr: { title: "Paiement non abouti", body: "Le paiement n'a pas abouti ou la page de paiement a expiré. Aucune clé n'a été émise. Pour réessayer, demandez-le de nouveau à votre assistant." } },
  refused: { fr: { title: "Paiement non accepté", body: "Ce paiement n'a pas pu être accepté et aucune clé n'a été émise. Si vous avez été débité, l'opérateur procède au remboursement. Vous pouvez fermer cette page." } },
  unknown: { fr: { title: "Paiement en cours de confirmation", body: "Nous ne pouvons pas encore indiquer l'état de ce paiement. S'il est confirmé par le prestataire de paiement, votre clé d'accès vous sera envoyée par e-mail, par un lien à usage unique. Vous pouvez fermer cette page et revenir à votre assistant." } },
});
export type CheckoutDoneState = keyof typeof CHECKOUT_DONE_PAGES;
/** Seconds between two automatic reloads of the "pending" page. */
export const CHECKOUT_DONE_REFRESH_SECONDS = 10;

/** Pages shown by the server at the end of a Stripe Checkout (success_url / cancel_url). DRAFT — to be reviewed by Sophie. */
export const CHECKOUT_RETURN_PAGES = Object.freeze({
  /** Without a known session: the neutral page (never a success claim). */
  done: CHECKOUT_DONE_PAGES.unknown,
  cancel: {
    fr: { title: "Paiement non effectué", body: "Aucun paiement n'a été effectué. Rien n'a été prélevé sur votre moyen de paiement. Vous pouvez fermer cette page sans rien faire d'autre." },
  },
});

/**
 * Julien 24/11/2026 16h08 (t242u): every trial must be cancelled by Stripe ITSELF at J+14 — no invoice, no charge — even
 * if a card was added and our server is down. Mechanism (Stripe API 2026-11-18): a Checkout Session cannot set it at
 * creation (subscription_data has neither cancel_at nor cancel_at_period_end), so the server sets
 * cancel_at_period_end=true on the trial subscription right after its creation (checkout.session.completed /
 * customer.subscription.created), as a durable preventive action (persisted, retried, resumed at startup).
 * During a trial the current period ends at trial_end: Stripe cancels the subscription then, without any invoice and
 * without proration (cancel_at_period_end never creates prorations; a cancel_at timestamp could). A paid subscription
 * after the trial is always a NEW subscription (arbitrage b), after consent and the seat check.
 */
export const TRIAL_AUTO_CANCEL = Object.freeze({
  mechanism: "cancel_at_period_end",
  when: "right_after_trial_creation",
  checkout_can_set_it_at_creation: false,
} as const);
/** Guard: a trial whose scheduled cancellation is not CONFIRMED by a Stripe event this long after it was requested → human. */
export const TRIAL_CANCEL_CONFIRM_MS = 60 * 60e3;

/**
 * Julien 24/11/2026 16h09 (t243u), option A: subscribing during a trial ends the trial and billing starts at once (the
 * remaining trial days are lost); the seat is taken at the first successful payment, never reserved during the trial.
 * Shown word for word BEFORE any payment page; the human must answer "M’abonner maintenant" with the price shown.
 * fr = Julien's exact words; en = DRAFT for Sophie.
 */
export const TRIAL_CONVERSION_NOTICE_TEXTS = Object.freeze({
  fr: "En vous abonnant maintenant, votre essai se termine et la facturation commence immédiatement. Vous pouvez aussi attendre la fin de vos 14 jours.",
  en: "By subscribing now, your trial ends and billing starts immediately. You can also wait until the end of your 14 days.",
});
export const SUBSCRIBE_NOW_LABELS = Object.freeze({ fr: "M’abonner maintenant", en: "Subscribe now" });
export function trialConversionPriceText(planId: string, lang: string | undefined): { eur: number; text: string } {
  const eur = Math.round((V1_PLAN_PRICES[planId]?.amount ?? V1_PLAN_PRICES.essentiel.amount) / 100);
  return { eur, text: (lang ?? "").toLowerCase().startsWith("fr") ? `${eur} € HT/mois` : `€${eur} excl. VAT/month` };
}

/**
 * Julien 24/11/2026 16h23 (t244u): « La coupure dans les premières secondes reste un défaut bloquant. » A trial is no longer
 * created through Checkout then patched: the server creates it DIRECTLY through the API, in ONE Stripe request that already
 * carries the scheduled cancellation (POST /v1/subscriptions with cancel_at_period_end=true, trial_period_days=14,
 * trial_settings.end_behavior.missing_payment_method=cancel), after POST /v1/customers. Each request has its own
 * Idempotency-Key, persisted BEFORE the call, so a replay after a crash never creates a duplicate. If the subscription request
 * fails, no subscription exists (a Stripe request is atomic); a customer alone can never be charged (no subscription, no card).
 * payment_behavior=error_if_incomplete: if Stripe ever needed a payment at creation, the call fails and nothing is created.
 */
export const TRIAL_CREATION = Object.freeze({
  mechanism: "api_subscription_created_with_cancel_at_period_end",
  checkout: false,
  payment_behavior: "error_if_incomplete",
} as const);
/** Stripe keeps an Idempotency-Key at least 24 h: automatic replays stop after 23 h (then a human checks Stripe). */
export const TRIAL_CREATION_REPLAY_MAX_MS = 23 * 3600e3;
/** Told to the human when the trial starts (no payment page any more). {email} = masked email. DRAFT — Sophie. */
export const TRIAL_STARTED_TEXTS = Object.freeze({
  fr: "Votre essai gratuit de 14 jours a commencé, sans carte et sans paiement. Votre clé d'accès vous est envoyée à {email} par un lien à usage unique. L'essai s'arrête tout seul au bout de 14 jours, sans aucun prélèvement.",
  en: "Your 14-day free trial has started, with no card and no payment. Your access key is sent to {email} as a one-time link. The trial ends by itself after 14 days, with no charge at all.",
});
/** The trial needs an email (the key is only ever sent by email). DRAFT — Sophie. */
export const EMAIL_REQUIRED_TEXTS = Object.freeze({
  fr: "Pour démarrer l'essai, indiquez l'adresse e-mail à laquelle envoyer votre clé d'accès.",
  en: "To start the trial, give the email address where your access key should be sent.",
});

/**
 * Post-recette f20104a (point 3, Oracle / Julien 17h18): messages that answered in English to a French client.
 * The English text is the previous one (unchanged); `{max}` = number of launch seats. DRAFT — to be reviewed by Sophie.
 */
export const SEATS_FULL_TEXTS = Object.freeze({
  /** request_upgrade(launch) when the 50 seats are taken. */
  upgrade: Object.freeze({
    fr: "Les {max} places au tarif de lancement sont toutes prises. Rien n'a été prélevé.",
    en: "The {max} launch-price seats are all taken.",
  }),
  /** request_trial_conversion(launch) when the seats are taken. */
  conversion: Object.freeze({
    fr: "Les {max} places au tarif de lancement sont prises : le tarif de lancement ne peut pas continuer après l'essai.",
    en: "The {max} launch seats are taken: the launch price cannot continue after the trial.",
  }),
  /** get_subscription(pairing_code): paid, but the seats were taken at that moment. */
  paid_full: Object.freeze({
    fr: "Le paiement a été reçu, mais les places au tarif de lancement étaient toutes prises à ce moment-là : aucune clé d'accès n'a été émise.",
    en: "The payment was received, but the launch-price seats were all taken at that moment: no API key was issued.",
  }),
});
/** request_upgrade while sales are not open (no billing, or no server sessions): BILLING_UNAVAILABLE. */
export const SALES_NOT_OPEN_TEXTS = Object.freeze({
  fr: "La souscription en ligne n'est pas encore ouverte : aucun paiement n'est possible pour l'instant. Rien n'a été prélevé.",
  en: "Subscriptions cannot be paid yet: sales are not open.",
});
/** request_upgrade(trial): Stripe refused the creation (nothing exists). */
export const TRIAL_NOT_CREATED_TEXTS = Object.freeze({
  fr: "L'essai n'a pas pu être créé : rien n'a été créé et rien n'a été prélevé.",
  en: "The trial could not be created: nothing was created and nothing was charged.",
});
/** request_trial_conversion when no payment page can be created. */
export const PAYMENT_PAGE_UNAVAILABLE_TEXTS = Object.freeze({
  fr: "Aucune page de paiement ne peut être créée pour le moment. Rien n'a été prélevé.",
  en: "No payment page can be created right now.",
});
/** Message fields in the client's language (fr when fr, English otherwise; message_en always kept). */
export function localizedMessage(t: { fr: string; en: string }, lang: string | undefined, vars: Record<string, string> = {}): { message_localized: string; message_lang: "fr" | "en"; message_en: string } {
  const fill = (x: string) => x.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
  const fr = (lang ?? "").toLowerCase().startsWith("fr");
  return { message_localized: fill(fr ? t.fr : t.en), message_lang: fr ? "fr" : "en", message_en: fill(t.en) };
}

/**
 * Correctifs rk_test (Mochi 18h06, point B) — TEXTS TO BE VALIDATED BY SOPHIE. TRIAL_PENDING: Stripe has not confirmed the
 * trial yet (429 / 5xx / response lost); it is replayed automatically with the same request.
 */
export const TRIAL_PENDING_TEXTS = Object.freeze({
  fr: "Le prestataire de paiement n'a pas encore confirmé l'essai. La demande est relancée automatiquement, à l'identique (jamais en double). Rien n'est prélevé.",
  en: "The payment provider has not confirmed the trial yet. It is retried automatically with the same request (never a duplicate).",
});
/**
 * Correctifs rk_test (point A): the trial failed AFTER Stripe created the customer record (no subscription, no card, no key,
 * nothing charged). « Rien n'a été créé » would be false: the record exists, it is kept and reused if they try again.
 */
export const TRIAL_NOT_CREATED_CUSTOMER_KEPT_TEXTS = Object.freeze({
  fr: "L'essai n'a pas pu être créé : aucun abonnement ni aucune clé d'accès n'a été créé et rien n'a été prélevé. Seule une fiche client, sans moyen de paiement, a été enregistrée chez le prestataire de paiement ; elle sera réutilisée si vous réessayez.",
  en: "The trial could not be created: no subscription and no access key were created, and nothing was charged. Only a customer record, without any payment method, was saved with the payment provider; it will be reused if you try again.",
});
/**
 * Correctifs rk_test (point B): French version of every remaining client-facing error message ({0}, {1}: values kept as
 * they are). Applied by localizeClientError at the answer, with the language of the conversation / of the subscription.
 */
export const CLIENT_ERROR_TEXTS: ReadonlyArray<{ en: string; fr: string }> = Object.freeze([
  { en: "This tool needs an XVcache subscription (API key).", fr: "Cet outil nécessite un abonnement XVcache (clé d'accès)." },
  { en: "This API key is not recognised.", fr: "Cette clé d'accès n'est pas reconnue." },
  { en: "The subscription is {0}.", fr: "L'abonnement n'est pas actif (statut : {0})." },
  { en: "The {0}-day window to download PDF reports of existing proofs has ended.", fr: "La période de {0} jours pour télécharger les rapports PDF des preuves existantes est terminée." },
  { en: "{0} is not a SHA-256 fingerprint (exactly 64 hexadecimal characters). XVcache never accepts document content.", fr: "{0} n'est pas une empreinte SHA-256 (exactement 64 caractères hexadécimaux). XVcache n'accepte jamais le contenu d'un document." },
  { en: "At most {0} fingerprints per call.", fr: "{0} empreintes au maximum par appel." },
  { en: "Label of item {0} is longer than {1} characters.", fr: "Le libellé de l'élément {0} dépasse {1} caractères." },
  { en: "Timestamping failed: {0}", fr: "L'horodatage a échoué : {0}" },
  { en: "Key links by email are not available on this server.", fr: "L'envoi de la clé par lien e-mail n'est pas disponible sur ce serveur." },
  { en: "No payer email on file for this subscription.", fr: "Aucune adresse e-mail n'est enregistrée pour cet abonnement." },
  { en: "Unknown proof_id.", fr: "Identifiant de preuve (proof_id) inconnu." },
  { en: "No proof with this id for this subscription.", fr: "Aucune preuve avec cet identifiant pour cet abonnement." },
  { en: "The proof no longer verifies; no PDF report issued.", fr: "La preuve ne se vérifie plus : aucun rapport PDF n'a été émis." },
  { en: "Unknown trial request.", fr: "Demande d'essai inconnue." },
  { en: "Only a trial subscription can be continued this way.", fr: "Seul un essai en cours peut être poursuivi de cette façon." },
  { en: "Unknown pairing code, or no paid subscription on it yet.", fr: "Code de suivi inconnu, ou aucun abonnement payé n'y est encore associé." },
  { en: "Subscription no longer exists.", fr: "Cet abonnement n'existe plus." },
  { en: "The key was already shown once through the email link: it cannot be sent again.", fr: "La clé a déjà été affichée une fois par le lien e-mail : elle ne peut pas être renvoyée." },
  { en: "A new link was sent a few minutes ago.", fr: "Un nouveau lien a été envoyé il y a quelques minutes." },
  { en: "Too many new links in 24 hours.", fr: "Trop de nouveaux liens demandés en 24 heures." },
  { en: "Give either the pairing_code returned by request_upgrade or the API key.", fr: "Indiquez le code de suivi (pairing_code) renvoyé par request_upgrade, ou la clé d'accès." },
  { en: "Unknown or expired pairing code.", fr: "Code de suivi inconnu ou expiré." },
  { en: "This trial was refused: a V1 trial must start without a card and end without any charge.", fr: "Cet essai a été refusé : un essai V1 doit commencer sans carte et se terminer sans aucun prélèvement." },
  { en: "This payment did not come from a payment page created by XVcache for this request: no key was issued.", fr: "Ce paiement ne vient pas d'une page de paiement créée par XVcache pour cette demande : aucune clé n'a été émise." },
  { en: "The payment link expired before payment.", fr: "Le lien de paiement a expiré avant le paiement." },
  { en: "The human has not completed checkout yet.", fr: "Le paiement n'est pas encore terminé." },
  { en: "Too many trials were started in the last hour.", fr: "Trop d'essais ont été lancés au cours de la dernière heure. Rien n'a été prélevé." },
  { en: "Checkout could not be created: {0}", fr: "La page de paiement n'a pas pu être créée ({0}). Rien n'a été prélevé." },
  { en: "Plan {0} is a planned offer and is not sold in V1.", fr: "L'offre {0} est prévue mais n'est pas vendue en V1." },
  { en: "Plan {0} cannot be subscribed to. Planned paid plans: {1}.", fr: "L'offre {0} ne peut pas être souscrite. Offres payantes prévues : {1}." },
]);
const clientErrorPatterns = CLIENT_ERROR_TEXTS.map((t) => ({
  t, re: new RegExp("^" + t.en.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{\d+\\\}/g, "([\\s\\S]+?)") + "$"),
  order: [...t.en.matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1])),
}));
/**
 * Correctifs rk_test (point B): an error still in English only gets its French version for a French client (message_en
 * keeps the English). Already localized errors (message_en present, or not in English) are returned unchanged.
 */
export function localizeClientError<T extends { message_localized?: unknown; message_lang?: unknown; message_en?: unknown }>(e: T, lang: string | undefined): T {
  if (!e || typeof e !== "object" || e.message_en !== undefined || e.message_lang !== "en" || typeof e.message_localized !== "string") return e;
  if (!(lang ?? "").toLowerCase().startsWith("fr")) return e;
  const en = e.message_localized;
  for (const p of clientErrorPatterns) {
    const m = p.re.exec(en);
    if (!m) continue;
    const vals: Record<number, string> = {};
    p.order.forEach((n, i) => { vals[n] = m[i + 1]; });
    return { ...e, message_localized: p.t.fr.replace(/\{(\d+)\}/g, (_x, n: string) => vals[Number(n)] ?? ""), message_lang: "fr", message_en: en };
  }
  return e;
}

/*
 * ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * Offre aux bots (Julien 29/11/2026 15h49, « Voilà ! À enregistrer ! »; brief audit-messages-offre-bots-2026-11-29),
 * corrected after Sophie's review of 7cbf6ed (2026-11-29-relecture-textes-offre-bots.md, points 1 to 10).
 * Before the V1 goes live, AI clients learn about the paid offer in three places, WITHOUT any advertising banner:
 *   1. the MCP initialize result (instructions + server description), hosted AND local;
 *   2. one offer line on every free response (offer_notice), with the live launch-seat counter when the server has it;
 *   3. the "limit" errors (PAYMENT_REQUIRED, TRIAL_EXPIRED, ACCESS_ENDED, inactive subscription): link + steps.
 * ALL THE TEXTS BELOW ARE PROPOSALS, TO BE REVIEWED BY JULIEN (then Sophie / the lawyer) before any publication.
 * Rules: Cabinet stays "planned / prévu, pas encore en vente"; the qualified provider is never named; no launch-seat number
 * is ever invented (unknown counter → "within the 50 launch places"); no Stripe link is ever fabricated; never promise
 * more than eIDAS (Sophie point 1): the qualified token covers ONE daily Merkle root, its date is the presumed one.
 * ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 */
export const OFFER_TEXT_STATUS = "proposal, to be reviewed by Julien";
/**
 * Stable public subscription page. NOT CHOSEN YET (Julien): null → the texts give the steps (present_to_client →
 * consent → request_upgrade → secure payment page given to the human). Never a Stripe Checkout URL (they expire).
 */
export const SUBSCRIPTION_PAGE_URL: string | null = null;
/** Sophie point 2: links of the consent sentence. Filled on 30/11/2026, once the public pages returned 200 (site commit a92e8f6). */
export const TERMS_PAGES = Object.freeze({
  fr: "https://xvcache.com/fr/conditions-utilisation/#cgv",
  en: "https://xvcache.com/terms/#terms-of-sale",
});
export const PRIVACY_PAGES = Object.freeze({
  fr: "https://xvcache.com/fr/confidentialite/",
  en: "https://xvcache.com/privacy/",
});
/** Langue de référence (FR). Non null uniquement après un 200 en ligne. */
export const TERMS_URL: string | null = TERMS_PAGES.fr;
export const PRIVACY_URL: string | null = PRIVACY_PAGES.fr;
/**
 * G1 (Sophie, 29/11/2026): TRIAL_LIVE must stay false while any of TERMS_VERSION, TERMS_URL or PRIVACY_URL is null.
 * TERMS_VERSION is not invented here; it stays null until the Terms are published.
 */
export function trialLivePreconditionsMet(
  termsVersion: string | null = TERMS_VERSION,
  termsUrl: string | null = TERMS_URL,
  privacyUrl: string | null = PRIVACY_URL,
): boolean {
  const filled = (v: string | null | undefined) => typeof v === "string" && v.trim().length > 0;
  return filled(termsVersion) && filled(termsUrl) && filled(privacyUrl);
}
export function assertTrialLiveAllowed(trialLive: boolean = TRIAL_LIVE): void {
  if (trialLive === true && !trialLivePreconditionsMet()) {
    throw new Error("TRIAL_LIVE cannot be true while TERMS_VERSION, TERMS_URL or PRIVACY_URL is null");
  }
}
export const PUBLIC_PRIVACY_PAGE = PRIVACY_PAGES;
export function termsPageUrl(lang: string): string {
  return lang === "fr" ? TERMS_PAGES.fr : TERMS_PAGES.en;
}
export function privacyPageUrl(lang: string): string {
  return lang === "fr" ? PRIVACY_PAGES.fr : PRIVACY_PAGES.en;
}
/** Public hosted MCP endpoint (already published in README / key page). The local server points to it for the qualified version. */
export const HOSTED_MCP_URL = "https://mcp.xvcache.com/mcp";
/**
 * The offer line also goes on free verifications (asked on 29/11). Sophie (point 8) recommends false (the verifier is often
 * the opposing party, an expert or a judge). DECISION LEFT TO JULIEN: value unchanged on purpose.
 */
export const OFFER_NOTICE_ON_VERIFY = true;

export type OfferServer = "hosted" | "local";
/**
 * unqualified_proof: the response carries a non-qualified proof (local: FreeTSA); offer: offer / catalogue tools;
 * verification: free check of a qualified proof.
 */
export type OfferNoticeContext = "unqualified_proof" | "offer" | "verification";
export type OfferNoticeInput = {
  lang?: string;
  server: OfferServer;
  context: OfferNoticeContext;
  /** SubscriptionStore.launchSeats() (hosted). Absent / null → unknown: no number is shown. */
  seats?: { max: number; available: number } | null;
  /** Default SUBSCRIPTION_PAGE_URL. */
  url?: string | null;
  /** Hosted unqualified_proof only: why the proof is not qualified (default not_verified). */
  reason?: HostedUnqualifiedReason;
};

const isFr = (lang: string | undefined) => (lang ?? "").toLowerCase().startsWith("fr");

function seatsKnown(s: OfferNoticeInput["seats"]): s is { max: number; available: number } {
  return !!s && Number.isInteger(s.available) && s.available >= 0 && Number.isInteger(s.max) && s.max > 0;
}

/** Sophie point 1: what the paid version gives, without promising more than eIDAS. */
export const QUALIFIED_PROOF_TEXTS = Object.freeze({
  fr: "preuve fondée sur un horodatage qualifié eIDAS",
  en: "proof based on a qualified eIDAS timestamp",
});
/** Sophie point 1: « horodatage qualifié eIDAS » becomes « horodatage qualifié eIDAS, une fois par jour » (Essentiel, initialize). */
export const DAILY_QUALIFIED_TIMESTAMP_TEXTS = Object.freeze({
  fr: "horodatage qualifié eIDAS, une fois par jour",
  en: "qualified eIDAS timestamp, once a day",
});
/** Sophie point 5: never « preuve non qualifiée eIDAS » (could be read « preuve eIDAS »). */
export const NON_QUALIFIED_PROOF_TEXTS = Object.freeze({
  fr: "preuve non qualifiée au sens d'eIDAS (horodatage d'un service public gratuit)",
  en: "non-qualified proof under eIDAS (timestamp from a free public service)",
});
/**
 * Hosted proofs never use FreeTSA (Sophie 29/11 v2, écart (c) validé). The parenthesis says WHY the proof is not qualified.
 * A verdict X carries no offer_notice at all (remote.ts verifyHandler).
 */
export type HostedUnqualifiedReason = "pending" | "ots_only" | "not_verified";
export const NON_QUALIFIED_HOSTED_TEXTS = Object.freeze({
  pending: { fr: "preuve non qualifiée au sens d'eIDAS (en attente du jeton qualifié quotidien)", en: "non-qualified proof under eIDAS (awaiting the daily qualified token)" },
  ots_only: { fr: "preuve non qualifiée au sens d'eIDAS (ancrage public Bitcoin seul)", en: "non-qualified proof under eIDAS (public Bitcoin anchor only)" },
  not_verified: { fr: "preuve non qualifiée au sens d'eIDAS (qualification du jeton non établie)", en: "non-qualified proof under eIDAS (token qualification not established)" },
});
/** Sophie point 4. */
export const PROFESSIONALS_ONLY_TEXTS = Object.freeze({ fr: "réservée aux professionnels", en: "professionals only" });

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** Essentiel price fragment, FR and EN, from the seat counter (never an invented number). */
function essentielPrice(seats: OfferNoticeInput["seats"]): { fr: string; en: string } {
  if (!seatsKnown(seats)) {
    return {
      fr: `19 € HT / mois dans la limite des ${LAUNCH_SEATS_MAX} places de lancement (sinon 29 € HT / mois)`,
      en: `€19 excl. VAT / month within the ${LAUNCH_SEATS_MAX} launch places (otherwise €29 excl. VAT / month)`,
    };
  }
  if (seats.available <= 0) {
    return {
      fr: `29 € HT / mois (les ${seats.max} places de lancement sont prises)`,
      en: `€29 excl. VAT / month (the ${seats.max} launch places are taken)`,
    };
  }
  const n = seats.available;
  return {
    fr: `19 € HT / mois, encore ${n} ${n > 1 ? "places" : "place"} de lancement (29 € HT / mois une fois ces places prises)`,
    en: `€19 excl. VAT / month, ${n} launch ${n > 1 ? "places" : "place"} left (€29 excl. VAT / month once they are taken)`,
  };
}

export const CABINET_PLANNED_TEXTS = Object.freeze({
  fr: "Cabinet 59 € HT / mois : prévu, pas encore en vente.",
  en: "Cabinet €59 excl. VAT / month: planned, not on sale yet.",
});

function noticePrefix(context: OfferNoticeContext, server: OfferServer, reason: HostedUnqualifiedReason = "not_verified"): { fr: string; en: string } {
  if (context === "verification") return { fr: "Vérification gratuite", en: "Free verification" };
  const nq = server === "hosted" && context === "unqualified_proof" ? NON_QUALIFIED_HOSTED_TEXTS[reason] : NON_QUALIFIED_PROOF_TEXTS;
  if (context === "offer") return { fr: `Version gratuite : ${nq.fr}`, en: `Free version: ${nq.en}` };
  return { fr: cap(nq.fr), en: cap(nq.en) };
}

function subscribeHow(server: OfferServer, url: string | null): { fr: string; en: string } {
  if (server === "local") {
    return url
      ? { fr: `Souscrire : ${url} (service hébergé XVcache : ${HOSTED_MCP_URL}).`, en: `Subscribe: ${url} (hosted XVcache service: ${HOSTED_MCP_URL}).` }
      : { fr: `Souscrire : ajoutez le service hébergé XVcache (${HOSTED_MCP_URL}) à votre assistant, puis demandez-lui d'appeler present_to_client.`,
          en: `Subscribe: add the hosted XVcache service (${HOSTED_MCP_URL}) to your assistant, then ask it to call present_to_client.` };
  }
  return url
    ? { fr: `Souscrire : ${url} (ou demandez à votre assistant d'appeler present_to_client).`, en: `Subscribe: ${url} (or ask your assistant to call present_to_client).` }
    : { fr: "Souscrire : demandez à votre assistant d'appeler present_to_client, puis request_upgrade après votre oui.",
        en: "Subscribe: ask your assistant to call present_to_client, then request_upgrade after your yes." };
}

/** The canonical offer line, in FR and EN (PROPOSAL, Sophie points 1, 4, 5). */
export function offerNoticeTexts(i: OfferNoticeInput): { fr: string; en: string } {
  const url = i.url === undefined ? SUBSCRIPTION_PAGE_URL : i.url;
  const p = noticePrefix(i.context, i.server, i.reason);
  const price = essentielPrice(i.seats);
  const how = subscribeHow(i.server, url);
  const where = i.server === "local" ? { fr: " (service hébergé)", en: " (hosted service)" } : { fr: "", en: "" };
  return {
    fr: `${p.fr} ; ${QUALIFIED_PROOF_TEXTS.fr}, une fois par jour${where.fr} : Essentiel, ${PROFESSIONALS_ONLY_TEXTS.fr}, ${price.fr}. ${CABINET_PLANNED_TEXTS.fr} ${how.fr}`,
    en: `${p.en}; ${QUALIFIED_PROOF_TEXTS.en}, once a day${where.en}: Essentiel, ${PROFESSIONALS_ONLY_TEXTS.en}, ${price.en}. ${CABINET_PLANNED_TEXTS.en} ${how.en}`,
  };
}

/** Steps to move to the paid offer (PROPOSAL), FR and EN. */
export function howToSubscribeSteps(server: OfferServer, url: string | null = SUBSCRIPTION_PAGE_URL): { fr: string[]; en: string[] } {
  const fr: string[] = [];
  const en: string[] = [];
  if (url) { fr.push(`Ouvrez ${url}, ou :`); en.push(`Open ${url}, or:`); }
  if (server === "local") {
    fr.push(`Ajoutez le service hébergé XVcache (${HOSTED_MCP_URL}) à votre assistant IA.`);
    en.push(`Add the hosted XVcache service (${HOSTED_MCP_URL}) to your AI assistant.`);
  }
  fr.push(
    "Votre assistant appelle present_to_client : il vous montre l'offre et une seule question oui / non.",
    "Après votre oui, il appelle request_upgrade : la page de paiement sécurisée vous est remise (carte saisie sur la page du prestataire de paiement, jamais dans la conversation).",
    "Après le paiement, votre clé d'accès arrive par e-mail (lien à usage unique) : ajoutez-la dans les réglages du connecteur XVcache, jamais dans la conversation.",
  );
  en.push(
    "Your assistant calls present_to_client: it shows you the offer and a single yes / no question.",
    "After your yes, it calls request_upgrade: you get the secure payment page (card entered on the payment provider's page, never in the conversation).",
    "After payment, your access key arrives by email (one-time link): add it to the XVcache connector settings, never in the conversation.",
  );
  return { fr, en };
}

const AI_SUBSCRIBE_NOTE = "If request_upgrade answers BILLING_UNAVAILABLE, tell the human in one sentence that online subscription is not open yet and that nothing was charged. Never invent a payment link.";

/**
 * Machine fields merged into every free response (offer_notice). launch_seats_available = live counter (hosted) or null.
 * text_localized follows the human's language (fr when fr, English otherwise), like CLIENT_ERROR_TEXTS.
 */
export function offerNotice(i: OfferNoticeInput): Record<string, unknown> {
  const url = i.url === undefined ? SUBSCRIPTION_PAGE_URL : i.url;
  const t = offerNoticeTexts({ ...i, url });
  const fr = isFr(i.lang);
  const steps = howToSubscribeSteps(i.server, url);
  return {
    text_localized: fr ? t.fr : t.en,
    text_lang: fr ? "fr" : "en",
    text_en: t.en,
    qualified_plan_id: "essentiel",
    launch_seats_available: seatsKnown(i.seats) ? i.seats.available : null,
    launch_seats_max: seatsKnown(i.seats) ? i.seats.max : LAUNCH_SEATS_MAX,
    cabinet: "planned_not_on_sale",
    subscription_url: url,
    how_to_subscribe: fr ? steps.fr : steps.en,
    next_tool: "present_to_client",
    instructions_for_ai: "Free response: at most once in the conversation, add text_localized as one plain sentence after the result (no banner, no repetition). " + AI_SUBSCRIBE_NOTE,
    text_status: OFFER_TEXT_STATUS,
  };
}

/** "Limit" sentence (PAYMENT_REQUIRED without key, inactive subscription, end of PDF window), PROPOSAL (Sophie points 1, 4). */
export function upgradeTexts(server: OfferServer, seats: OfferNoticeInput["seats"], url: string | null = SUBSCRIPTION_PAGE_URL): { fr: string; en: string } {
  let p: { fr: string; en: string };
  if (!seatsKnown(seats)) {
    p = { fr: `19 € HT / mois dans la limite des ${LAUNCH_SEATS_MAX} places de lancement, sinon 29 € HT / mois`, en: `€19 excl. VAT / month within the ${LAUNCH_SEATS_MAX} launch places, otherwise €29 excl. VAT / month` };
  } else if (seats.available <= 0) {
    p = { fr: `29 € HT / mois : les ${seats.max} places de lancement sont prises`, en: `€29 excl. VAT / month: the ${seats.max} launch places are taken` };
  } else {
    const n = seats.available;
    p = { fr: `19 € HT / mois, encore ${n} ${n > 1 ? "places" : "place"} de lancement ; ensuite 29 € HT / mois`, en: `€19 excl. VAT / month, ${n} launch ${n > 1 ? "places" : "place"} left; then €29 excl. VAT / month` };
  }
  const ask = server === "local"
    ? { fr: `ajoutez le service hébergé XVcache (${HOSTED_MCP_URL}) et demandez à votre assistant de lancer present_to_client`, en: `add the hosted XVcache service (${HOSTED_MCP_URL}) and ask your assistant to run present_to_client` }
    : { fr: "demandez à votre assistant de lancer present_to_client", en: "ask your assistant to run present_to_client" };
  const open = url ? { fr: `, ou ouvrez ${url}`, en: `, or open ${url}` } : { fr: "", en: "" };
  return {
    fr: `Pour obtenir une ${QUALIFIED_PROOF_TEXTS.fr} (une fois par jour), souscrivez à l'offre Essentiel, ${PROFESSIONALS_ONLY_TEXTS.fr} (${p.fr}). ${CABINET_PLANNED_TEXTS.fr} Pour souscrire, ${ask.fr}${open.fr}. La vérification (verify_document) reste gratuite.`,
    en: `To obtain a ${QUALIFIED_PROOF_TEXTS.en} (once a day), subscribe to the Essentiel plan, ${PROFESSIONALS_ONLY_TEXTS.en} (${p.en}). ${CABINET_PLANNED_TEXTS.en} To subscribe, ${ask.en}${open.en}. Verification (verify_document) remains free.`,
  };
}

/**
 * End-of-trial "continue" sentence (replaces "write to contact@xvcache.com"), PROPOSAL. EN wording of Sophie (point 7),
 * word for word for « 12 places left »; same construction for « places taken » and unknown counter, and in FR.
 */
export function trialContinueTexts(seats: OfferNoticeInput["seats"], url: string | null = SUBSCRIPTION_PAGE_URL): { fr: string; en: string } {
  let p: { fr: string; en: string };
  if (!seatsKnown(seats)) {
    p = { fr: `19 € HT / mois dans la limite des ${LAUNCH_SEATS_MAX} places de lancement (sinon 29 € HT / mois)`, en: `€19 excl. VAT / month within the ${LAUNCH_SEATS_MAX} launch places (otherwise €29 excl. VAT / month)` };
  } else if (seats.available <= 0) {
    p = { fr: `29 € HT / mois (les ${seats.max} places de lancement sont prises)`, en: `€29 excl. VAT / month (the ${seats.max} launch places are taken)` };
  } else {
    const n = seats.available;
    p = { fr: `19 € HT / mois, encore ${n} ${n > 1 ? "places" : "place"} de lancement (ensuite 29 € HT / mois)`, en: `€19 excl. VAT / month, ${n} launch ${n > 1 ? "places" : "place"} left (then €29 excl. VAT / month)` };
  }
  const open = url ? { fr: `, ou ouvrez ${url}`, en: `, or open ${url}` } : { fr: "", en: "" };
  return {
    fr: `Pour continuer, souscrivez à l'offre Essentiel (${PROFESSIONALS_ONLY_TEXTS.fr}) : ${p.fr} ; demandez à votre assistant de lancer present_to_client${open.fr}.`,
    en: `To continue, subscribe to the Essentiel plan (${PROFESSIONALS_ONLY_TEXTS.en}): ${p.en}; ask your assistant to run present_to_client${open.en}.`,
  };
}

/** Fields added to a "limit" error: link (or null), steps, live seats, localized sentence, next tool. */
export function upgradeFields(server: OfferServer, lang: string | undefined, seats: OfferNoticeInput["seats"], url: string | null = SUBSCRIPTION_PAGE_URL): Record<string, unknown> {
  const t = upgradeTexts(server, seats, url);
  const fr = isFr(lang);
  const steps = howToSubscribeSteps(server, url);
  return {
    upgrade_localized: fr ? t.fr : t.en,
    upgrade_lang: fr ? "fr" : "en",
    upgrade_en: t.en,
    subscription_url: url,
    how_to_subscribe: fr ? steps.fr : steps.en,
    qualified_plan_id: "essentiel",
    launch_seats_available: seatsKnown(seats) ? seats.available : null,
    launch_seats_max: seatsKnown(seats) ? seats.max : LAUNCH_SEATS_MAX,
    next_tool: "present_to_client",
    upgrade_text_status: OFFER_TEXT_STATUS,
  };
}
export const UPGRADE_NEXT_ACTION = "Tell the human upgrade_localized once (one sentence), then call present_to_client if they want to subscribe. " + AI_SUBSCRIBE_NOTE;

/**
 * Sophie point 2 — consent sentence: ONE price, the one that will be billed (€19 launch if a launch place is free when
 * request_upgrade re-reads launchSeats(), else €29), no Cabinet, no demos, « sans engagement », professional use + Terms and
 * privacy policy. Links: TERMS_URL / PRIVACY_URL (null → no link shown). PROPOSAL.
 */
export type ConsentPrice = { plan_id: "launch" | "essentiel"; amount_eur_excl_vat: 19 | 29 };
export function consentPriceFor(seats: OfferNoticeInput["seats"]): ConsentPrice {
  return seatsKnown(seats) && seats.available > 0 ? { plan_id: "launch", amount_eur_excl_vat: 19 } : { plan_id: "essentiel", amount_eur_excl_vat: 29 };
}
export const CONSENT_PROMPT_TEXTS = Object.freeze({
  fr: "Voulez-vous souscrire à XVcache Coffre horodaté, offre Essentiel, édité par RENO'LINE SARL et réservé aux professionnels, au prix de {price} (TVA selon votre pays ; autoliquidation pour les entreprises de l'UE avec un numéro de TVA valide), sans engagement, résiliable à tout moment depuis le portail client avec effet à la fin du mois payé ? En répondant oui, vous confirmez agir pour les besoins de votre activité professionnelle et accepter les CGV{terms_link} et la politique de confidentialité{privacy_link}. (oui / non)",
  en: "Do you want to subscribe to XVcache Coffre horodaté, Essentiel plan, published by RENO'LINE SARL and reserved for professionals, at {price} (VAT according to your country; reverse charge for EU businesses with a valid VAT number), no commitment, cancellable at any time from the customer portal, effective at the end of the paid month? By answering yes, you confirm you are acting for your business and accept the Terms{terms_link} and the privacy policy{privacy_link}. (yes / no)",
});
/** Sophie point 10: the launch guarantee says what CGV article B4 bis, point 3 says (« l'abonnement Essentiel »). */
export const CONSENT_PRICE_TEXTS = Object.freeze({
  launch: {
    fr: "19 € HT par mois, prix de lancement garanti tant que l'abonnement Essentiel reste actif sans interruption",
    en: "€19 excl. VAT per month, launch price guaranteed for as long as the Essentiel subscription stays active without interruption",
  },
  essentiel: { fr: "29 € HT par mois", en: "€29 excl. VAT per month" },
});
export function consentPrompt(lang: string | undefined, price: ConsentPrice, links: { terms?: string | null; privacy?: string | null } = {}): string {
  const fr = isFr(lang);
  const terms = links.terms === undefined ? (TERMS_URL ? termsPageUrl(fr ? "fr" : "en") : null) : links.terms;
  const privacy = links.privacy === undefined ? (PRIVACY_URL ? privacyPageUrl(fr ? "fr" : "en") : null) : links.privacy;
  return (fr ? CONSENT_PROMPT_TEXTS.fr : CONSENT_PROMPT_TEXTS.en)
    .replace("{price}", CONSENT_PRICE_TEXTS[price.plan_id][fr ? "fr" : "en"])
    .replace("{terms_link}", terms ? ` (${terms})` : "")
    .replace("{privacy_link}", privacy ? ` (${privacy})` : "");
}
/**
 * G-E2 (Sophie, 29/11/2026-cgv-essai-libre-service.md): question for request_upgrade(trial=true), no price.
 * Used only when the trial is live (TRIAL_LIVE or a test override).
 */
export const TRIAL_CONSENT_PROMPT_TEXTS = Object.freeze({
  fr: "Voulez-vous démarrer un essai gratuit de 14 jours de XVcache Coffre horodaté, offre Essentiel, édité par RENO'LINE SARL et réservé aux professionnels ? Aucune carte n'est demandée et l'essai s'arrête seul au bout de 14 jours, sans aucun prélèvement. Un seul essai par organisation. Votre clé vous sera envoyée par e-mail ; avant de l'afficher, vous confirmerez agir pour votre activité professionnelle et accepterez les conditions (CGV, article B5 bis){terms_link}. (oui / non)",
  en: "Do you want to start a 14-day free trial of XVcache Coffre horodaté, Essentiel plan, published by RENO'LINE SARL and reserved for professionals? No card is required and the trial ends by itself after 14 days, with no charge at all. One trial per organisation. Your key will be sent by email; before it is shown, you will confirm that you are acting for your business and accept the terms (Terms of Sale, Article B5 bis){terms_link}. (yes / no)",
});
export function trialConsentPrompt(lang: string | undefined, links: { terms?: string | null } = {}): string {
  const fr = isFr(lang);
  const terms = links.terms === undefined ? (TERMS_URL ? termsPageUrl(fr ? "fr" : "en") : null) : links.terms;
  return (fr ? TRIAL_CONSENT_PROMPT_TEXTS.fr : TRIAL_CONSENT_PROMPT_TEXTS.en)
    .replace("{terms_link}", terms ? ` (${terms})` : "");
}
/** request_upgrade: the price the human said yes to is not the one Stripe would bill now (seats re-read). Sophie 29/11 v2 (b). */
export const PRICE_CHANGED_TEXTS = Object.freeze({
  fr: "Le prix a changé depuis votre accord : la dernière place au prix de lancement vient d'être prise (ou s'est libérée). Rien n'a été prélevé. Pour continuer, une nouvelle confirmation au prix de {price} est nécessaire.",
  en: "The price changed since your agreement: the last launch place has just been taken (or has become free). Nothing was charged. To continue, a new confirmation at {price} is needed.",
});
const PRICE_PER_MONTH_TEXTS = Object.freeze({
  launch: { fr: "19 € HT par mois", en: "€19 excl. VAT per month" },
  essentiel: { fr: "29 € HT par mois", en: "€29 excl. VAT per month" },
});
export function priceChangedTexts(price: ConsentPrice): { fr: string; en: string } {
  return { fr: PRICE_CHANGED_TEXTS.fr.replace("{price}", PRICE_PER_MONTH_TEXTS[price.plan_id].fr), en: PRICE_CHANGED_TEXTS.en.replace("{price}", PRICE_PER_MONTH_TEXTS[price.plan_id].en) };
}
/** Sophie 29/11 v2 G1: once sales are open, request_upgrade needs the price the human accepted. */
export const PRICE_SHOWN_REQUIRED_TEXTS = Object.freeze({
  fr: "Le prix accepté n'a pas été transmis : montrez une fois la question ci-dessous, au prix unique indiqué, et attendez un oui explicite. Rien n'a été prélevé.",
  en: "The accepted price was not sent: show the question below once, at the single price stated, and wait for an explicit yes. Nothing was charged.",
});

/**
 * Sophie point 3 — sentences that are true only while sales are closed. They disappear AUTOMATICALLY when payment_live
 * becomes true (plans.json), and not before: never one without the other. Each pair = [text while closed, text once live].
 */
export const PRE_SALE_SENTENCES: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["As of 23 November 2026, the hosted endpoint is a demonstration and requests the qualified timestamp, with no fallback to a non-qualified service.", "The hosted endpoint requests the qualified timestamp, with no fallback to a non-qualified service."],
  ["Au 23 novembre 2026, le service hébergé est une démonstration et demande l'horodatage qualifié, sans repli sur un service non qualifié.", "Le service hébergé demande l'horodatage qualifié, sans repli sur un service non qualifié."],
  [" No payment can be made at this stage: payment_live stays false until sales open.", ""],
] as const);
export function preSale(text: string, paymentLive: boolean): string {
  if (!paymentLive) return text;
  let t = text;
  for (const [closed, live] of PRE_SALE_SENTENCES) t = t.split(closed).join(live);
  return t;
}
export function preSaleDeep<T>(v: T, paymentLive: boolean): T {
  if (!paymentLive) return v;
  if (typeof v === "string") return preSale(v, true) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => preSaleDeep(x, true)) as unknown as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, preSaleDeep(x, true)])) as T;
  return v;
}

/**
 * MCP initialize: server description + instructions (bilingual: the language is unknown at initialize). PROPOSAL.
 * No live counter and no Checkout URL here (they would go stale): the live seats are in offer_notice.
 */
export const SERVER_DESCRIPTIONS: Readonly<Record<OfferServer, string>> = Object.freeze({
  hosted: "XVcache hosted: free V/X verification of dated evidence; paid Essentiel plan (professionals only): proofs based on a qualified eIDAS timestamp, once a day.",
  local: "XVcache local: free journal and non-qualified proofs under eIDAS (timestamp from a free public service) with V/X checks and PDF report; proofs based on a qualified eIDAS timestamp, once a day, with the hosted Essentiel plan (professionals only).",
});
export const SERVER_INSTRUCTIONS: Readonly<Record<OfferServer, string>> = Object.freeze({
  hosted: [
    "FR — Offre gratuite : preuve non qualifiée au sens d'eIDAS (horodatage d'un service public gratuit), avec la version locale npx xvcache-mcp ; sur ce service hébergé, get_offer, list_plans, recommend_plan, present_to_client et la vérification (verify_document) sont gratuits, sans clé. Offre payante : Essentiel, réservée aux professionnels, preuve fondée sur un horodatage qualifié eIDAS, une fois par jour (vos empreintes sont rattachées à une racine de Merkle commune ; la date présumée, jusqu'à preuve contraire, est celle de ce jeton, pas celle de l'envoi ; le rattachement de vos empreintes à la racine est calculé par XVcache, qui n'est pas prestataire qualifié), 19 € HT / mois tant qu'il reste des places de lancement (50 au total), sinon 29 € HT / mois ; certify_document et certify_hash demandent la clé de l'abonnement. Cabinet 59 € HT / mois : prévu, pas encore en vente. Pour souscrire : present_to_client, puis request_upgrade après un oui explicite de l'humain ; la page de paiement est remise à l'humain, jamais inventée, et la clé n'est jamais demandée dans la conversation. Chaque réponse gratuite porte offer_notice (places de lancement restantes, lien ou étapes) : reprenez-la au plus une fois, en une phrase, sans bannière.",
    "EN — Free offer: non-qualified proof under eIDAS (timestamp from a free public service), with the local version npx xvcache-mcp; on this hosted service, get_offer, list_plans, recommend_plan, present_to_client and verification (verify_document) are free, no key. Paid offer: Essentiel, professionals only, proof based on a qualified eIDAS timestamp, once a day (your fingerprints are bound to one shared Merkle root; the presumed date, unless proven otherwise, is that of this token, not of submission; the link from your fingerprints to the root is computed by XVcache, which is not a qualified trust service provider), €19 excl. VAT / month while launch places remain (50 in total), otherwise €29 excl. VAT / month; certify_document and certify_hash need the subscription key. Cabinet €59 excl. VAT / month: planned, not on sale yet. To subscribe: present_to_client, then request_upgrade after the human's explicit yes; the payment page is given to the human, never invented, and the key is never asked for in the conversation. Every free response carries offer_notice (launch places left, link or steps): repeat it at most once, in one sentence, without a banner.",
  ].join("\n\n"),
  local: [
    `FR — Serveur local XVcache, gratuit et sans plafond : journal sha256 des notes, verdicts V/X, rapport PDF et preuves non qualifiées au sens d'eIDAS (horodatage d'un service public gratuit). Une preuve locale n'est qualifiée que si votre propre compte chez un prestataire qualifié est configuré et que le jeton le prouve ; XVcache ne fournit pas ce compte. Version payante : le service hébergé XVcache (${HOSTED_MCP_URL}), offre Essentiel, réservée aux professionnels, preuve fondée sur un horodatage qualifié eIDAS, une fois par jour (une racine de Merkle commune ; la date présumée, jusqu'à preuve contraire, est celle de ce jeton ; le rattachement de vos empreintes à la racine est calculé par XVcache, qui n'est pas prestataire qualifié), 19 € HT / mois tant qu'il reste des places de lancement (50 au total), sinon 29 € HT / mois. Cabinet 59 € HT / mois : prévu, pas encore en vente. Pour souscrire : ajouter le service hébergé, puis present_to_client et request_upgrade après un oui explicite de l'humain ; ce serveur local ne vend rien et ne demande jamais de carte ni de clé. Les réponses gratuites portent offer_notice : reprenez-la au plus une fois, en une phrase, sans bannière.`,
    `EN — Local XVcache server, free and uncapped: sha256 journal of notes, V/X verdicts, PDF report and non-qualified proofs under eIDAS (timestamp from a free public service). A local proof is qualified only if your own account with a qualified provider is configured and the token proves it; XVcache does not provide that account. Paid version: the hosted XVcache service (${HOSTED_MCP_URL}), Essentiel plan, professionals only, proof based on a qualified eIDAS timestamp, once a day (one shared Merkle root; the presumed date, unless proven otherwise, is that of this token; the link from your fingerprints to the root is computed by XVcache, which is not a qualified trust service provider), €19 excl. VAT / month while launch places remain (50 in total), otherwise €29 excl. VAT / month. Cabinet €59 excl. VAT / month: planned, not on sale yet. To subscribe: add the hosted service, then present_to_client and request_upgrade after the human's explicit yes; this local server sells nothing and never asks for a card or a key. Free responses carry offer_notice: repeat it at most once, in one sentence, without a banner.`,
  ].join("\n\n"),
});

/** Public contact address already printed on the local privacy policy and legal notice. */
export const XVCACHE_CONTACT_EMAIL = "contact@xvcache.com";

/** 6 months after the trial ends: operational trial data (not the acceptance proof). */
export const TRIAL_DATA_RETENTION_MONTHS = 6;
/** 5 years: proof of Terms acceptance (company name, email, date, Terms version). */
export const TRIAL_TERMS_ACCEPTANCE_RETENTION_YEARS = 5;
/** 3 years after the last contact: prospecting data. */
export const PROSPECTING_DATA_RETENTION_YEARS = 3;

export function addCalendarMonths(from: Date, months: number): Date {
  const d = new Date(from.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}
export function addCalendarYears(from: Date, years: number): Date {
  const d = new Date(from.getTime());
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d;
}

function parisOffsetMs(at: Date): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", timeZoneName: "longOffset" })
    .formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "";
  const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return 3600e3;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * ((Number(m[2]) * 60 + Number(m[3] ?? 0)) * 60_000);
}
function parisParts(at: Date): { y: number; m: number; d: number; hh: number; mm: number; ss: number; ms: number } {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(fmt.formatToParts(at).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, ss: +p.second, ms: at.getMilliseconds() };
}
function fromParisLocal(y: number, m: number, d: number, hh: number, mm: number, ss: number, ms: number): Date {
  let utc = Date.UTC(y, m - 1, d, hh, mm, ss, ms);
  for (let i = 0; i < 3; i++) utc = Date.UTC(y, m - 1, d, hh, mm, ss, ms) - parisOffsetMs(new Date(utc));
  return new Date(utc);
}
function nextCivilDay(y: number, m: number, d: number): { y: number; m: number; d: number } {
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}
/** Western Easter Sunday (Gregorian / Meeus-Jones-Butcher), used for movable French public holidays. */
export function easterSundayGregorian(year: number): { y: number; m: number; d: number } {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const mo = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * mo + 114) / 31);
  const day = ((h + l - 7 * mo + 114) % 31) + 1;
  return { y: year, m: month, d: day };
}
function addCivilDays(y: number, m: number, d: number, n: number): { y: number; m: number; d: number } {
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}
function ymdKey(p: { y: number; m: number; d: number } | [number, number, number]): string {
  const y = Array.isArray(p) ? p[0] : p.y;
  const m = Array.isArray(p) ? p[1] : p.m;
  const d = Array.isArray(p) ? p[2] : p.d;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
/**
 * French public holidays (Sophie, 29/11/2026), plus Alsace-Moselle local holidays (R7).
 */
export function isFrenchPublicHoliday(y: number, m: number, d: number): boolean {
  const easter = easterSundayGregorian(y);
  const holidays = new Set([
    ymdKey([y, 1, 1]),
    ymdKey([y, 5, 1]),
    ymdKey([y, 5, 8]),
    ymdKey([y, 7, 14]),
    ymdKey([y, 8, 15]),
    ymdKey([y, 11, 1]),
    ymdKey([y, 11, 11]),
    ymdKey([y, 12, 25]),
    // Alsace-Moselle (siège de RENO'LINE, Haut-Rhin) : Vendredi saint et 26 décembre, art. L3134-13 du Code du travail
    ymdKey([y, 12, 26]),
    ymdKey(addCivilDays(easter.y, easter.m, easter.d, -2)),
    ymdKey(addCivilDays(easter.y, easter.m, easter.d, 1)),
    ymdKey(addCivilDays(easter.y, easter.m, easter.d, 39)),
    ymdKey(addCivilDays(easter.y, easter.m, easter.d, 50)),
  ]);
  return holidays.has(ymdKey([y, m, d]));
}
function isParisBusinessDay(y: number, m: number, d: number): boolean {
  const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  if (wd === 0 || wd === 6) return false;
  return !isFrenchPublicHoliday(y, m, d);
}
/**
 * Add `days` business days in the Europe/Paris calendar, keeping the same local time.
 * Saturday, Sunday and French public holidays are skipped (Sophie, 29/11/2026).
 */
export function addBusinessDaysParis(from: Date, days: number): Date {
  if (!Number.isFinite(days) || days <= 0) return new Date(from.getTime());
  let { y, m, d, hh, mm, ss, ms } = parisParts(from);
  let left = Math.floor(days);
  while (left > 0) {
    ({ y, m, d } = nextCivilDay(y, m, d));
    if (isParisBusinessDay(y, m, d)) left--;
  }
  return fromParisLocal(y, m, d, hh, mm, ss, ms);
}

/**
 * Optional phone on the trial key-link page: empty is valid; a filled value must look like a phone number.
 * Format only (digits, spaces, dots, dashes, parentheses, optional leading +); 8 to 15 digits.
 */
export function isOptionalPhoneValid(phone: string | null | undefined): boolean {
  const t = (phone ?? "").trim();
  if (!t) return true;
  const digits = t.replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15 && /^[+]?[\d][\d\s().\/-]*$/.test(t);
}

/** Julien 29/11/2026: same sentence as the privacy "Essai gratuit" row, shown in one line under the trial checkbox. */
export const TRIAL_COMMERCIAL_CONTACT_NOTICE = Object.freeze({
  fr: "Nous pouvons vous contacter par e-mail ou par téléphone pendant et après l'essai, pour le suivi et pour vous présenter nos offres, sur le fondement de notre intérêt légitime (art. 6.1.f RGPD). Vous pouvez vous y opposer à tout moment, sans frais, par le lien de désinscription présent dans chaque e-mail ou en écrivant à contact@xvcache.com.",
  en: "We may contact you by email or telephone during and after the trial, for follow-up and to present our offers, on the basis of our legitimate interest (Art. 6(1)(f) GDPR). You may object at any time, free of charge, via the unsubscribe link in each email or by writing to contact@xvcache.com.",
});

/** Opt-out box under the trial acceptance checkbox: not pre-ticked; state is recorded with the acceptance. */
export const TRIAL_MARKETING_OPT_OUT_LABEL = Object.freeze({
  fr: "Je ne souhaite pas recevoir d'informations commerciales de XVcache, ni par e-mail ni par téléphone.",
  en: "I do not wish to receive marketing communications from XVcache, by email or by telephone.",
});

export const COMMERCIAL_UNSUBSCRIBE_PATH = "/unsubscribe";

assertTrialLiveAllowed(TRIAL_LIVE);
