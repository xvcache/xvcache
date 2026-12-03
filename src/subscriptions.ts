import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { toolError, type ToolError } from "./errors.js";
import { SEATS_FULL_TEXTS, localizedMessage, EXPECTED_CURRENCY, LAUNCH_PLAN_ID, LAUNCH_SEATS_MAX, TRIAL_DAYS, TRIAL_PDF_ACCESS_DAYS, launchSeatReleased, DUPLICATE_PAYMENT_POLICY, PAID_WITHOUT_SEAT_OPTIONS, TERMS_NOT_ACCEPTED_OPTIONS, TERMS_ACCEPTANCE_REQUIRED, TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS, addBusinessDaysParis, TRIAL_END_SEATS_FULL_OPTIONS, TRIAL_END_WITHOUT_CONSENT, LAUNCH_SEAT_HOLD_DURING_CHECKOUT, OPERATOR_QUEUE_OWNER_DEFAULT, OPERATOR_ACTION_DEADLINE_HOURS, KEY_LINK_RESEND, SERVER_CHECKOUT_REQUIRED, TRIAL_SELF_SERVICE_RATE, TRIAL_STRIPE_REQUIREMENTS, TRIAL_GUARD_ENFORCED, TRIAL_GUARD_VIOLATION_OPTIONS, TRIAL_CANCEL_CONFIRM_MS, TRIAL_CREATION_REPLAY_MAX_MS, TRIAL_CONVERSION_NOTICE_TEXTS, SUBSCRIBE_NOW_LABELS, trialConversionPriceText, PREVENTIVE_RETRY, preventiveRetryDelayMs, consentRequiredMessage, TERMS_VERSION, isOptionalPhoneValid, addCalendarMonths, addCalendarYears, TRIAL_DATA_RETENTION_MONTHS, TRIAL_TERMS_ACCEPTANCE_RETENTION_YEARS, PROSPECTING_DATA_RETENTION_YEARS, type TrialEndSeatsFullOption } from "./v1-rules.js";
import type { MarketingOppositionRecord, MarketingOppositionSource, ProspectingRecord } from "./commercial-email.js";
export type { MarketingOppositionRecord, ProspectingRecord } from "./commercial-email.js";

/**
 * Subscriptions for the hosted (remote) XVcache server — L3.
 * - API keys and pairing codes are stored as SHA-256 hashes only; the plain API key is shown once.
 * - Quotas are counted per calendar month (UTC). `quota: null` = no cap (quotas are still TBD).
 * - Activation is done by billing (L4, Stripe webhook) or by the operator (createApiKey). Nothing here charges.
 * Storage: one JSON file, written atomically (tmp + fsync + rename). Good enough for a single-instance server; a real DB is L6.
 * Pending email-link tokens are stored wrapped with delivery-wrap.key so a crash after the Stripe 200
 * can still resume delivery; the wrap key lives beside this file and is not in the JSON.
 */

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "canceled";

export type SubscriptionRecord = {
  key_hash: string;
  key_hint: string; // last 4 characters, to help the firm recognise its key
  plan_id: string;
  status: SubscriptionStatus;
  quota: number | null;
  period_start: string;
  used: number;
  default_lang: string;
  created_at: string;
  total_certified: number;
  /** L4: Stripe linkage (test or live ids). The organisation = the Stripe customer who paid via the pairing. */
  stripe_customer?: string;
  stripe_subscription?: string;
  /** Set when a dispute (chargeback) is opened on one of this customer's charges; access is not cut automatically. */
  disputed_at?: string;
  /** 0.3.0: email of the payer (Stripe checkout customer_details.email), used only for the key-delivery link. */
  email?: string;
  /** When the subscription first became past_due or canceled. Window for existing-proof PDFs starts here. */
  ended_at?: string;
  /**
   * Trial keys (operator command --create-trial-key). Optional and backward compatible: absent = no expiry.
   * A "trialing" key whose expires_at is past can no longer timestamp; it never turns into a paid key by itself.
   */
  expires_at?: string;
  trial_days?: number;
  /** Free operator note (e.g. which organisation got the trial). Never shown to the customer. */
  note?: string;
  /** Set by --revoke-key (status → canceled). */
  revoked_at?: string;
  revoked_reason?: string;
  /** V1: a trial converted to a paid launch subscription when the 50 seats were already taken (operator to handle). */
  launch_overflow_at?: string;
  /** J-3 check (customer.subscription.trial_will_end) found no launch seat: offer €29 with consent, else end without charge. */
  trial_end_seats_full_at?: string;
  trial_end_at?: string;
  /** Post-recette f20104a: the Stripe trial passed its trial_end before Stripe's deleted arrived → ended locally (never revived). */
  trial_ended_locally_at?: string;
  /** BH3: explicit consent to continue at Essentiel €29 after a launch trial without seat (a human switches the price). */
  essentiel_consent?: { quote: string; at: string };
  /** request_trial_conversion: when the customer asked to continue (the card is added on Stripe only after this check). */
  conversion_requested_at?: string;
  /** resend_key_link: timestamps of the new links sent (frequency limit). */
  key_link_resends?: string[];
  /** Arbitrage (g) Q2: key born from a Stripe trial (server trial session); PDF access after the end = 90 days unless paid. */
  stripe_trial?: boolean;
  /** First money actually collected on this key (server paid session, or paid conversion). */
  paid_at?: string;
  /** Arbitrage (b): the trial subscription replaced by the paid subscription of the conversion session. */
  converted_from?: string;
};

/**
 * After the end of a trial key (expiry or revocation), its PDF reports stay downloadable this long (branch feat/cle-essai-14j).
 * Default TRIAL_PDF_ACCESS_DAYS (90) — OPEN POINT to align with Julien; per store: option trialPdfAccessDays.
 */
export const TRIAL_PDF_GRACE_MS = TRIAL_PDF_ACCESS_DAYS * 24 * 3600 * 1000;
export const DEFAULT_TRIAL_DAYS = TRIAL_DAYS;
export const DEFAULT_TRIAL_QUOTA = 30;

/** Public, non-secret id of a key: "k_" + the first 12 hex chars of its SHA-256. Never the key, never the full hash. */
export function keyIdOf(key_hash: string): string {
  return "k_" + key_hash.slice(0, 12);
}

export type KeyListing = { id: string; status: SubscriptionStatus; plan_id: string; expires_at: string | null; quota: number | null; created_at: string; revoked_at?: string; note?: string };
export type OperatorLogLine = { at: string; action: "create_trial_key" | "revoke_key" | "resend_key_link" | "reissue_key"; id: string; detail?: string };

/**
 * 0.3.0 — key delivery by email: a ONE-TIME link valid a short time (24 h by default).
 * Only the SHA-256 of the link token is stored; the API key is stored encrypted with a key derived from the
 * link token (AES-256-GCM), so neither the store file alone nor the email ever reveals the key.
 * The ciphertext is erased as soon as the key is revealed, or when the link expires.
 */
export type TrialTermsAcceptance = { at: string; terms_version: string | null; email: string; organisation: string; phone?: string; marketing_opt_out: boolean };
export type KeyDeliveryRecord = {
  token_hash: string;
  key_hash: string;
  email: string;
  lang: string;
  created_at: string;
  expires_at: string;
  /** Trial key: the one-time page must record Terms acceptance before revealing the key (G-E1). */
  trial?: boolean;
  trial_end?: string;
  trial_terms_acceptance?: TrialTermsAcceptance;
  /** Set once operational trial data (e.g. optional phone) was purged after 6 months. */
  trial_data_purged_at?: string;
  sent_at?: string;
  send_error?: string;
  revealed_at?: string;
  /** Replaced by a newer link (resend_key_link): unusable, secrets erased. */
  superseded_at?: string;
  enc?: { iv: string; ct: string; tag: string };
  /** Stripe event that minted this delivery; used to re-queue the email on a retry. */
  event_id?: string;
  /** Link token wrapped with the server-side delivery-wrap.key (not the raw token). */
  token_wrap?: { iv: string; ct: string; tag: string };
};

/** Returned once by applyBillingEvent to the webhook, which emails the link. Never persisted in clear. */
export type PendingKeyDelivery = { token: string; token_hash: string; email: string; lang: string; expires_at: string; trial?: boolean; trial_end?: string };

export type DeliveryState = "valid" | "revealed" | "expired" | "unknown" | "terms_not_accepted" | "organisation_required" | "phone_invalid";

/** "c***@exemple.fr": enough for the human to recognise the address, not to disclose it. */
export function maskEmail(e: string): string {
  const [u, d] = e.split("@");
  return `${(u ?? "").slice(0, 1)}***@${d ?? ""}`;
}

export const KEY_DELIVERY_TTL_MS = 24 * 3600 * 1000;
const DELIVERY_KEEP_MS = 30 * 24 * 3600 * 1000;
const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

function deliveryKey(token: string): Buffer {
  return createHash("sha256").update("xvcache-key-delivery/1|" + token, "utf8").digest();
}
function sealKey(api_key: string, token: string, token_hash: string): { iv: string; ct: string; tag: string } {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deliveryKey(token), iv);
  c.setAAD(Buffer.from(token_hash, "utf8"));
  const ct = Buffer.concat([c.update(api_key, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}
function openKey(enc: { iv: string; ct: string; tag: string }, token: string, token_hash: string): string {
  const d = createDecipheriv("aes-256-gcm", deliveryKey(token), Buffer.from(enc.iv, "base64"));
  d.setAAD(Buffer.from(token_hash, "utf8"));
  d.setAuthTag(Buffer.from(enc.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(enc.ct, "base64")), d.final()]).toString("utf8");
}

/** Filename next to subscriptions.json. Created once, mode 0600; must be backed up with the data dir. */
export const DELIVERY_WRAP_FILE = "delivery-wrap.key";

function sealWith(key: Buffer, plaintext: string, aad: string): { iv: string; ct: string; tag: string } {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}
function openWith(key: Buffer, enc: { iv: string; ct: string; tag: string }, aad: string): string {
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(enc.iv, "base64"));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(Buffer.from(enc.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(enc.ct, "base64")), d.final()]).toString("utf8");
}

async function fsyncRename(tmp: string, dest: string): Promise<void> {
  const fh = await fs.open(tmp, "r+");
  try { await fh.sync(); } finally { await fh.close(); }
  await fs.rename(tmp, dest);
  try {
    const dh = await fs.open(path.dirname(dest), "r");
    try { await dh.sync(); } finally { await dh.close(); }
  } catch {
    // Directory fsync is best-effort (not supported on every filesystem).
  }
}
export function isEmail(s: unknown): s is string {
  return typeof s === "string" && s.length <= 254 && EMAIL_RE.test(s.trim());
}

type PairingRecord = {
  code_hash: string;
  plan_id: string;
  lang: string;
  consent: { quote: string; at: string };
  created_at: string;
  expires_at: string;
  /** seats_full: paid, but no launch seat was left; no key (operator action pending). */
  state: "pending" | "active" | "seats_full" | "trial_refused" | "refused";
  /** request_upgrade(trial=true): self-service trial (rate limited). */
  trial?: boolean;
  /** Arbitrage (a): short launch reservation taken atomically with the pairing. */
  reservation_id?: string;
  key_hash?: string;
  /** LEGACY (before 24/11/2026): plain key kept until the first get_subscription. Never written any more; erased on read. */
  api_key_once?: string;
};

/** Julien 16h23: one trial created by the API. The email stays here only until the key record exists. */
export type TrialCreationRecord = {
  id: string; pairing_hash: string; idempotency_key: string; trial_ref: string; plan_id: string; price_id: string; lang: string; email?: string;
  state: "pending" | "created" | "failed" | "refused_unscheduled" | "unconfirmed";
  created_at: string; attempts: number; last_error?: string; customer?: string; subscription?: string; done_at?: string;
  /** Correctifs rk_test: hash of the normalized email (the email itself is erased at the end): finds this person's customer. */
  email_hash?: string;
  /** Correctifs rk_test: the customer was taken over from this earlier intent / by this later intent (same person). */
  customer_reused_from?: string; customer_reused_by?: string;
};

type StripeSubState = { status: SubscriptionStatus; at: number; customer?: string; /** price ids of the subscription items (from customer.subscription.*) */ price_ids?: string[];
  /** BH3: trial_settings.end_behavior.missing_payment_method of the Stripe subscription ("cancel" required for V1 trials). */
  trial_missing_pm?: string; has_pm?: boolean;
  /** Born as a Stripe trial (never charged by consent: a conversion creates a NEW paid subscription — arbitrage b). */
  trial_origin?: boolean;
  /** At least one invoice with money was paid on this subscription. */
  charged?: boolean;
  /** Oracle phase 3 (point 3): a trial Stripe charged without any consented conversion → never converted on our side. */
  charged_without_consent?: boolean;
  /** Julien 16h08: Stripe's own scheduled cancellation at the end of the trial, as last seen on a subscription event. */
  cancel_scheduled?: boolean;
  /** Set once a Stripe event confirmed the scheduled cancellation (removing it afterwards = guard). */
  cancel_confirmed_once?: boolean };

/**
 * Human operator queue (Julien 24/11: no automatic refund in V1). Each action has an owner, a deadline, a priority and a
 * visible status (xvcache-remote --billing-actions). Ids only, never an email or a key.
 */
export type OperatorActionKind =
  | "human_review_paid_without_seat"
  /** Julien 29/11 17h40: a checkout completed without the Terms accepted (consent.terms_of_service !== "accepted"): no key. */
  | "review_terms_not_accepted"
  | "refund_and_cancel"
  | "trial_end_seats_full"
  | "trial_guard_violation"
  | "switch_to_essentiel_with_consent"
  | "void_trial_invoice"
  | "stop_trial_charges"
  | "cancel_trial_subscription"
  | "past_due_follow_up"
  | "deactivate_launch_payment_link"
  | "reactivate_launch_payment_link"
  | "send_key_link"
  /** Julien 17h27: Stripe answered 403 — the restricted key lacks a permission (one action per endpoint, deduplicated). */
  | "fix_stripe_permission"
  /** Correctifs rk_test: a Stripe customer created by a trial creation that then failed for good (no subscription, no card). */
  | "stripe_orphan_customer";
export type OperatorAction = {
  id: string;
  at: string;
  kind: OperatorActionKind;
  reason: "launch_seats_full" | "duplicate_payment" | "launch_seats_full_on_conversion" | "trial_will_end_seats_full" | "launch_seats_reached_max" | "launch_seat_released" | "key_delivery_unavailable"
    | "trial_card_collected" | "trial_end_behavior_not_cancel" | "essentiel_consent_after_trial"
    | "not_server_session" | "unknown_checkout_reference" | "trial_charged_without_conversion" | "trial_card_added"
    | "trial_invoice_without_conversion" | "trial_replaced_by_paid_subscription" | "past_due"
    /** Julien 16h08: a trial without Stripe's own cancellation at its end (cancel_at_period_end) — scheduled by the server, else human. */
    | "trial_cancel_not_scheduled"
    /** Julien 16h23: a trial creation was never confirmed by Stripe within the Idempotency-Key window: a human checks Stripe. */
    | "trial_creation_unconfirmed"
    /** Recette phase 3 (9d): money collected on a checkout / subscription the price check rejected. */
    | "payment_rejected"
    /** Julien 29/11 17h40: checkout completed without session.consent.terms_of_service === "accepted". */
    | "terms_not_accepted"
    /** Julien 17h27: STRIPE_PERMISSION_DENIED (HTTP 403) with the restricted key. */
    | "stripe_permission_denied"
    /** Correctifs rk_test: customer left without subscription by a failed trial creation (kept, reused, never auto-deleted). */
    | "stripe_orphan_customer";
  priority: "urgent" | "high" | "normal";
  owner: string;
  /** Deadline: for trial_end_seats_full, the END OF THE TRIAL (after it Stripe charges automatically). */
  due_before: string;
  /** Choices left to the human, in order (e.g. stop the next charges first). */
  options?: string[];
  default_without_consent?: TrialEndSeatsFullOption;
  trial_end?: string;
  /** switch_to_essentiel_with_consent: the customer's own words (no email, no key). */
  consent_quote?: string;
  /** void_trial_invoice: the draft invoice to stop. */
  invoice?: string;
  /** Point 4 (recette 2 ter): closed by the server itself, e.g. "trial_ended_without_charge". */
  closed_by?: string;
  /** Set when the draft J+14 invoice appeared while this action was still open (charge in about 1 h). */
  last_chance_at?: string;
  event_id: string;
  subscription?: string;
  customer?: string;
  session?: string;
  status: "pending" | "in_progress" | "executed" | "failed";
  done_at?: string;
  error?: string;
  /** payment_rejected: why the price check refused the money (plan_mismatch, amount_mismatch, price_terms_mismatch…). */
  rejected_reason?: string;
  /** Recette phase 3: preventive Stripe calls retried after 429 / 5xx (bounded, growing delays). */
  attempts?: number;
  next_attempt_at?: string;
  /** stopTrialInvoice chain: steps already done (the retry starts at the step that failed). */
  steps_done?: number;
  /** fix_stripe_permission: the refused endpoint ("POST /v1/customers"), never a key. */
  endpoint?: string;
  /** fix_stripe_permission: how many requests Stripe refused since the action was opened (no new action, no new alert). */
  occurrences?: number;
  /**
   * fix_stripe_permission (correctifs rk_test): Stripe customers created just before the refusal (step 0 passed, step 1 refused):
   * no subscription, no payment method, nothing charged. Kept and reused on the next attempt of the same person; never
   * deleted automatically. Removed from this list once reused by a created trial.
   */
  orphan_customers?: string[];
  /** Retries exhausted or non-transient error: a human must do it now (urgent); the server no longer calls Stripe. */
  needs_human?: boolean;
};

type StoreFile = {
  version: 1;
  subscriptions: SubscriptionRecord[];
  pairings: PairingRecord[];
  /** L4 webhook: ids of Stripe events already applied (idempotence), most recent last. */
  stripe_events?: string[];
  /** L4 webhook: last known status per Stripe subscription (events can arrive out of order). */
  stripe_subs?: Record<string, StripeSubState>;
  /** invoice id / payment_intent id → subscription id, so charge.refunded can find the key without a Stripe read. */
  stripe_invoice_subs?: Record<string, string>;
  stripe_pi_subs?: Record<string, string>;
  /** Oracle phase 3 (point 2): Stripe objects (sub_…, in_…) whose XVcache mark was seen on a signed webhook event. */
  xvcache_marks?: Record<string, { at: string; event: string }>;
  /** L4 webhook: paid checkouts that carried no (or an unknown) client_reference_id — to be handled by the operator. */
  unlinked_checkouts?: { event_id: string; session: string; customer?: string; subscription?: string; at: string }[];
  /** 0.3.0: one-time key-delivery links (hashed tokens, encrypted keys). */
  key_deliveries?: KeyDeliveryRecord[];
  /** Timestamped trace of operator actions on keys (ids only, never a key). */
  operator_log?: OperatorLogLine[];
  /**
   * V1 launch seats (max LAUNCH_SEATS_MAX). holders: one entry per paying launch subscription (Stripe subscription id,
   * or "session:<id>" without one), added at the first successful payment, removed at release. Updated inside the
   * same serialised transaction as the event id, so the cap holds under concurrency and replays count once.
   */
  launch_seats?: {
    holders: Record<string, { at: string; event_id: string; key_hash?: string }>;
    released?: { holder: string; at: string; event_id: string }[];
    /** Payments that could not get a seat (full) or a non-EUR payment: for the operator (refund / switch decision). */
    overflow?: { event_id: string; holder: string; at: string; reason: "launch_seats_full" | "launch_seats_full_on_conversion" | "currency_mismatch" }[];
    /** Launch Payment Link: "close_requested" once the cap was reached (operator action), "open" again after a release. */
    link_state?: "open" | "close_requested";
  };
  /** Sandbox recette fixes: refunds / cancellations / plan switches to do (see OperatorAction). */
  operator_actions?: OperatorAction[];
  /**
   * Arbitrage (a): short launch reservations, counted with the holders (holders + open reservations <= max). Released ONLY
   * on a terminal Stripe state of their session (expired / async_payment_failed) or when no session could be created.
   */
  launch_reservations?: Record<string, LaunchReservation>;
  /** Arbitrages (a)(b)(d), point 3: Checkout Sessions created by this server — the only checkouts that may mint a key. */
  server_sessions?: Record<string, ServerSessionRecord>;
  /** Julien 16h23: trial creations through the API (intent + Idempotency-Key persisted BEFORE the Stripe call). */
  trial_creations?: Record<string, TrialCreationRecord>;
  /** Emails that must not receive commercial messages (opt-out box, unsubscribe link, or list). */
  marketing_opposition?: MarketingOppositionRecord[];
  /** Prospecting contacts: kept 3 years after the last contact, then purged. */
  prospecting?: ProspectingRecord[];
};

export type LaunchReservation = {
  id: string; created_at: string; state: "open" | "completed" | "released"; purpose: "new" | "trial_conversion";
  session_id?: string; session_expires_at?: string; released_at?: string; release_reason?: "expired" | "async_payment_failed" | "session_create_failed" | "terms_hold_expired";
  subscription?: string;
  /** ISO: keep this reservation open until this instant (2 Paris business days after terms_not_accepted). */
  terms_hold_until?: string;
};
export type ServerSessionRecord = {
  session_id: string; created_at: string; expires_at: string; plan_id: string; trial: boolean; purpose: "new" | "trial" | "trial_conversion";
  pairing_hash?: string; key_hash?: string; reservation_id?: string; converts_subscription?: string; consent_essentiel?: boolean;
  state: "open" | "completed" | "expired" | "async_payment_failed";
  /** 0.4.1: what the customer really paid at this session (minor units, VAT included: Stripe amount_total) and its currency, as sent by the signed webhook. Absent before 0.4.1 or when nothing was collected. */
  amount_total?: number; currency?: string;
};

export type LaunchSeatsView = { max: number; held: number; /** open short reservations (server Checkout Sessions not yet terminal) */ reserved: number; available: number; overflow: number };

/** Normalised billing event (built from a verified Stripe event by stripe-webhook.ts). */
export type BillingEvent = BillingEventBody & {
  /**
   * Oracle phase 3 (point 2): the signed webhook event carried an XVcache mark (metadata xvcache_origin / XVcache plan_id /
   * price_id, or a client_reference_id xvr_…). Recorded per subscription / invoice: no Stripe mutation without it.
   */
  xvcache_mark?: boolean;
};
type BillingEventBody =
  | { id: string; created: number; kind: "checkout_completed"; session: string; ref: string | null; customer?: string; subscription?: string; paid: boolean; email?: string; locale?: string; plan_id?: string;
      /** V1: true only when money was actually collected (payment_status "paid" and amount_total > 0); a trial checkout is false. */
      first_payment?: boolean; amount_total?: number; currency?: string;
      /** Set by the webhook when the price check recognised a Stripe trial checkout (0 € now, price from metadata). */
      trial?: boolean;
      /** BH3: Checkout payment_method_collection ("always" = a card was required; V1 trials need "if_required"). */
      payment_method_collection?: string;
      /** Julien 29/11 17h40: Stripe session.consent.terms_of_service ("accepted" required to mint a key); null when absent. */
      terms_of_service?: string | null }
  /** checkout.session.expired / checkout.session.async_payment_failed: terminal states that release a reservation. */
  | { id: string; created: number; kind: "checkout_terminal"; session: string; state: "expired" | "async_payment_failed" }
  | { id: string; created: number; kind: "subscription_status"; subscription: string; customer?: string; status: SubscriptionStatus; cancel_at_period_end?: boolean; price_ids?: string[]; trial_missing_payment_method?: string; has_payment_method?: boolean;
      /** Julien 16h08: Stripe cancel_at (seconds, null when none) and trial_end, to tell a cancellation AT the trial end. */
      cancel_at?: number | null; trial_end?: number }
  | { id: string; created: number; kind: "invoice_paid" | "invoice_failed"; subscription?: string; customer?: string; amount_paid?: number; currency?: string; invoice?: string; payment_intent?: string }
  | { id: string; created: number; kind: "dispute"; customer?: string; charge?: string }
  /** Oracle phase 3 (point 3): a payment method appeared on a CUSTOMER (payment_method.attached / customer.updated). */
  | { id: string; created: number; kind: "customer_card"; customer?: string }
  /** customer.subscription.trial_will_end (3 days before the end of the trial by default). */
  | { id: string; created: number; kind: "trial_will_end"; subscription: string; customer?: string; trial_end?: number; plan_id?: string }
  /** invoice.created: draft invoice, finalised and charged about 1 h later (automatic collection). */
  | { id: string; created: number; kind: "invoice_created"; subscription?: string; customer?: string; amount_due?: number; billing_reason?: string; invoice?: string }
  /**
   * Recette phase 3 (9d): money the webhook price check refused (plan / amount / currency / price / recurrence / plan not
   * on sale). Recorded once (event id) → URGENT human refund_and_cancel; never an automatic refund.
   */
  | { id: string; created: number; kind: "payment_rejected"; reason: string; session?: string; ref?: string | null; subscription?: string; customer?: string; amount?: number; currency?: string }
  /** Julien 29/11 20h23: a full refund of a charge linked to a known subscription cuts the key and releases the seat. */
  | { id: string; created: number; kind: "charge_refunded"; charge?: string; customer?: string; invoice?: string; payment_intent?: string; subscription?: string; amount?: number; amount_refunded?: number; fully_refunded: boolean }
  | { id: string; created: number; kind: "ignored"; type: string };

export type BillingResult = { duplicate: boolean; applied: string; delivery?: PendingKeyDelivery; rejected?: "launch_seats_full" | "currency_mismatch" | "trial_guard" | "not_server_session" | "payment_rejected" | "terms_not_accepted"; operator_action?: OperatorAction; operator_actions?: OperatorAction[]; duplicate_payment?: boolean; last_chance?: boolean };

export const MAX_STRIPE_EVENT_IDS = 5000;

/** Public, non-secret reference of a pairing sent to Stripe as client_reference_id (derived from the hash). */
export function checkoutRefFromCodeHash(code_hash: string): string {
  return "xvr_" + code_hash.slice(0, 40);
}
export function checkoutRef(pairing_code: string): string {
  return checkoutRefFromCodeHash(hashSecret(pairing_code.trim()));
}

export const PAIRING_TTL_MS = 24 * 3600 * 1000;

/** Days after termination (past_due or canceled) during which PDFs of existing proofs can still be re-issued. Flip to 90 if Julien so decides. */
export const POST_TERMINATION_ACCESS_DAYS = 365;
const MS_PER_DAY = 24 * 3600 * 1000;

export function terminationStartedAt(rec: Pick<SubscriptionRecord, "ended_at" | "period_start" | "created_at">): string {
  return rec.ended_at ?? rec.period_start ?? rec.created_at;
}

export function postTerminationAccessUntil(rec: Pick<SubscriptionRecord, "ended_at" | "period_start" | "created_at"> & Partial<Pick<SubscriptionRecord, "stripe_trial" | "paid_at">>): Date {
  // Arbitrage (g) Q2: a Stripe trial that was never paid → TRIAL_PDF_ACCESS_DAYS (90); a paid subscription → 365.
  const days = rec.stripe_trial && !rec.paid_at ? TRIAL_PDF_ACCESS_DAYS : POST_TERMINATION_ACCESS_DAYS;
  return new Date(Date.parse(terminationStartedAt(rec)) + days * MS_PER_DAY);
}

/** Access to existing-proof PDFs: full (active/trialing), grace (past_due/canceled within the window), or expired. */
export function existingProofAccess(rec: SubscriptionRecord, now: Date = new Date()): "full" | "grace" | "expired" {
  if (rec.status === "active" || rec.status === "trialing") return "full";
  if (rec.status === "past_due" || rec.status === "canceled") {
    return now.getTime() <= postTerminationAccessUntil(rec).getTime() ? "grace" : "expired";
  }
  return "expired";
}


export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function newSecret(prefix: string, bytes: number): string {
  return prefix + randomBytes(bytes).toString("base64url");
}

function monthStart(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}
function nextMonthStart(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

export type ConsumeResult = { ok: true; used: number; quota: number | null } | { ok: false; used: number; quota: number; next_reset: string };

export type SubscriptionView = {
  ok: true;
  status: SubscriptionStatus;
  plan_id: string;
  quota: number | null;
  used_this_period: number;
  next_reset: string;
  default_lang: string;
  key_hint: string;
  /** Trial keys only: end of the trial (ISO). */
  expires_at?: string;
  trial_expired?: boolean;
  /** Trial converted while the launch seats were full: no launch seat; operator action per TRIAL_CONVERSION_FULL_POLICY. */
  launch_seat?: "not_granted_seats_full" | "not_available_at_trial_end";
  trial_end_at?: string;
  /** Key delivery (email link only, Julien 24/11). Present on the pairing view. */
  key_delivery?: { channel: "email_link"; status: "sent" | "pending" | "failed" | "revealed" | "expired" | "unavailable"; expires_at?: string };
  /** 0.4.1, pairing view only: the payer's address masked ("j***@domain"), never in clear. */
  masked_email?: string;
  /** 0.4.1, pairing view only: what the webhook reported as paid at checkout (VAT included); absent when unknown. */
  paid_amount?: { amount_total: number; currency: string };
  /** past_due / canceled: last day to download PDFs of existing proofs (A4). */
  pdf_access_until?: string;
  /** Always null since 24/11/2026: the key is never returned to the AI (email link only). Kept for client compatibility. */
  api_key: null;
};

/** Correctifs rk_test: stable hash of a normalized email (to find the same person's Stripe customer; the email is not kept). */
export function trialEmailHash(email: string): string {
  return hashSecret("trial-email:" + email.trim().toLowerCase());
}

export function contactEmailHash(email: string): string {
  return hashSecret("contact-email:" + email.trim().toLowerCase());
}

function buildTrialTermsAcceptance(d: KeyDeliveryRecord, o: { terms_version?: string | null; organisation: string; phone?: string; marketing_opt_out?: boolean }, at: string): TrialTermsAcceptance {
  const acc: TrialTermsAcceptance = {
    at,
    terms_version: o.terms_version !== undefined ? o.terms_version : TERMS_VERSION,
    email: d.email,
    organisation: o.organisation.trim(),
    marketing_opt_out: o.marketing_opt_out === true,
  };
  const phone = (o.phone ?? "").trim();
  if (phone) acc.phone = phone;
  return acc;
}

function prospectingLastInbound(row: ProspectingRecord): string {
  return row.last_inbound_contact_at || row.last_contact_at || row.created_at;
}

/** R1: at trial creation, never create a fiche; only bump last_inbound_contact_at if one already exists (and no opposition). */
function touchInboundProspectingIfExists(data: StoreFile, email: string, at: string): void {
  const email_hash = contactEmailHash(email);
  if ((data.marketing_opposition ?? []).some((x) => x.email_hash === email_hash)) return;
  const row = (data.prospecting ?? []).find((x) => x.email_hash === email_hash);
  if (row) row.last_inbound_contact_at = at;
}

/** G4 / G5: create or refresh the prospecting record only on inbound contact, and only if there is no opposition. */
function upsertInboundProspecting(data: StoreFile, o: { email: string; organisation?: string; phone?: string; lang?: string }, at: string): void {
  const email_hash = contactEmailHash(o.email);
  if ((data.marketing_opposition ?? []).some((x) => x.email_hash === email_hash)) return;
  data.prospecting ??= [];
  const row = data.prospecting.find((x) => x.email_hash === email_hash);
  const email = o.email.trim().toLowerCase();
  if (row) {
    row.last_inbound_contact_at = at;
    if (o.organisation) row.organisation = o.organisation;
    if (o.phone) row.phone = o.phone;
    if (o.lang) row.lang = o.lang;
    if (!row.email) row.email = email;
  } else {
    data.prospecting.push({
      email_hash,
      email,
      ...(o.organisation ? { organisation: o.organisation } : {}),
      ...(o.phone ? { phone: o.phone } : {}),
      ...(o.lang ? { lang: o.lang } : {}),
      last_inbound_contact_at: at,
      created_at: at,
    });
  }
}

function rememberMarketingChoice(data: StoreFile, email: string, acc: TrialTermsAcceptance, at: string, lang?: string): void {
  const email_hash = contactEmailHash(email);
  if (acc.marketing_opt_out) {
    data.marketing_opposition ??= [];
    if (!data.marketing_opposition.some((x) => x.email_hash === email_hash)) {
      data.marketing_opposition.push({ email_hash, at, source: "checkbox" });
    }
    data.prospecting = (data.prospecting ?? []).filter((x) => x.email_hash !== email_hash);
    return;
  }
  upsertInboundProspecting(data, { email, organisation: acc.organisation, phone: acc.phone, lang }, at);
}

export class SubscriptionStore {
  private chain: Promise<unknown> = Promise.resolve();

  /**
   * @param o.keyDeliveryTtlMs when set (key delivery by email enabled), every key minted from a paid checkout that
   *   carries an email also gets a one-time link (see KeyDeliveryRecord). Unset = feature off (default).
   */
  constructor(private file: string, private now: () => Date = () => new Date(), private o: {
    keyDeliveryTtlMs?: number;
    /** V1 launch seats cap (default LAUNCH_SEATS_MAX). Release: only at the effective end (period_end). */
    launchSeatsMax?: number;
    /** Hold a seat for each pending launch payment link (default LAUNCH_SEAT_HOLD_DURING_CHECKOUT = false; question to Julien). */
    launchSeatHold?: boolean;
    /** Default LAUNCH_SEAT_HOLD_ON_TRIAL_CONVERSION (false): hold a launch seat when a trial asks to continue. */
    conversionSeatHold?: boolean;
    /** Default TRIAL_GUARD_ENFORCED (true): refuse trial checkouts that break TRIAL_STRIPE_REQUIREMENTS. */
    trialGuard?: boolean;
    /**
     * Default "server_session_only" (SERVER_CHECKOUT_REQUIRED): only Checkout Sessions created by this server mint keys.
     * "legacy_any": regression tests of the webhook rules written for Payment Links (before Julien 24/11 14h02).
     */
    checkoutOrigin?: "server_session_only" | "legacy_any";
    /** Default TRIAL_SELF_SERVICE_RATE.maxSessionsPerHour. */
    trialSessionsPerHour?: number;
    /** Owner shown on operator actions (default OPERATOR_QUEUE_OWNER_DEFAULT). */
    operatorOwner?: string;
    /** Days of PDF access after the end of a trial key (default TRIAL_PDF_ACCESS_DAYS = 90). */
    trialPdfAccessDays?: number;
  } = {}) {}

  private get seatHold(): boolean { return this.o.launchSeatHold ?? LAUNCH_SEAT_HOLD_DURING_CHECKOUT; }

  /** Operator actions, open ones first, urgent first, then by deadline. No personal data. */
  operatorActions(): Promise<OperatorAction[]> {
    const rank = (a: OperatorAction) => (a.status === "pending" || a.status === "in_progress" ? 0 : 3) + (a.priority === "urgent" ? 0 : a.priority === "high" ? 1 : 2);
    return this.tx((data) => [...(data.operator_actions ?? [])].sort((a, b) => rank(a) - rank(b) || Date.parse(a.due_before) - Date.parse(b.due_before)), false);
  }

  markOperatorAction(id: string, r: { ok: boolean; error?: string; inProgress?: boolean }): Promise<void> {
    return this.tx((data) => {
      const a = (data.operator_actions ?? []).find((x) => x.id === id);
      if (!a) return;
      if (r.inProgress) { a.status = "in_progress"; return; }
      a.status = r.ok ? "executed" : "failed";
      a.done_at = this.now().toISOString();
      if (r.error) a.error = r.error.replace(/[\r\n]+/g, " ").slice(0, 200); else delete a.error;
    });
  }

  /**
   * Recette phase 3 (écart 2): outcome of one attempt of a preventive Stripe action (void / stop / finalize / cancel).
   * - ok → executed;
   * - transient (429, 5xx, network) and attempts left → stays PENDING, next_attempt_at = now + growing delay, steps kept;
   * - otherwise (retries exhausted, or a non-transient 4xx) → needs_human, URGENT, still pending: the server stops calling.
   * Idempotent: an action already executed or handed to a human is never changed by a late attempt.
   */
  recordPreventiveAttempt(id: string, r: { ok: true } | { ok: false; transient: boolean; error: string; step?: number }): Promise<OperatorAction | undefined> {
    return this.tx((data) => {
      const a = (data.operator_actions ?? []).find((x) => x.id === id);
      if (!a || a.status === "executed" || a.needs_human) return a ? { ...a } : undefined;
      const now = this.now();
      if (r.ok) {
        a.status = "executed"; a.done_at = now.toISOString();
        delete a.next_attempt_at; delete a.error;
        return { ...a };
      }
      a.attempts = (a.attempts ?? 0) + 1;
      if (typeof r.step === "number" && r.step > (a.steps_done ?? 0)) a.steps_done = r.step;
      a.error = r.error.replace(/[\r\n]+/g, " ").slice(0, 200);
      a.status = "pending";
      if (r.transient && a.attempts < PREVENTIVE_RETRY.maxAttempts) {
        a.next_attempt_at = new Date(now.getTime() + preventiveRetryDelayMs(a.attempts)).toISOString();
      } else {
        delete a.next_attempt_at;
        a.needs_human = true;
        a.priority = "urgent";
      }
      return { ...a };
    });
  }

  /**
   * Julien 17h27: Stripe refused a request for lack of permission (403) — ONE open human action per endpoint (deduplicated,
   * priority high, never retried by the server). `created` tells the caller whether to alert (first time only).
   */
  recordStripePermissionDenied(o: { method: string; path: string; subscription?: string; /** correctifs rk_test */ orphan_customer?: string }): Promise<{ action: OperatorAction; created: boolean }> {
    return this.tx((data) => {
      const endpoint = `${o.method} ${o.path}`;
      const orphan = o.orphan_customer && /^cus_[A-Za-z0-9]+$/.test(o.orphan_customer) ? o.orphan_customer : undefined;
      const open = (data.operator_actions ?? []).find((x) => x.kind === "fix_stripe_permission" && x.endpoint === endpoint && (x.status === "pending" || x.status === "in_progress"));
      if (open) {
        open.occurrences = (open.occurrences ?? 1) + 1;
        if (orphan && !(open.orphan_customers ?? []).includes(orphan)) (open.orphan_customers ??= []).push(orphan);
        return { action: { ...open }, created: false };
      }
      const a = this.pushAction(data, { kind: "fix_stripe_permission", reason: "stripe_permission_denied", priority: "high", needs_human: true, endpoint, occurrences: 1,
        ...(orphan ? { orphan_customers: [orphan] } : {}),
        options: ["check the restricted key permissions in the Stripe Dashboard (Developers → API keys), never paste the key anywhere", "if the endpoint is out of the V1 scope, keep it refused and report the call"],
        event_id: `stripe_permission:${endpoint}`, ...(o.subscription ? { subscription: o.subscription } : {}) });
      return { action: { ...a }, created: true };
    });
  }

  /**
   * Post-recette f20104a (point 2): Stripe answered 400 invalid_canceled_subscription_fields — the subscription is ALREADY
   * canceled. The action is closed as already resolved (no human, no alert), and the local state converges to canceled.
   * Returns undefined (→ the usual failure path, urgent human) when money was taken on that subscription.
   */
  closePreventiveAlreadyCanceled(id: string): Promise<OperatorAction | undefined> {
    return this.tx((data) => {
      const a = (data.operator_actions ?? []).find((x) => x.id === id);
      if (!a || !a.subscription) return undefined;
      const sub = a.subscription;
      const st = data.stripe_subs?.[sub];
      if (st?.charged || st?.charged_without_consent) return undefined;
      if ((data.operator_actions ?? []).some((x) => x.subscription === sub && x.kind === "refund_and_cancel")) return undefined;
      const now = this.now();
      const nowIso = now.toISOString();
      for (const x of data.operator_actions ?? []) {
        if (x.subscription !== sub || (x.status !== "pending" && x.status !== "in_progress") || x.kind === "refund_and_cancel") continue;
        if (!["stop_trial_charges", "cancel_trial_subscription", "trial_guard_violation", "void_trial_invoice"].includes(x.kind)) continue;
        x.status = "executed"; x.done_at = nowIso; x.closed_by = "stripe_already_canceled";
        delete x.next_attempt_at; delete x.error;
      }
      if (a.status !== "executed") { a.status = "executed"; a.done_at = nowIso; a.closed_by = "stripe_already_canceled"; }
      if (st) { st.status = "canceled"; st.cancel_scheduled = true; }
      const rec = data.subscriptions.find((r) => r.stripe_subscription === sub);
      if (rec && rec.stripe_trial && !rec.paid_at && rec.status === "trialing") {
        rec.status = "canceled";
        const end = rec.trial_end_at && Date.parse(rec.trial_end_at) < now.getTime() ? rec.trial_end_at : nowIso;
        rec.ended_at ??= end;
      }
      return { ...a };
    });
  }

  /**
   * Post-recette f20104a (point 1): a Stripe trial (never paid) whose trial_end is passed has ended, even if Stripe's
   * customer.subscription.deleted has not arrived yet: no new proof, PDFs for TRIAL_PDF_ACCESS_DAYS from trial_end.
   */
  private endTrialLocallyIfDue(rec: SubscriptionRecord): boolean {
    if (!rec.stripe_trial || rec.paid_at || rec.status !== "trialing" || !rec.trial_end_at) return false;
    if (this.now().getTime() < Date.parse(rec.trial_end_at)) return false;
    rec.status = "canceled";
    rec.ended_at = rec.trial_end_at;
    rec.trial_ended_locally_at = this.now().toISOString();
    return true;
  }

  /**
   * Preventive actions whose (re)try time has come (not executed, not handed to a human). `startup`: also the ones never
   * attempted or interrupted (process stopped in the middle of a chain), whatever their next_attempt_at — reconciliation.
   * Otherwise a never-attempted action is only taken when older than `staleMs` (its webhook did not run it).
   */
  duePreventiveActions(kinds: readonly OperatorActionKind[], o: { startup?: boolean; staleMs?: number } = {}): Promise<OperatorAction[]> {
    return this.tx((data) => {
      const now = this.now().getTime();
      const stale = o.staleMs ?? 2 * 60_000;
      return (data.operator_actions ?? []).filter((a) => {
        if (!kinds.includes(a.kind) || a.status !== "pending" || a.needs_human) return false;
        if (o.startup) return true;
        if (typeof a.next_attempt_at === "string") return Date.parse(a.next_attempt_at) <= now;
        return Date.parse(a.at) <= now - stale;
      }).map((a) => ({ ...a }));
    }, false);
  }

  /** Oracle phase 3 (point 3): durable progress of a Stripe chain (steps already done), written after each step. */
  recordPreventiveStep(id: string, stepsDone: number): Promise<void> {
    return this.tx((data) => {
      const a = (data.operator_actions ?? []).find((x) => x.id === id);
      if (a && a.status === "pending" && stepsDone > (a.steps_done ?? 0)) a.steps_done = stepsDone;
    });
  }

  /**
   * Oracle phase 3 (point 6): key-link backlog, for the start-up diagnostic (counts only, no email, no key).
   * queued = unsent, unrevealed, unexpired links (sent when a server with key email resumes its queue);
   * expired_unsent = links that expired before being sent (→ --reissue-key); keys_without_link = open send_key_link actions.
   */
  keyDeliveryBacklog(): Promise<{ queued: number; expired_unsent: number; keys_without_link: number }> {
    return this.tx((data) => {
      const now = this.now().getTime();
      let queued = 0; let expired_unsent = 0;
      for (const d of data.key_deliveries ?? []) {
        if (d.sent_at || d.revealed_at || d.superseded_at) continue;
        if (Date.parse(d.expires_at) > now && d.enc) queued++; else expired_unsent++;
      }
      const keys_without_link = (data.operator_actions ?? []).filter((a) => a.kind === "send_key_link" && (a.status === "pending" || a.status === "in_progress")).length;
      return { queued, expired_unsent, keys_without_link };
    }, false);
  }

  /** Current time of this store's clock (tests inject one). */
  clock(): Date { return this.now(); }

  /** Oracle phase 3 (point 2): was an XVcache mark seen on a signed webhook event for this Stripe object (sub_… / in_…)? */
  xvcacheMarked(id: string | undefined): Promise<boolean> {
    if (!id) return Promise.resolve(false);
    return this.tx((data) => !!data.xvcache_marks?.[id], false);
  }

  /** Correctifs rk_test (point B): language of the client behind a pairing code or a key (read only), to localize errors. */
  clientLang(q: { pairing_code?: string; api_key?: string | null }): Promise<string | undefined> {
    return this.tx((data) => {
      if (q.pairing_code) {
        const p = data.pairings.find((x) => x.code_hash === hashSecret(q.pairing_code!.trim()));
        if (p) return p.lang;
      }
      if (q.api_key) return data.subscriptions.find((s) => s.key_hash === hashSecret(q.api_key!.trim()))?.default_lang;
      return undefined;
    }, false);
  }

  /** Julien 16h23: all trial creations (copies, without the email). */
  trialCreations(): Promise<TrialCreationRecord[]> {
    return this.tx((data) => Object.values(data.trial_creations ?? {}).map((c) => { const { email: _e, ...rest } = c; return { ...rest }; }), false);
  }

  /**
   * Julien 16h23 — step 0: the intent (with its Idempotency-Key) is written BEFORE any Stripe call. Calling it again for the
   * same pairing returns the same intent (same key: Stripe answers the same objects, never a duplicate).
   */
  beginTrialCreation(o: { pairing_code: string; email: string; price_id: string }): Promise<TrialCreationRecord | ToolError> {
    return this.tx((data) => {
      const code_hash = hashSecret(o.pairing_code.trim());
      const p = data.pairings.find((x) => x.code_hash === code_hash);
      if (!p || !p.trial) return toolError("PAIRING_EXPIRED", "Unknown trial request.", false, "Call request_upgrade again with trial=true.");
      const existing = Object.values(data.trial_creations ?? {}).find((c) => c.pairing_hash === code_hash);
      if (existing) return { ...existing };
      const c: TrialCreationRecord = {
        id: "tc_" + randomBytes(8).toString("hex"), pairing_hash: code_hash, idempotency_key: "xvtrial_" + randomBytes(16).toString("hex"),
        trial_ref: checkoutRefFromCodeHash(code_hash), plan_id: p.plan_id, price_id: o.price_id, lang: p.lang, email: o.email.trim(),
        state: "pending", created_at: this.now().toISOString(), attempts: 0, email_hash: trialEmailHash(o.email),
      };
      // Correctifs rk_test: an earlier attempt of the SAME person left a Stripe customer without subscription → reuse it
      // (same customer, never a duplicate). Never another person's customer (email hash), never one already taken over.
      const prior = Object.values(data.trial_creations ?? {}).filter((x) => x.email_hash === c.email_hash && x.customer && !x.subscription
        && !x.customer_reused_by && (x.state === "failed")).sort((a, b) => a.created_at.localeCompare(b.created_at)).pop();
      if (prior) { c.customer = prior.customer; c.customer_reused_from = prior.id; prior.customer_reused_by = c.id; }
      (data.trial_creations ??= {})[c.id] = c;
      return { ...c };
    });
  }

  /** A failed attempt: transient (network, 429, 5xx, response lost) stays pending for a replay with the same key; else failed. */
  failTrialCreation(id: string, o: { transient: boolean; error: string; /** customer Stripe created before the failure */ customer?: string;
    /** the failure is a 403: the orphan customer goes on the fix_stripe_permission action instead of its own action */ permission?: boolean }): Promise<(TrialCreationRecord & { orphan_action?: OperatorAction }) | undefined> {
    return this.tx((data) => {
      const c = data.trial_creations?.[id];
      if (!c || c.state !== "pending") return c ? { ...c } : undefined;
      c.attempts++; c.last_error = o.error.slice(0, 200);
      // Correctifs rk_test: remember the customer Stripe already created (replay / next attempt reuse it; never deleted).
      if (o.customer && /^cus_[A-Za-z0-9]+$/.test(o.customer)) c.customer = o.customer;
      let orphan_action: OperatorAction | undefined;
      if (!o.transient) {
        c.state = "failed"; c.done_at = this.now().toISOString(); delete c.email;
        const p = data.pairings.find((x) => x.code_hash === c.pairing_hash);
        if (p && p.state === "pending") p.state = "refused";
        if (c.customer && !c.subscription && !o.permission) {
          const open = (data.operator_actions ?? []).find((x) => x.kind === "stripe_orphan_customer" && x.customer === c.customer && (x.status === "pending" || x.status === "in_progress"));
          if (!open) orphan_action = { ...this.pushAction(data, { kind: "stripe_orphan_customer", reason: "stripe_orphan_customer", priority: "normal", needs_human: true, customer: c.customer,
            options: ["nothing to do for money: no subscription, no payment method, nothing can be charged",
              "the customer is kept and reused automatically if the same person tries the trial again (same customer, no duplicate)",
              "once the cause is fixed, a human MAY delete it in the Stripe Dashboard; the server never deletes it"],
            event_id: `trial_creation:${id}:orphan_customer` }) };
        }
      }
      return { ...c, ...(orphan_action ? { orphan_action } : {}) };
    });
  }

  private pushAction(data: StoreFile, a: Omit<OperatorAction, "id" | "at" | "owner" | "status" | "due_before" | "event_id"> & { due_before?: string; event_id: string }): OperatorAction {
    const now = this.now().getTime();
    const full: OperatorAction = {
      id: "act_" + randomBytes(8).toString("hex"), at: new Date(now).toISOString(), owner: this.o.operatorOwner ?? OPERATOR_QUEUE_OWNER_DEFAULT, status: "pending",
      due_before: a.due_before ?? new Date(now + (OPERATOR_ACTION_DEADLINE_HOURS[a.kind] ?? 4) * 3600e3).toISOString(), ...a,
    } as OperatorAction;
    (data.operator_actions ??= []).push(full);
    return full;
  }

  /**
   * Julien 16h23 — Stripe answered. The trial is accepted ONLY if Stripe confirms the scheduled cancellation in the creating
   * response (cancel_at_period_end=true, trialing); then the key is minted and its one-time link queued. Otherwise no key:
   * the subscription is cancelled at once (preventive action, urgent) and a human is alerted. Idempotent.
   */
  completeTrialCreation(id: string, res: { customer: string; subscription: string; status: string; cancel_at_period_end: boolean; trial_end?: number; created?: number }): Promise<
    | { ok: true; already?: boolean; delivery?: PendingKeyDelivery; masked_email?: string; operator_actions: OperatorAction[] }
    | { ok: false; operator_actions: OperatorAction[] }> {
    return this.tx(async (data) => {
      const c = data.trial_creations?.[id];
      if (!c) return { ok: false as const, operator_actions: [] };
      if (c.state === "created") return { ok: true as const, already: true, operator_actions: [] };
      const nowIso = this.now().toISOString();
      const subs = (data.stripe_subs ??= {});
      (data.xvcache_marks ??= {})[res.subscription] ??= { at: nowIso, event: `trial_creation:${id}` }; // created by this server, with the XVcache metadata
      c.customer = res.customer; c.subscription = res.subscription; c.attempts++; c.done_at = nowIso;
      const p = data.pairings.find((x) => x.code_hash === c.pairing_hash);
      const prev = subs[res.subscription];
      if (res.cancel_at_period_end !== true || res.status !== "trialing") {
        c.state = "refused_unscheduled"; delete c.email;
        if (p && p.state === "pending") p.state = "refused";
        subs[res.subscription] = { ...prev, status: prev?.status ?? "trialing", at: prev?.at ?? Math.floor(Date.parse(nowIso) / 1000), customer: res.customer, trial_origin: true, cancel_scheduled: false };
        const a = this.pushAction(data, { kind: "cancel_trial_subscription", reason: "trial_cancel_not_scheduled", priority: "urgent", subscription: res.subscription, customer: res.customer, event_id: `trial_creation:${id}` });
        return { ok: false as const, operator_actions: [{ ...a }] };
      }
      c.state = "created";
      // Correctifs rk_test: this customer is no longer an orphan (reused by a created trial).
      for (const x of data.operator_actions ?? []) {
        if (x.kind === "fix_stripe_permission" && x.orphan_customers?.includes(res.customer)) x.orphan_customers = x.orphan_customers.filter((k) => k !== res.customer);
        if (x.kind === "stripe_orphan_customer" && x.customer === res.customer && (x.status === "pending" || x.status === "in_progress")) {
          x.status = "executed"; x.done_at = nowIso; x.closed_by = "customer_reused";
        }
      }
      // Post-recette f20104a (C1bis): the local state is dated by STRIPE (subscription created), never by the replay time, so
      // events created after the subscription (deleted, « Ne pas annuler »…) are never judged stale.
      subs[res.subscription] = { ...prev, status: prev?.status ?? "trialing", at: prev?.at ?? res.created ?? 0, customer: res.customer,
        trial_origin: true, cancel_scheduled: prev?.cancel_confirmed_once && prev.cancel_scheduled === false ? false : true, cancel_confirmed_once: true };
      const email = c.email ?? "";
      if (isEmail(email)) touchInboundProspectingIfExists(data, email, nowIso);
      delete c.email;
      const api_key = newSecret("xvc_", 32);
      // Stripe's deleted may have arrived BEFORE the (replayed) response: the key is then born ended, never "trialing".
      const alreadyCanceled = prev?.status === "canceled";
      const rec = this.newRecord(api_key, { plan_id: c.plan_id, quota: null, status: alreadyCanceled ? "canceled" : "trialing", default_lang: c.lang });
      rec.stripe_customer = res.customer; rec.stripe_subscription = res.subscription; rec.stripe_trial = true;
      if (alreadyCanceled) rec.ended_at = prev!.at > 0 ? new Date(prev!.at * 1000).toISOString() : nowIso;
      if (typeof res.trial_end === "number") rec.trial_end_at = new Date(res.trial_end * 1000).toISOString();
      this.endTrialLocallyIfDue(rec);
      if (isEmail(email)) rec.email = email;
      data.subscriptions.push(rec);
      if (p) { p.state = "active"; p.key_hash = rec.key_hash; }
      const delivery = rec.email && this.keyDeliveryEnabled ? this.newDelivery(data, api_key, rec.key_hash, rec.email, c.lang, await this.getWrapKey(), `trial_creation:${id}`) : undefined;
      const actions = delivery ? [] : [{ ...this.pushAction(data, { kind: "send_key_link", reason: "key_delivery_unavailable", priority: "high", subscription: res.subscription, customer: res.customer, event_id: `trial_creation:${id}` }) }];
      return { ok: true as const, ...(delivery ? { delivery } : {}), ...(rec.email ? { masked_email: maskEmail(rec.email) } : {}), operator_actions: actions };
    });
  }

  /**
   * Julien 16h23 — at startup and on the periodic timer: pending creations to replay (same Idempotency-Key) while the key is
   * still kept by Stripe; older ones are never replayed (a replay could create a duplicate) → "unconfirmed" + URGENT human.
   */
  async trialCreationsToResume(): Promise<{ pending: TrialCreationRecord[]; unconfirmed: OperatorAction[] }> {
    const any = await this.tx((data) => Object.values(data.trial_creations ?? {}).some((c) => c.state === "pending"), false);
    if (!any) return { pending: [], unconfirmed: [] };
    return this.tx((data) => {
      const now = this.now().getTime();
      const pending: TrialCreationRecord[] = [];
      const unconfirmed: OperatorAction[] = [];
      for (const c of Object.values(data.trial_creations ?? {})) {
        if (c.state !== "pending") continue;
        if (now - Date.parse(c.created_at) <= TRIAL_CREATION_REPLAY_MAX_MS) { pending.push({ ...c }); continue; }
        c.state = "unconfirmed"; c.done_at = new Date(now).toISOString(); delete c.email;
        unconfirmed.push({ ...this.pushAction(data, { kind: "trial_guard_violation", reason: "trial_creation_unconfirmed", priority: "urgent", needs_human: true,
          options: [...TRIAL_GUARD_VIOLATION_OPTIONS], event_id: `trial_creation:${c.id}` }) });
      }
      return { pending, unconfirmed };
    });
  }

  /** Julien 16h08: did a Stripe event confirm that Stripe will cancel this trial by itself at its end? */
  trialCancelScheduled(sub: string): Promise<boolean> {
    return this.tx((data) => data.stripe_subs?.[sub]?.cancel_scheduled === true, false);
  }

  /**
   * Julien 16h08 — guard: every trial still running WITHOUT a cancellation confirmed by Stripe, TRIAL_CANCEL_CONFIRM_MS after
   * the server asked for it (or with no request at all, e.g. data from an older version), gets ONE urgent human action
   * (trial_guard_violation / trial_cancel_not_scheduled). Run at startup and with the periodic preventive timer. Idempotent.
   */
  async trialCancelGuardSweep(): Promise<OperatorAction[]> {
    const due = (data: StoreFile, now: number): [string, StripeSubState][] => {
      const acts = data.operator_actions ?? [];
      return Object.entries(data.stripe_subs ?? {}).filter(([sub, st]) => {
        if (!st.trial_origin || st.status !== "trialing" || st.charged || st.charged_without_consent || st.cancel_scheduled) return false;
        if (acts.some((a) => a.subscription === sub && a.kind === "trial_guard_violation" && a.reason === "trial_cancel_not_scheduled")) return false;
        const arm = acts.find((a) => a.subscription === sub && a.kind === "stop_trial_charges" && a.reason === "trial_cancel_not_scheduled");
        return !(arm && now - Date.parse(arm.at) < TRIAL_CANCEL_CONFIRM_MS);
      });
    };
    // Read first: the periodic timer must not rewrite the store file when there is nothing to flag.
    if (!(await this.tx((data) => due(data, this.now().getTime()).length, false))) return [];
    return this.tx((data) => {
      const now = this.now().getTime();
      const out: OperatorAction[] = [];
      const acts = (data.operator_actions ??= []);
      for (const [sub, st] of due(data, now)) {
        const a: OperatorAction = {
          id: "act_" + randomBytes(8).toString("hex"), at: new Date(now).toISOString(), kind: "trial_guard_violation", reason: "trial_cancel_not_scheduled",
          priority: "urgent", owner: this.o.operatorOwner ?? OPERATOR_QUEUE_OWNER_DEFAULT,
          due_before: new Date(now + (OPERATOR_ACTION_DEADLINE_HOURS.trial_guard_violation ?? 4) * 3600e3).toISOString(),
          options: [...TRIAL_GUARD_VIOLATION_OPTIONS], event_id: "trial_cancel_guard_sweep", status: "pending", needs_human: true,
          subscription: sub, ...(st.customer ? { customer: st.customer } : {}),
        };
        acts.push(a);
        out.push({ ...a });
      }
      return out;
    });
  }

  /** Oracle phase 3 (point 1): open actions a human must see again at every start (urgent, handed to a human, or money). */
  openActionsToAnnounce(): Promise<OperatorAction[]> {
    return this.tx((data) => (data.operator_actions ?? []).filter((a) => (a.status === "pending" || a.status === "in_progress")
      && (a.priority === "urgent" || a.needs_human || a.kind === "refund_and_cancel")).map((a) => ({ ...a })), false);
  }

  /**
   * Oracle phase 3 (point 4): state of a server Checkout Session as known from the webhooks already received (no Stripe
   * read). pending = nothing terminal yet; paid / trial = completed and accepted; failed = expired or async payment failed;
   * refused = completed but refused (price check, seats full…): no key, refund by a human; unknown = not a session we created.
   */
  checkoutSessionStatus(session: string | undefined): Promise<"pending" | "paid" | "trial" | "failed" | "refused" | "unknown"> {
    if (!session) return Promise.resolve("unknown" as const);
    return this.tx((data) => {
      const ss = data.server_sessions?.[session];
      if (!ss) return "unknown" as const;
      if (ss.state === "expired" || ss.state === "async_payment_failed") return "failed" as const;
      const p = ss.pairing_hash ? data.pairings.find((x) => x.code_hash === ss.pairing_hash) : undefined;
      const refusedAction = (data.operator_actions ?? []).some((a) => a.session === session && a.kind === "refund_and_cancel");
      if (refusedAction || (p && (p.state === "refused" || p.state === "seats_full" || p.state === "trial_refused"))) return "refused" as const;
      if (ss.state === "completed") return ss.trial ? "trial" as const : "paid" as const;
      return "pending" as const;
    }, false);
  }

  /**
   * 0.4.1: what /checkout/done may show about a session, from the LOCAL state written by the signed webhook (no provider
   * read). Never a key, a token, an identifier or a full address: only the plan, the amount really paid (VAT included, when
   * the webhook reported it), the language chosen at consent, the masked address and the state of the key email.
   */
  checkoutSessionSummary(session: string | undefined): Promise<{ state: "pending" | "paid" | "trial" | "failed" | "refused" | "unknown"; plan_id?: string; lang?: string;
    amount_total?: number; currency?: string; masked_email?: string; key_status?: NonNullable<SubscriptionView["key_delivery"]>["status"] }> {
    if (!session) return Promise.resolve({ state: "unknown" as const });
    return this.tx((data) => {
      const ss = data.server_sessions?.[session];
      if (!ss) return { state: "unknown" as const };
      const p = ss.pairing_hash ? data.pairings.find((x) => x.code_hash === ss.pairing_hash) : undefined;
      const state = (() => {
        if (ss.state === "expired" || ss.state === "async_payment_failed") return "failed" as const;
        const refusedAction = (data.operator_actions ?? []).some((a) => a.session === session && a.kind === "refund_and_cancel");
        if (refusedAction || (p && (p.state === "refused" || p.state === "seats_full" || p.state === "trial_refused"))) return "refused" as const;
        if (ss.state === "completed") return ss.trial ? "trial" as const : "paid" as const;
        return "pending" as const;
      })();
      const out: { state: typeof state; plan_id?: string; lang?: string; amount_total?: number; currency?: string; masked_email?: string; key_status?: NonNullable<SubscriptionView["key_delivery"]>["status"] } = { state, plan_id: ss.plan_id };
      if (p?.lang) out.lang = p.lang;
      if (state === "paid" || state === "trial") {
        if (typeof ss.amount_total === "number" && ss.currency) { out.amount_total = ss.amount_total; out.currency = ss.currency; }
        const rec = p?.key_hash ? data.subscriptions.find((r) => r.key_hash === p.key_hash) : ss.key_hash ? data.subscriptions.find((r) => r.key_hash === ss.key_hash) : undefined;
        if (rec) {
          if (rec.email) out.masked_email = maskEmail(rec.email);
          out.key_status = this.keyDeliveryView(data, rec).status;
        }
      }
      return out;
    }, false);
  }

  /**
   * Recette phase 3 (écart 9): does this store know the Stripe object (a pairing reference, a server session, a
   * subscription it has seen, a key, a seat or an action)? Used to ignore objects created OUTSIDE XVcache on the account.
   */
  knowsBillingObject(o: { ref?: string | null; session?: string; subscription?: string }): Promise<boolean> {
    return this.tx((data) => {
      if (o.ref && data.pairings.some((p) => checkoutRefFromCodeHash(p.code_hash) === o.ref)) return true;
      if (o.session && data.server_sessions?.[o.session]) return true;
      const sub = o.subscription;
      if (!sub) return false;
      return !!data.stripe_subs?.[sub] || data.subscriptions.some((r) => r.stripe_subscription === sub)
        || !!data.launch_seats?.holders?.[sub] || (data.operator_actions ?? []).some((a) => a.subscription === sub);
    }, false);
  }

  /** Price ids of a Stripe subscription, as last seen in customer.subscription.* events (undefined if unknown). */
  subscriptionPriceIds(sub: string | null | undefined): Promise<string[] | undefined> {
    if (!sub) return Promise.resolve(undefined);
    return this.tx((data) => data.stripe_subs?.[sub]?.price_ids, false);
  }

  /** V1: launch seats taken / left (no personal data). */
  launchSeats(): Promise<LaunchSeatsView> {
    return this.tx((data) => {
      this.releaseExpiredTermsHoldsSync(data, this.now());
      const max = this.o.launchSeatsMax ?? LAUNCH_SEATS_MAX;
      const held = Object.keys(data.launch_seats?.holders ?? {}).length;
      const reserved = this.openReservations(data);
      return { max, held, reserved, available: Math.max(0, max - held - reserved), overflow: (data.launch_seats?.overflow ?? []).length };
    });
  }

  /** Arbitrage (a): open short reservations (never expired by the clock: only by a terminal Stripe event). */
  private openReservations(data: StoreFile): number {
    return Object.values(data.launch_reservations ?? {}).filter((r) => r.state === "open").length;
  }
  private seatsUsed(data: StoreFile): number {
    this.releaseExpiredTermsHoldsSync(data, this.now());
    return Object.keys(data.launch_seats?.holders ?? {}).length + this.openReservations(data);
  }
  private newReservation(data: StoreFile, purpose: LaunchReservation["purpose"]): LaunchReservation {
    const r: LaunchReservation = { id: "rsv_" + randomBytes(9).toString("hex"), created_at: this.now().toISOString(), state: "open", purpose };
    (data.launch_reservations ??= {})[r.id] = r;
    return r;
  }
  get serverCheckoutOnly(): boolean { return (this.o.checkoutOrigin ?? (SERVER_CHECKOUT_REQUIRED ? "server_session_only" : "legacy_any")) === "server_session_only"; }

  /** Arbitrage (a): the server created the Checkout Session → register it (only such sessions mint keys). */
  registerServerSession(o: { session_id: string; expires_at: string; plan_id: string; trial: boolean; purpose: ServerSessionRecord["purpose"];
    pairing_code?: string; key_hash?: string; reservation_id?: string; converts_subscription?: string; consent_essentiel?: boolean }): Promise<{ ok: true }> {
    return this.tx((data) => {
      const rec: ServerSessionRecord = {
        session_id: o.session_id, created_at: this.now().toISOString(), expires_at: o.expires_at, plan_id: o.plan_id, trial: o.trial, purpose: o.purpose, state: "open",
        ...(o.pairing_code ? { pairing_hash: hashSecret(o.pairing_code.trim()) } : {}), ...(o.key_hash ? { key_hash: o.key_hash } : {}),
        ...(o.reservation_id ? { reservation_id: o.reservation_id } : {}), ...(o.converts_subscription ? { converts_subscription: o.converts_subscription } : {}),
        ...(o.consent_essentiel ? { consent_essentiel: true } : {}),
      };
      (data.server_sessions ??= {})[o.session_id] = rec;
      const r = o.reservation_id ? data.launch_reservations?.[o.reservation_id] : undefined;
      if (r) { r.session_id = o.session_id; r.session_expires_at = o.expires_at; }
      return { ok: true as const };
    });
  }

  /** Stripe refused / was unreachable: NO session exists, so the reservation can be released safely. */
  releaseReservationWithoutSession(reservation_id: string): Promise<boolean> {
    return this.tx((data) => {
      const r = data.launch_reservations?.[reservation_id];
      if (!r || r.state !== "open" || r.session_id) return false;
      r.state = "released"; r.released_at = this.now().toISOString(); r.release_reason = "session_create_failed";
      return true;
    });
  }

  /** Server session of a pairing (reservation id included) — for the billing provider. */
  pairingReservation(pairing_code: string): Promise<{ plan_id: string; trial: boolean; reservation_id?: string; lang: string } | undefined> {
    return this.tx((data) => {
      const p = data.pairings.find((x) => x.code_hash === hashSecret(pairing_code.trim()));
      return p ? { plan_id: p.plan_id, trial: p.trial === true, lang: p.lang, ...(p.reservation_id ? { reservation_id: p.reservation_id } : {}) } : undefined;
    }, false);
  }

  private wrapKey: Buffer | null = null;

  currentTime(): Date {
    return this.now();
  }

  get keyDeliveryEnabled(): boolean {
    return typeof this.o.keyDeliveryTtlMs === "number" && this.o.keyDeliveryTtlMs > 0;
  }

  wrapKeyPath(): string {
    return path.join(path.dirname(this.file), DELIVERY_WRAP_FILE);
  }

  /**
   * Server-side wrapping key for pending delivery tokens. Created once (32 random bytes, mode 0600).
   * The store file alone still does not reveal the API key or the link token.
   */
  async getWrapKey(): Promise<Buffer> {
    if (this.wrapKey) return this.wrapKey;
    const dest = this.wrapKeyPath();
    try {
      const buf = await fs.readFile(dest);
      if (buf.length !== 32) throw new Error("delivery wrap key has an unexpected length");
      this.wrapKey = buf;
      return buf;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const key = randomBytes(32);
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    const fh = await fs.open(tmp, "w", 0o600);
    try {
      await fh.write(key);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsyncRename(tmp, dest);
    this.wrapKey = key;
    return key;
  }

  /** Inside a transaction: create the one-time link for a freshly minted key. */
  private newDelivery(data: StoreFile, api_key: string, key_hash: string, email: string, lang: string, wrap: Buffer, event_id?: string): PendingKeyDelivery {
    const token = randomBytes(32).toString("base64url");
    const token_hash = hashSecret(token);
    const created = this.now();
    const expires_at = new Date(created.getTime() + (this.o.keyDeliveryTtlMs ?? KEY_DELIVERY_TTL_MS)).toISOString();
    data.key_deliveries ??= [];
    data.key_deliveries = data.key_deliveries.filter((d) => Date.parse(d.expires_at) > created.getTime() - DELIVERY_KEEP_MS);
    const sub = data.subscriptions.find((x) => x.key_hash === key_hash);
    const trial = sub?.status === "trialing" || sub?.stripe_trial === true;
    const trial_end = sub?.trial_end_at ?? sub?.expires_at;
    data.key_deliveries.push({
      token_hash, key_hash, email, lang,
      created_at: created.toISOString(), expires_at,
      enc: sealKey(api_key, token, token_hash),
      token_wrap: sealWith(wrap, token, token_hash),
      ...(event_id ? { event_id } : {}),
      ...(trial ? { trial: true, ...(trial_end ? { trial_end } : {}) } : {}),
    });
    return { token, token_hash, email, lang, expires_at, ...(trial ? { trial: true as const, ...(trial_end ? { trial_end } : {}) } : {}) };
  }

  private unwrapDelivery(d: KeyDeliveryRecord, wrap: Buffer | null): PendingKeyDelivery | undefined {
    if (!d.token_wrap || !wrap || d.revealed_at || !d.enc) return undefined;
    if (Date.parse(d.expires_at) <= this.now().getTime()) return undefined;
    try {
      const token = openWith(wrap, d.token_wrap, d.token_hash);
      if (hashSecret(token) !== d.token_hash) return undefined;
      return { token, token_hash: d.token_hash, email: d.email, lang: d.lang, expires_at: d.expires_at, ...(d.trial ? { trial: true as const, ...(d.trial_end ? { trial_end: d.trial_end } : {}) } : {}) };
    } catch {
      return undefined;
    }
  }

  private clearDeliverySecrets(d: KeyDeliveryRecord): void {
    delete d.enc;
    delete d.token_wrap;
  }

  /** Unsent, unrevealed, unexpired deliveries whose link token can be recovered after a restart. */
  listRecoverableDeliveries(): Promise<PendingKeyDelivery[]> {
    return this.tx(async (data) => {
      const wrap = this.wrapKey ?? await this.getWrapKey().catch(() => null);
      const out: PendingKeyDelivery[] = [];
      for (const d of data.key_deliveries ?? []) {
        if (d.sent_at || d.revealed_at) continue;
        const rec = this.unwrapDelivery(d, wrap);
        if (rec) out.push(rec);
      }
      return out;
    }, false);
  }

  /**
   * Fallback when a pending delivery cannot be unwrapped (legacy record, wrap key lost).
   * If the pairing still holds api_key_once, a new link is sealed for the same key.
   * Otherwise a new key is minted, the unrevealed previous key is revoked, and pairing
   * / delivery are updated (rotation of an undelivered key only).
   */
  recoverOrRotateDelivery(token_hash: string): Promise<PendingKeyDelivery | undefined> {
    return this.tx(async (data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === token_hash);
      if (!d || d.revealed_at) return undefined;
      const wrap = await this.getWrapKey();
      const existing = this.unwrapDelivery(d, wrap);
      if (existing) return existing;
      const pairing = data.pairings.find((p) => p.key_hash === d.key_hash);
      let api_key = pairing?.api_key_once; // legacy stores only
      if (pairing) delete pairing.api_key_once;
      if (!api_key) {
        const rec = data.subscriptions.find((s) => s.key_hash === d.key_hash);
        if (!rec) return undefined;
        api_key = newSecret("xvc_", 32);
        rec.key_hash = hashSecret(api_key);
        rec.key_hint = api_key.slice(-4);
        if (pairing) pairing.key_hash = rec.key_hash;
        d.key_hash = rec.key_hash;
      }
      this.clearDeliverySecrets(d);
      const fresh = this.newDelivery(data, api_key, d.key_hash, d.email, d.lang, wrap, d.event_id);
      const added = data.key_deliveries!.pop();
      if (added) Object.assign(d, added, { sent_at: undefined, send_error: undefined, revealed_at: undefined });
      return fresh;
    });
  }

  /** State of a delivery link, without consuming it (GET page; mail scanners may open links). */
  deliveryState(token: string): Promise<{ state: DeliveryState; lang: string; expires_at?: string; trial?: boolean; terms_accepted?: boolean; email?: string }> {
    return this.tx((data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === hashSecret(token));
      if (!d) return { state: "unknown" as const, lang: "en" };
      if (d.revealed_at) return { state: "revealed" as const, lang: d.lang };
      if (!d.enc || Date.parse(d.expires_at) <= this.now().getTime()) return { state: "expired" as const, lang: d.lang };
      return { state: "valid" as const, lang: d.lang, expires_at: d.expires_at, trial: d.trial === true, terms_accepted: !!d.trial_terms_acceptance, ...(d.email ? { email: d.email } : {}) };
    }, false);
  }

  /** G-E1: record the trial Terms checkbox (date, time, CGV version, email, company name, optional phone, marketing opt-out). Idempotent if already recorded. */
  recordTrialTermsAcceptance(token: string, o: { terms_version?: string | null; organisation?: string; phone?: string; marketing_opt_out?: boolean } = {}): Promise<{ ok: true; acceptance: TrialTermsAcceptance } | { ok: false; state: Exclude<DeliveryState, "valid">; lang: string }> {
    return this.tx((data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === hashSecret(token));
      if (!d) return { ok: false as const, state: "unknown" as const, lang: "en" };
      if (d.revealed_at) return { ok: false as const, state: "revealed" as const, lang: d.lang };
      if (!d.enc || Date.parse(d.expires_at) <= this.now().getTime()) return { ok: false as const, state: "expired" as const, lang: d.lang };
      if (!d.trial_terms_acceptance) {
        const organisation = (o.organisation ?? "").trim();
        if (!organisation) return { ok: false as const, state: "organisation_required" as const, lang: d.lang };
        if (!isOptionalPhoneValid(o.phone)) return { ok: false as const, state: "phone_invalid" as const, lang: d.lang };
        const at = this.now().toISOString();
        d.trial_terms_acceptance = buildTrialTermsAcceptance(d, { ...o, organisation }, at);
        rememberMarketingChoice(data, d.email, d.trial_terms_acceptance, at, d.lang);
      }
      return { ok: true as const, acceptance: d.trial_terms_acceptance };
    });
  }

  /**
   * Reveal the key ONCE (POST from the page): decrypts, then erases the ciphertext.
   * G-E1: a trial key is not shown until Terms acceptance is recorded (date, time, version, email).
   * Pass acceptTrialTerms: true (key-link checkbox, or a test) to record it in the same transaction.
   */
  revealDeliveredKey(token: string, o: { acceptTrialTerms?: boolean; terms_version?: string | null; organisation?: string; phone?: string; marketing_opt_out?: boolean } = {}): Promise<{ ok: true; api_key: string; lang: string; key_hint: string; trial_terms_acceptance?: TrialTermsAcceptance } | { ok: false; state: Exclude<DeliveryState, "valid">; lang: string }> {
    return this.tx((data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === hashSecret(token));
      if (!d) return { ok: false as const, state: "unknown" as const, lang: "en" };
      if (d.revealed_at) return { ok: false as const, state: "revealed" as const, lang: d.lang };
      if (!d.enc || Date.parse(d.expires_at) <= this.now().getTime()) {
        this.clearDeliverySecrets(d);
        return { ok: false as const, state: "expired" as const, lang: d.lang };
      }
      if (d.trial === true) {
        if (o.acceptTrialTerms === true && !d.trial_terms_acceptance) {
          const organisation = (o.organisation ?? "").trim();
          if (!organisation) return { ok: false as const, state: "organisation_required" as const, lang: d.lang };
          if (!isOptionalPhoneValid(o.phone)) return { ok: false as const, state: "phone_invalid" as const, lang: d.lang };
          const at = this.now().toISOString();
          d.trial_terms_acceptance = buildTrialTermsAcceptance(d, { ...o, organisation }, at);
          rememberMarketingChoice(data, d.email, d.trial_terms_acceptance, at, d.lang);
        }
        if (!d.trial_terms_acceptance) return { ok: false as const, state: "terms_not_accepted" as const, lang: d.lang };
      }
      const api_key = openKey(d.enc, token, d.token_hash);
      this.clearDeliverySecrets(d);
      d.revealed_at = this.now().toISOString();
      return { ok: true as const, api_key, lang: d.lang, key_hint: api_key.slice(-4), ...(d.trial_terms_acceptance ? { trial_terms_acceptance: d.trial_terms_acceptance } : {}) };
    });
  }

  /** True once the link email was accepted by the mailer (or the key was already revealed). */
  deliveryAlreadySent(token_hash: string): Promise<boolean> {
    return this.tx((data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === token_hash);
      return !!d && !!(d.sent_at || d.revealed_at);
    }, false);
  }

  /** Record the outcome of the email send (no address, no token in the error text). */
  markDeliverySent(token_hash: string, r: { ok: boolean; error?: string }): Promise<void> {
    return this.tx((data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === token_hash);
      if (!d) return;
      if (r.ok) { d.sent_at = this.now().toISOString(); delete d.send_error; } else d.send_error = (r.error ?? "send failed").slice(0, 200);
    });
  }

  isMarketingOpposed(email: string): Promise<boolean> {
    const email_hash = contactEmailHash(email);
    return this.tx((data) => {
      if ((data.marketing_opposition ?? []).some((x) => x.email_hash === email_hash)) return true;
      return (data.key_deliveries ?? []).some((d) => d.trial_terms_acceptance?.marketing_opt_out === true && contactEmailHash(d.trial_terms_acceptance.email || d.email) === email_hash);
    }, false);
  }

  addMarketingOpposition(email: string, source: MarketingOppositionSource = "list"): Promise<void> {
    const email_hash = contactEmailHash(email);
    const at = this.now().toISOString();
    return this.tx((data) => {
      data.marketing_opposition ??= [];
      if (!data.marketing_opposition.some((x) => x.email_hash === email_hash)) {
        data.marketing_opposition.push({ email_hash, at, source });
      }
      data.prospecting = (data.prospecting ?? []).filter((x) => x.email_hash !== email_hash);
    });
  }

  /** Inbound contact only (reply, request, new trial, acceptance). Never call this from an outbound commercial send (G5). */
  recordProspectingContact(email: string, at?: Date, extra?: { organisation?: string; phone?: string; lang?: string }): Promise<void> {
    const when = (at ?? this.now()).toISOString();
    return this.tx((data) => {
      upsertInboundProspecting(data, { email, ...extra }, when);
    });
  }

  addMarketingOppositionByHash(email_hash: string, source: MarketingOppositionSource = "list"): Promise<void> {
    const at = this.now().toISOString();
    return this.tx((data) => {
      data.marketing_opposition ??= [];
      if (!data.marketing_opposition.some((x) => x.email_hash === email_hash)) {
        data.marketing_opposition.push({ email_hash, at, source });
      }
      data.prospecting = (data.prospecting ?? []).filter((x) => x.email_hash !== email_hash);
    });
  }

  async issueUnsubscribeToken(email: string, lang?: string): Promise<string> {
    const key = await this.getWrapKey();
    const payload = Buffer.from(JSON.stringify({ h: contactEmailHash(email), l: lang === "fr" ? "fr" : "en", v: 1 }), "utf8").toString("base64url");
    const sig = createHmac("sha256", key).update("unsubscribe:" + payload).digest("base64url");
    return `${payload}.${sig}`;
  }

  async verifyUnsubscribeToken(token: string): Promise<{ ok: true; email_hash: string; lang: string } | { ok: false }> {
    const i = token.lastIndexOf(".");
    if (i <= 0) return { ok: false };
    const payload = token.slice(0, i);
    const sig = token.slice(i + 1);
    const key = await this.getWrapKey();
    const expected = createHmac("sha256", key).update("unsubscribe:" + payload).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
    try {
      const o = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { h?: string; l?: string; v?: number };
      if (typeof o.h !== "string" || !/^[0-9a-f]{64}$/.test(o.h)) return { ok: false };
      return { ok: true, email_hash: o.h, lang: o.l === "fr" ? "fr" : "en" };
    } catch {
      return { ok: false };
    }
  }

  async consumeUnsubscribeToken(token: string): Promise<{ ok: true; email_hash: string; lang: string } | { ok: false }> {
    const v = await this.verifyUnsubscribeToken(token);
    if (!v.ok) return v;
    await this.addMarketingOppositionByHash(v.email_hash, "unsubscribe");
    return v;
  }

  listProspecting(): Promise<ProspectingRecord[]> {
    return this.tx((data) => [...(data.prospecting ?? [])], false);
  }

  listMarketingOpposition(): Promise<MarketingOppositionRecord[]> {
    return this.tx((data) => [...(data.marketing_opposition ?? [])], false);
  }

  /**
   * Purge expired personal data (G3):
   * - 6 months after the trial ends: operational trial data including the delivery email
   *   (the acceptance proof and the prospecting record are kept);
   * - 5 years after acceptance: the Terms-acceptance proof;
   * - 3 years after the last inbound contact: the prospecting record.
   * The opposition list is kept so an objection continues to be honoured.
   * Also releases launch-seat holds whose 2 Paris business days have elapsed (G7).
   */
  purgeExpiredPersonalData(now?: Date): Promise<{ purged_prospecting: number; purged_trial_data: number; purged_acceptance: number; released_terms_holds: number }> {
    const at = now ?? this.now();
    return this.tx((data) => {
      const released_terms_holds = this.releaseExpiredTermsHoldsSync(data, at);
      let purged_prospecting = 0, purged_trial_data = 0, purged_acceptance = 0;
      const kept: ProspectingRecord[] = [];
      for (const row of data.prospecting ?? []) {
        if (at.getTime() >= addCalendarYears(new Date(prospectingLastInbound(row)), PROSPECTING_DATA_RETENTION_YEARS).getTime()) {
          purged_prospecting += 1;
        } else kept.push(row);
      }
      data.prospecting = kept;
      for (const d of data.key_deliveries ?? []) {
        if (d.trial !== true) continue;
        const end = d.trial_end || d.created_at;
        if (end && at.getTime() >= addCalendarMonths(new Date(end), TRIAL_DATA_RETENTION_MONTHS).getTime()) {
          let changed = false;
          if (d.trial_terms_acceptance?.phone) {
            delete d.trial_terms_acceptance.phone;
            changed = true;
          }
          if (d.email) {
            // Operational delivery address: not part of the 5-year proof (the proof keeps its own email copy).
            d.email = "";
            changed = true;
          }
          if (changed || !d.trial_data_purged_at) {
            d.trial_data_purged_at = at.toISOString();
            purged_trial_data += 1;
          }
        }
        const acc = d.trial_terms_acceptance;
        if (acc && at.getTime() >= addCalendarYears(new Date(acc.at), TRIAL_TERMS_ACCEPTANCE_RETENTION_YEARS).getTime()) {
          delete d.trial_terms_acceptance;
          purged_acceptance += 1;
        }
      }
      return { purged_prospecting, purged_trial_data, purged_acceptance, released_terms_holds };
    });
  }

  releaseExpiredTermsHolds(now?: Date): Promise<{ released: number }> {
    const at = now ?? this.now();
    return this.tx((data) => ({ released: this.releaseExpiredTermsHoldsSync(data, at) }));
  }

  private releaseExpiredTermsHoldsSync(data: StoreFile, at: Date): number {
    let released = 0;
    for (const r of Object.values(data.launch_reservations ?? {})) {
      if (r.state !== "open" || !r.terms_hold_until) continue;
      if (at.getTime() >= Date.parse(r.terms_hold_until)) {
        r.state = "released";
        r.released_at = at.toISOString();
        r.release_reason = "terms_hold_expired";
        released += 1;
      }
    }
    return released;
  }

  private holdReservationForTerms(data: StoreFile, reservationId: string | undefined, from: Date): void {
    const r = reservationId ? data.launch_reservations?.[reservationId] : undefined;
    if (!r || r.state !== "open") return;
    if (!r.terms_hold_until) {
      r.terms_hold_until = addBusinessDaysParis(from, TERMS_NOT_ACCEPTED_SEAT_HOLD_BUSINESS_DAYS).toISOString();
    }
  }

  private async load(): Promise<StoreFile> {
    try {
      return JSON.parse(await fs.readFile(this.file, "utf8")) as StoreFile;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, subscriptions: [], pairings: [] };
      throw e;
    }
  }

  private async save(data: StoreFile): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const fh = await fs.open(tmp, "w", 0o600);
    try {
      await fh.writeFile(JSON.stringify(data, null, 2), "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsyncRename(tmp, this.file);
  }

  /** Serialise read-modify-write cycles. */
  private tx<T>(fn: (data: StoreFile) => Promise<T> | T, write = true): Promise<T> {
    const run = this.chain.then(async () => {
      const data = await this.load();
      const out = await fn(data);
      if (write) await this.save(data);
      return out;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private rollPeriod(rec: SubscriptionRecord): void {
    const start = monthStart(this.now()).toISOString();
    if (rec.period_start !== start) {
      rec.period_start = start;
      rec.used = 0;
    }
  }

  private newRecord(api_key: string, o: { plan_id: string; quota: number | null; status: SubscriptionStatus; default_lang?: string }): SubscriptionRecord {
    return {
      key_hash: hashSecret(api_key),
      key_hint: api_key.slice(-4),
      plan_id: o.plan_id,
      status: o.status,
      quota: o.quota,
      period_start: monthStart(this.now()).toISOString(),
      used: 0,
      default_lang: o.default_lang ?? "en",
      created_at: this.now().toISOString(),
      total_certified: 0,
    };
  }

  /** Operator / tests: mint an API key directly (no billing). The plain key is returned once. */
  createApiKey(o: { plan_id: string; quota: number | null; status: SubscriptionStatus; default_lang?: string; ended_at?: string }): Promise<{ api_key: string; key_hash: string }> {
    return this.tx((data) => {
      const api_key = newSecret("xvc_", 32);
      const rec = this.newRecord(api_key, o);
      if (o.ended_at) rec.ended_at = o.ended_at;
      data.subscriptions.push(rec);
      return { api_key, key_hash: rec.key_hash };
    });
  }

  /** Tests / operator: change status and optional ended_at of an existing record. */
  setSubscriptionState(key_hash: string, patch: { status?: SubscriptionStatus; ended_at?: string | null }): Promise<SubscriptionRecord | null> {
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === key_hash);
      if (!rec) return null;
      if (patch.status !== undefined) rec.status = patch.status;
      if (patch.ended_at === null) delete rec.ended_at;
      else if (patch.ended_at !== undefined) rec.ended_at = patch.ended_at;
      if ((rec.status === "past_due" || rec.status === "canceled") && !rec.ended_at) rec.ended_at = this.now().toISOString();
      if (rec.status === "active" || rec.status === "trialing") delete rec.ended_at;
      return rec;
    });
  }

  /** True for a trial key ("trialing" + expires_at) whose end date is reached. Keys without expires_at never expire. */
  isTrialExpired(rec: SubscriptionRecord): boolean {
    return rec.status === "trialing" && typeof rec.expires_at === "string" && Date.parse(rec.expires_at) <= this.now().getTime();
  }

  /**
   * Read access (get_report_pdf, get_usage) for a trial key that has ended (expired, or revoked by the operator):
   * allowed for TRIAL_PDF_GRACE_MS after the end. Only for trial keys (records with expires_at); paid keys are unchanged (A4).
   */
  trialReadAllowed(rec: SubscriptionRecord): boolean {
    if (!rec.expires_at) return false;
    const ends = [Date.parse(rec.expires_at), rec.revoked_at ? Date.parse(rec.revoked_at) : Infinity].filter(Number.isFinite);
    const end = Math.min(...ends);
    const graceMs = (this.o.trialPdfAccessDays ?? TRIAL_PDF_ACCESS_DAYS) * 24 * 3600 * 1000;
    return this.now().getTime() < end + graceMs;
  }

  /** Operator: mint a trial key (status trialing, expires after `days`). The plain key is returned ONCE, never stored. */
  createTrialKey(o: { days?: number; quota?: number | null; note?: string; default_lang?: string } = {}): Promise<{ api_key: string; id: string; expires_at: string; quota: number | null }> {
    const days = o.days ?? DEFAULT_TRIAL_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > 90) return Promise.reject(new Error("--days must be an integer between 1 and 90"));
    const quota = o.quota === undefined ? DEFAULT_TRIAL_QUOTA : o.quota;
    if (quota !== null && (!Number.isInteger(quota) || quota < 0)) return Promise.reject(new Error("--quota must be a positive integer"));
    const note = o.note?.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200) || undefined;
    return this.tx((data) => {
      const api_key = newSecret("xvc_", 32);
      const rec = this.newRecord(api_key, { plan_id: "essai", quota, status: "trialing", default_lang: o.default_lang });
      const expires_at = new Date(this.now().getTime() + days * 86400e3).toISOString();
      rec.expires_at = expires_at;
      rec.trial_days = days;
      if (note) rec.note = note;
      data.subscriptions.push(rec);
      const id = keyIdOf(rec.key_hash);
      (data.operator_log ??= []).push({ at: this.now().toISOString(), action: "create_trial_key", id, detail: `days=${days} quota=${quota ?? "none"} expires_at=${expires_at}` });
      return { api_key, id, expires_at, quota };
    });
  }

  /** Find ONE key by its id (k_…), a hex prefix of its hash (8+ chars) or the full key. Never returns the key. */
  private findKey(data: StoreFile, ref: string): SubscriptionRecord | "not_found" | "ambiguous" {
    const r = ref.trim();
    if (r.startsWith("xvc_")) return data.subscriptions.find((s) => s.key_hash === hashSecret(r)) ?? "not_found";
    const hex = r.replace(/^k_/, "").toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(hex)) return "not_found";
    const m = data.subscriptions.filter((s) => s.key_hash.startsWith(hex));
    return m.length === 1 ? m[0] : m.length ? "ambiguous" : "not_found";
  }

  /** Operator: revoke a key (status → canceled), with a timestamped trace. Proofs already issued stay verifiable. */
  revokeKey(ref: string, reason?: string): Promise<{ ok: true; id: string; previous_status: SubscriptionStatus; revoked_at: string } | { ok: false; error: "not_found" | "ambiguous" | "already_canceled"; id?: string }> {
    return this.tx((data) => {
      const rec = this.findKey(data, ref);
      if (rec === "not_found" || rec === "ambiguous") return { ok: false as const, error: rec };
      const id = keyIdOf(rec.key_hash);
      if (rec.status === "canceled") return { ok: false as const, error: "already_canceled" as const, id };
      const previous_status = rec.status;
      const at = this.now().toISOString();
      rec.status = "canceled";
      rec.revoked_at = at;
      const why = reason?.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
      if (why) rec.revoked_reason = why;
      (data.operator_log ??= []).push({ at, action: "revoke_key", id, detail: `previous_status=${previous_status}${why ? ` reason=${why}` : ""}` });
      return { ok: true as const, id, previous_status, revoked_at: at };
    });
  }

  /** Operator: list keys without any secret (no key, no full hash, no email). */
  listKeys(): Promise<KeyListing[]> {
    return this.tx((data) => data.subscriptions.map((s) => ({
      id: keyIdOf(s.key_hash), status: s.status, plan_id: s.plan_id, expires_at: s.expires_at ?? null, quota: s.quota, created_at: s.created_at,
      ...(s.revoked_at ? { revoked_at: s.revoked_at } : {}), ...(s.note ? { note: s.note } : {}),
    })), false);
  }

  /**
   * Art. 32 / 5.1.e (Sophie 30/11): owners (key hashes) of trials that ended WITHOUT conversion at least `months` ago.
   * Trial = operator trial key (expires_at + trial_days) or Stripe trial; converted = money collected (paid_at) or
   * a live paid status. End = the first known end date (trial end, revocation, local end, expiry). Read only.
   */
  trialOwnersPastRetention(months: number, now?: Date): Promise<string[]> {
    const at = now ?? this.now();
    return this.tx((data) => data.subscriptions.filter((r) => {
      const trial = r.stripe_trial === true || (!!r.expires_at && r.trial_days !== undefined) || r.plan_id === "essai";
      if (!trial || r.paid_at || r.status === "active" || r.status === "past_due") return false;
      const end = r.trial_end_at || r.trial_ended_locally_at || r.revoked_at || r.ended_at || r.expires_at;
      if (!end || Number.isNaN(Date.parse(end))) return false;
      return at.getTime() >= addCalendarMonths(new Date(end), months).getTime();
    }).map((r) => r.key_hash), false);
  }

  operatorLog(): Promise<OperatorLogLine[]> {
    return this.tx((data) => [...(data.operator_log ?? [])], false);
  }

  authenticate(api_key: string | undefined | null): Promise<SubscriptionRecord | null> {
    if (!api_key) return Promise.resolve(null);
    const h = hashSecret(api_key.trim());
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === h);
      if (!rec) return null;
      this.endTrialLocallyIfDue(rec);
      // Retrocompatible: a past_due/canceled record stored without ended_at starts its window now (persisted once).
      if ((rec.status === "past_due" || rec.status === "canceled") && !rec.ended_at) {
        rec.ended_at = this.now().toISOString();
      }
      return rec;
    });
  }

  /** Count `n` certifications against the monthly quota; refuses the whole call if it would exceed. */
  consume(key_hash: string, n: number): Promise<ConsumeResult> {
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === key_hash);
      if (!rec) throw new Error("unknown subscription");
      this.rollPeriod(rec);
      if (rec.quota !== null && rec.used + n > rec.quota) {
        return { ok: false as const, used: rec.used, quota: rec.quota, next_reset: nextMonthStart(this.now()).toISOString() };
      }
      rec.used += n;
      rec.total_certified += n;
      return { ok: true as const, used: rec.used, quota: rec.quota };
    });
  }

  /**
   * Hosted flow (0.3.0): check the monthly cap WITHOUT counting. Usage is counted by recordTimestamped() only when
   * a proof actually obtains its timestamp token, so a pending proof (pending_qualified) is never counted.
   * Paid subscriptions have quota null (unlimited); numeric quotas remain for operator/test keys.
   */
  checkQuota(key_hash: string, n: number): Promise<ConsumeResult> {
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === key_hash);
      if (!rec) throw new Error("unknown subscription");
      this.rollPeriod(rec);
      if (rec.quota !== null && rec.used + n > rec.quota) {
        return { ok: false as const, used: rec.used, quota: rec.quota, next_reset: nextMonthStart(this.now()).toISOString() };
      }
      return { ok: true as const, used: rec.used, quota: rec.quota };
    });
  }

  /** Count `n` proofs of this subscription that have just obtained their timestamp token. */
  recordTimestamped(key_hash: string, n: number): Promise<void> {
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === key_hash);
      if (!rec) return;
      this.rollPeriod(rec);
      rec.used += n;
      rec.total_certified += n;
    });
  }

  /** Give back units when the certification failed after consume(). */
  refund(key_hash: string, n: number): Promise<void> {
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === key_hash);
      if (rec) { rec.used = Math.max(0, rec.used - n); rec.total_certified = Math.max(0, rec.total_certified - n); }
    });
  }

  usage(key_hash: string): Promise<{ plan_id: string; status: SubscriptionStatus; certifications_this_period: number; quota: number | null; remaining: number | null; period_start: string; next_reset: string; total_certified: number }> {
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === key_hash);
      if (!rec) throw new Error("unknown subscription");
      this.rollPeriod(rec);
      return {
        plan_id: rec.plan_id,
        status: rec.status,
        certifications_this_period: rec.used,
        quota: rec.quota,
        remaining: rec.quota === null ? null : Math.max(0, rec.quota - rec.used),
        period_start: rec.period_start,
        next_reset: nextMonthStart(this.now()).toISOString(),
        total_certified: rec.total_certified,
      };
    });
  }

  /** request_upgrade (after consent): a pairing code the AI keeps to fetch the key once payment is done. */
  /**
   * request_upgrade (Oracle 1): launch availability check and pairing creation in ONE serialised transaction (no
   * check-then-act race). Counts paid seats, plus pending launch links when the hold is enabled.
   */
  createPairingIfAvailable(o: { plan_id: string; lang: string; consent: { quote: string; at: string }; trial?: boolean }): Promise<{ pairing_code: string; expires_at: string; reservation_id?: string } | { launch_seats_full: true; max: number } | { rate_limited: true; retry_after_seconds: number }> {
    return this.tx((data) => {
      const now = this.now().getTime();
      if (o.trial) {
        // Arbitrage (g) Q7: self-service trial, rate limited (no seat, no reservation: arbitrage b).
        const limit = this.o.trialSessionsPerHour ?? TRIAL_SELF_SERVICE_RATE.maxSessionsPerHour;
        const recent = data.pairings.filter((p) => p.trial && now - Date.parse(p.created_at) < 3600e3).sort((a, b) => a.created_at.localeCompare(b.created_at));
        if (recent.length >= limit) return { rate_limited: true as const, retry_after_seconds: Math.max(1, Math.ceil((Date.parse(recent[0].created_at) + 3600e3 - now) / 1000)) };
        const made = this.newPairing(data, o);
        data.pairings[data.pairings.length - 1].trial = true;
        return made;
      }
      if (o.plan_id === LAUNCH_PLAN_ID) {
        const max = this.o.launchSeatsMax ?? LAUNCH_SEATS_MAX;
        if (this.seatsUsed(data) >= max) return { launch_seats_full: true as const, max };
        const made = this.newPairing(data, o);
        if (this.seatHold) {
          // Arbitrage (a): the reservation is taken in the SAME transaction as the check.
          const r = this.newReservation(data, "new");
          data.pairings[data.pairings.length - 1].reservation_id = r.id;
          return { ...made, reservation_id: r.id };
        }
        return made;
      }
      return this.newPairing(data, o);
    });
  }

  /** Unchecked creation (operator / tests: a link handed out earlier). */
  createPairing(o: { plan_id: string; lang: string; consent: { quote: string; at: string } }): Promise<{ pairing_code: string; expires_at: string }> {
    return this.tx((data) => this.newPairing(data, o));
  }

  private newPairing(data: StoreFile, o: { plan_id: string; lang: string; consent: { quote: string; at: string } }): { pairing_code: string; expires_at: string } {
    {
      const pairing_code = newSecret("xvp_", 24);
      const created = this.now();
      const expires_at = new Date(created.getTime() + PAIRING_TTL_MS).toISOString();
      data.pairings = data.pairings.filter((p) => p.state !== "pending" || Date.parse(p.expires_at) > created.getTime() - 7 * PAIRING_TTL_MS);
      data.pairings.push({ code_hash: hashSecret(pairing_code), plan_id: o.plan_id, lang: o.lang, consent: o.consent, created_at: created.toISOString(), expires_at, state: "pending" });
      return { pairing_code, expires_at };
    }
  }

  /** Billing (L4 webhook) or operator: the payment / trial is confirmed → mint the key for this pairing. */
  activatePairing(pairing_code: string, o: { status: SubscriptionStatus; quota: number | null; email?: string }): Promise<{ ok: boolean; delivery?: PendingKeyDelivery }> {
    return this.tx(async (data) => {
      const p = data.pairings.find((x) => x.code_hash === hashSecret(pairing_code));
      if (!p) return { ok: false };
      if (p.state === "active") return { ok: true };
      const api_key = newSecret("xvc_", 32);
      const rec = this.newRecord(api_key, { plan_id: p.plan_id, quota: o.quota, status: o.status, default_lang: p.lang });
      const email = isEmail(o.email) ? o.email.trim() : undefined;
      if (email) rec.email = email;
      data.subscriptions.push(rec);
      p.state = "active";
      p.key_hash = rec.key_hash;
      // Julien 24/11: the key leaves the server only through the one-time email link (never kept in clear here).
      const delivery = email && this.keyDeliveryEnabled ? this.newDelivery(data, api_key, rec.key_hash, email, p.lang, await this.getWrapKey()) : undefined;
      return { ok: true, ...(delivery ? { delivery } : {}) };
    });
  }

  /** Plan requested at request_upgrade, looked up from the public checkout reference (no side effect). */
  pairingPlanForCheckoutRef(ref: string | null | undefined): Promise<string | undefined> {
    if (!ref) return Promise.resolve(undefined);
    return this.tx((data) => data.pairings.find((x) => checkoutRefFromCodeHash(x.code_hash) === ref)?.plan_id, false);
  }

  /**
   * L4: apply one verified billing event, exactly once (event id), in one atomic write.
   * - checkout_completed + known ref → mint the API key for that pairing (returned once by get_subscription),
   *   linked to the Stripe customer / subscription.
   * - subscription_status / invoice_* → update the status of the linked record; older events never override newer ones.
   * - charge_refunded (full only) → status canceled + launch seat released; a later subscription.deleted is a no-op on the seat.
   * - dispute → flag the record (no automatic cut-off; the operator decides).
   */
  applyBillingEvent(ev: BillingEvent): Promise<BillingResult> {
    return this.tx(async (data) => {
      data.stripe_events ??= [];
      data.stripe_subs ??= {};
      const wrap = this.keyDeliveryEnabled ? await this.getWrapKey() : null;
      if (data.stripe_events.includes(ev.id)) {
        const d = (data.key_deliveries ?? []).find((x) => x.event_id === ev.id && !x.sent_at && !x.revealed_at);
        const delivery = d && wrap ? this.unwrapDelivery(d, wrap) : undefined;
        return { duplicate: true, applied: "duplicate", ...(delivery ? { delivery } : {}) };
      }
      data.stripe_events.push(ev.id);
      if (data.stripe_events.length > MAX_STRIPE_EVENT_IDS) data.stripe_events.splice(0, data.stripe_events.length - MAX_STRIPE_EVENT_IDS);
      const subs = data.stripe_subs;
      if (ev.xvcache_mark) {
        const marks = (data.xvcache_marks ??= {});
        const markAt = this.now().toISOString();
        for (const id of ["subscription" in ev ? ev.subscription : undefined, ev.kind === "invoice_created" ? ev.invoice : undefined]) {
          if (typeof id === "string" && id && !marks[id]) marks[id] = { at: markAt, event: ev.id };
        }
      }
      const bySub = (id?: string) => (id ? data.subscriptions.find((r) => r.stripe_subscription === id) : undefined);
      const byCustomer = (id?: string) => (id ? data.subscriptions.filter((r) => r.stripe_customer === id) : []);
      const invoices = (data.stripe_invoice_subs ??= {});
      const pis = (data.stripe_pi_subs ??= {});
      const linkPayment = (subscription?: string, invoice?: string, payment_intent?: string) => {
        if (!subscription) return;
        if (invoice) invoices[invoice] = subscription;
        if (payment_intent) pis[payment_intent] = subscription;
      };
      const setSubStatus = (subId: string, status: SubscriptionStatus, at: number, customer?: string, force = false): boolean => {
        const cur = subs[subId];
        // Post-recette f20104a (point 1): Stripe never revives a canceled subscription, so "canceled" always converges, whatever
        // the order of delivery or a later local timestamp (late replay of the creation). Any other status keeps the order rule.
        if (cur && !force && cur.at > at && status !== "canceled") return false; // stale event
        if (cur && cur.status === "canceled" && status !== "canceled" && !force) return false; // canceled is final
        subs[subId] = { ...cur, status, at: Math.max(at, cur?.at ?? 0), customer: customer ?? cur?.customer }; // keep trial_origin / charged / price_ids
        const rec = bySub(subId);
        // A Stripe trial already ended locally (trial_end passed) is never revived by a late or out-of-order event.
        if (rec && status !== "canceled" && (rec.trial_ended_locally_at || (rec.stripe_trial && !rec.paid_at && rec.status === "canceled"))) return true;
        // Oracle phase 3 (point 3): a trial Stripe charged without consent stays ENDED for XVcache whatever Stripe says next.
        if (rec && subs[subId].charged_without_consent && status !== "canceled") return true;
        if (rec) {
          const wasLive = rec.status === "active" || rec.status === "trialing";
          rec.status = status;
          if (status === "past_due" || status === "canceled") {
            if (wasLive || !rec.ended_at) rec.ended_at = new Date(at * 1000).toISOString();
          } else {
            delete rec.ended_at;
          }
        }
        return true;
      };
      // ---- V1 launch seats (same transaction as the event id: atomic, replay-safe) ----
      const seats = (data.launch_seats ??= { holders: {} });
      const seatMax = this.o.launchSeatsMax ?? LAUNCH_SEATS_MAX;
      const nowIso = this.now().toISOString();
      const takeSeat = (holder: string, key_hash?: string): boolean => {
        if (seats.holders[holder]) return true; // already counted (same payment seen through another event)
        if (this.seatsUsed(data) >= seatMax) return false;
        seats.holders[holder] = { at: nowIso, event_id: ev.id, ...(key_hash ? { key_hash } : {}) };
        afterSeatChange();
        return true;
      };
      const releaseSeat = (holder: string): boolean => {
        if (!seats.holders[holder]) return false;
        delete seats.holders[holder];
        afterSeatChange();
        (seats.released ??= []).push({ holder, at: nowIso, event_id: ev.id });
        if (seats.released.length > 1000) seats.released.splice(0, seats.released.length - 1000);
        return true;
      };
      const seatOverflow = (holder: string, reason: "launch_seats_full" | "launch_seats_full_on_conversion" | "currency_mismatch") => {
        (seats.overflow ??= []).push({ event_id: ev.id, holder, at: nowIso, reason });
      };
      const owner = this.o.operatorOwner ?? OPERATOR_QUEUE_OWNER_DEFAULT;
      const queueAction = (kind: OperatorActionKind, reason: OperatorAction["reason"], o: {
        subscription?: string; priority?: OperatorAction["priority"]; due_before?: string; options?: readonly string[];
        default_without_consent?: TrialEndSeatsFullOption; trial_end?: string;
      } = {}): OperatorAction => {
        data.operator_actions ??= [];
        const open = (x: OperatorAction) => x.status === "pending" || x.status === "in_progress";
        const evSession = ev.kind === "checkout_completed" || ev.kind === "payment_rejected" ? ev.session : undefined;
        const same = data.operator_actions.find((x) => x.kind === kind && x.reason === reason && (o.subscription ? x.subscription === o.subscription : evSession ? x.session === evSession : open(x)));
        if (same) return same;
        // Oracle phase 3 (point 1): ONE open refund_and_cancel per subscription, whatever the reason that found it.
        if (kind === "refund_and_cancel" && o.subscription) {
          const openRefund = data.operator_actions.find((x) => x.kind === "refund_and_cancel" && x.subscription === o.subscription && open(x));
          if (openRefund) return openRefund;
        }
        const a: OperatorAction = {
          id: "act_" + randomBytes(8).toString("hex"), at: nowIso, kind, reason,
          priority: o.priority ?? "high", owner,
          due_before: o.due_before ?? new Date(this.now().getTime() + (OPERATOR_ACTION_DEADLINE_HOURS[kind] ?? 24) * 3600e3).toISOString(),
          ...(o.options ? { options: [...o.options] } : {}),
          ...(o.default_without_consent ? { default_without_consent: o.default_without_consent } : {}),
          ...(o.trial_end ? { trial_end: o.trial_end } : {}),
          event_id: ev.id, status: "pending",
          ...(o.subscription ? { subscription: o.subscription } : {}),
          ...("customer" in ev && ev.customer ? { customer: ev.customer } : {}),
          ...(ev.kind === "checkout_completed" || (ev.kind === "payment_rejected" && ev.session) ? { session: ev.session } : {}),
        };
        data.operator_actions.push(a);
        return a;
      };
      /**
       * Recette phase 3 (écart 4): launch is sold only through server Checkout Sessions (arbitrages a/b), so the cap is
       * enforced before any session exists: no more deactivate / reactivate actions for a launch Payment Link (noise).
       * The kinds stay in the types only for actions stored by older versions.
       */
      const linkActions: OperatorAction[] = [];
      const afterSeatChange = () => { /* nothing to queue: see above */ };
      const withLinkActions = (r: BillingResult): BillingResult => (linkActions.length ? { ...r, operator_actions: [...(r.operator_actions ?? []), ...linkActions] } : r);
      const keyLinkMissing = (subscription?: string): OperatorAction =>
        queueAction("send_key_link", "key_delivery_unavailable", { subscription, priority: "high" });
      /** Checkout of a launch plan with money collected: the seat must be taken BEFORE any key is minted. */
      const launchCheckoutRefused = (plan: string | undefined, pairingRec?: PairingRecord, reservationId?: string): BillingResult | null => {
        if (ev.kind !== "checkout_completed" || plan !== LAUNCH_PLAN_ID || !ev.first_payment) return null;
        const holder = ev.subscription ?? `session:${ev.session}`;
        if ((ev.currency ?? "").toLowerCase() !== EXPECTED_CURRENCY) {
          seatOverflow(holder, "currency_mismatch");
          return { duplicate: false, applied: "currency_mismatch", rejected: "currency_mismatch" };
        }
        // Arbitrage (a): the open reservation of this server session BECOMES the seat (count unchanged).
        const r = reservationId ? data.launch_reservations?.[reservationId] : undefined;
        if (r && r.state === "open") {
          r.state = "completed"; r.subscription = ev.subscription;
          if (!seats.holders[holder]) seats.holders[holder] = { at: nowIso, event_id: ev.id };
          afterSeatChange();
          return null;
        }
        if (!takeSeat(holder)) {
          seatOverflow(holder, "launch_seats_full");
          // Julien 24/11 14h02: €19 collected while full → refund + cancellation by a HUMAN; never an automatic switch to €29.
          if (pairingRec) pairingRec.state = "seats_full";
          const kind: OperatorActionKind = this.serverCheckoutOnly ? "refund_and_cancel" : "human_review_paid_without_seat";
          const operator_action = queueAction(kind, "launch_seats_full", { subscription: ev.subscription, priority: "urgent", options: PAID_WITHOUT_SEAT_OPTIONS });
          return { duplicate: false, applied: "launch_seats_full", rejected: "launch_seats_full", operator_action };
        }
        return null;
      };
      /** Arbitrages (b)(d), point 3: a checkout the server did not create never mints a key. */
      const refuseOrigin = (p?: PairingRecord): BillingResult => {
        if (ev.kind !== "checkout_completed") return { duplicate: false, applied: "ignored" };
        if (p && p.state === "pending") p.state = "refused";
        const money = ev.first_payment === true;
        const trialLike = !money && !!ev.subscription && (ev.trial === true || (ev.amount_total ?? 0) === 0);
        if (ev.subscription && trialLike) {
          subs[ev.subscription] ??= { status: "trialing", at: ev.created, customer: ev.customer };
          subs[ev.subscription].trial_origin = true;
        }
        const reason = p ? "not_server_session" as const : "unknown_checkout_reference" as const;
        const operator_action = money
          ? queueAction("refund_and_cancel", reason, { subscription: ev.subscription, priority: "urgent", options: ["stop_future_charges", "refund_and_cancel"] })
          : trialLike ? queueAction("cancel_trial_subscription", reason, { subscription: ev.subscription, priority: "urgent" }) : undefined;
        return { duplicate: false, applied: `not_server_session:${money ? "paid" : trialLike ? "trial" : "unpaid"}`, rejected: "not_server_session", ...(operator_action ? { operator_action } : {}) };
      };
      /** 0.4.1: terminal "completed" + the amount really collected (webhook value, never recomputed), kept for the return page. */
      const markCompleted = (ss: ServerSessionRecord): void => {
        ss.state = "completed";
        if (ev.kind === "checkout_completed" && ev.paid && typeof ev.amount_total === "number" && ev.amount_total > 0 && ev.currency && ss.amount_total === undefined) {
          ss.amount_total = ev.amount_total; ss.currency = ev.currency.toLowerCase();
        }
      };
      /** Arbitrage (b): the paid server session of a trial conversion → same key, new paid subscription, old trial cancelled. */
      const convertTrial = (ss: ServerSessionRecord): BillingResult => {
        if (ev.kind !== "checkout_completed") return { duplicate: false, applied: "ignored" };
        const rec = ss.key_hash ? data.subscriptions.find((r) => r.key_hash === ss.key_hash) : undefined;
        if (ss.state === "completed") return { duplicate: false, applied: "checkout_already_active" };
        if (!ev.first_payment) return { duplicate: false, applied: "checkout_unpaid" };
        if (!rec) {
          const operator_action = queueAction("refund_and_cancel", "unknown_checkout_reference", { subscription: ev.subscription, priority: "urgent", options: ["stop_future_charges", "refund_and_cancel"] });
          return { duplicate: false, applied: "conversion_without_key", rejected: "not_server_session", operator_action };
        }
        // Sophie C1 (relecture lot CGV c41de37): same Terms check as a new checkout, after first_payment and before
        // launchCheckoutRefused. Without "accepted", do not convert; the key stays on trial until its normal end;
        // ONE urgent review_terms_not_accepted + alert, no duplicate. The launch reservation (if any) stays open.
        if (TERMS_ACCEPTANCE_REQUIRED && ev.terms_of_service !== undefined && ev.terms_of_service !== "accepted") {
          const before = (data.operator_actions ?? []).length;
          const a = queueAction("review_terms_not_accepted", "terms_not_accepted", { subscription: ev.subscription, priority: "urgent", options: TERMS_NOT_ACCEPTED_OPTIONS });
          const created = (data.operator_actions ?? []).length > before;
          a.rejected_reason ??= `terms_of_service:${ev.terms_of_service ?? "absent"}`;
          this.holdReservationForTerms(data, ss.reservation_id, this.now());
          return { duplicate: false, applied: `terms_not_accepted:no_conversion${created ? "" : ":action_exists"}`, rejected: "terms_not_accepted", ...(created ? { operator_action: a } : {}) };
        }
        const refused = launchCheckoutRefused(ss.plan_id, undefined, ss.reservation_id);
        if (refused) return refused;
        markCompleted(ss);
        const old = rec.stripe_subscription;
        rec.stripe_subscription = ev.subscription;
        rec.stripe_customer ??= ev.customer;
        rec.plan_id = ss.plan_id;
        rec.status = "active";
        delete rec.ended_at;
        rec.paid_at ??= nowIso;
        if (old && old !== ev.subscription) rec.converted_from = old;
        delete rec.trial_end_seats_full_at;
        if (ev.subscription) {
          subs[ev.subscription] = { status: "active", at: ev.created, customer: ev.customer, charged: true };
          if (seats.holders[ev.subscription]) seats.holders[ev.subscription].key_hash = rec.key_hash;
        }
        const cancel = old && old !== ev.subscription
          ? queueAction("cancel_trial_subscription", "trial_replaced_by_paid_subscription", { subscription: old, priority: "high" }) : undefined;
        return withLinkActions({ duplicate: false, applied: `trial_converted:${ss.plan_id}`, ...(cancel ? { operator_action: cancel } : {}) });
      };
      /** Julien 16h08: schedule Stripe's own cancellation at the end of the trial (deduplicated per subscription). */
      const armTrialCancel = (sub: string): OperatorAction | undefined => {
        const st = subs[sub];
        if (st?.cancel_scheduled || st?.charged) return undefined;
        if ((data.operator_actions ?? []).some((a) => a.subscription === sub && a.kind === "stop_trial_charges" && a.reason === "trial_cancel_not_scheduled")) return undefined;
        return queueAction("stop_trial_charges", "trial_cancel_not_scheduled", { subscription: sub, priority: "high", due_before: new Date(this.now().getTime() + TRIAL_CANCEL_CONFIRM_MS).toISOString() });
      };
      /** Point 4 (recette 2 ter): a trial that ended without any charge closes its own open actions. */
      const closeTrialActions = (sub: string): number => {
        let n = 0;
        for (const a of data.operator_actions ?? []) {
          if (a.subscription !== sub || (a.status !== "pending" && a.status !== "in_progress")) continue;
          if (!["trial_end_seats_full", "switch_to_essentiel_with_consent", "trial_guard_violation", "void_trial_invoice", "stop_trial_charges", "cancel_trial_subscription"].includes(a.kind)) continue;
          a.status = "executed"; a.done_at = nowIso; a.closed_by = "trial_ended_without_charge"; n++;
        }
        return n;
      };
      /** BH3: a trial must be created without card and end by cancellation — otherwise Stripe charges at J+14 by itself. */
      const trialGuardRefused = (p?: PairingRecord): BillingResult | null => {
        if (ev.kind !== "checkout_completed" || !ev.trial || !(this.o.trialGuard ?? TRIAL_GUARD_ENFORCED)) return null;
        const known = ev.subscription ? subs[ev.subscription] : undefined;
        const reason = ev.payment_method_collection && ev.payment_method_collection !== TRIAL_STRIPE_REQUIREMENTS.payment_method_collection ? "trial_card_collected" as const
          : known?.trial_missing_pm && known.trial_missing_pm !== TRIAL_STRIPE_REQUIREMENTS.missing_payment_method ? "trial_end_behavior_not_cancel" as const : null;
        if (!reason) return null;
        if (p && p.state === "pending") p.state = "trial_refused"; // point 2: get_subscription says TRIAL_REFUSED
        const operator_action = queueAction("trial_guard_violation", reason, { subscription: ev.subscription, priority: "urgent", options: TRIAL_GUARD_VIOLATION_OPTIONS });
        return { duplicate: false, applied: `trial_guard:${reason}`, rejected: "trial_guard", operator_action };
      };
      switch (ev.kind) {
        case "checkout_completed": {
          const ss = data.server_sessions?.[ev.session];
          const p = ss?.pairing_hash ? data.pairings.find((x) => x.code_hash === ss.pairing_hash)
            : ev.ref ? data.pairings.find((x) => checkoutRefFromCodeHash(x.code_hash) === ev.ref) : undefined;
          if (this.serverCheckoutOnly && !ss) return refuseOrigin(p);
          if (ss?.purpose === "trial_conversion") return convertTrial(ss);
          const guarded = trialGuardRefused(p);
          if (guarded) return guarded;
          const email = isEmail(ev.email) ? ev.email.trim() : undefined;
          if (!p && ev.paid && ev.first_payment && ev.subscription) {
            // Point 3 (recette 2 ter): an unknown client_reference_id never gets a key any more (the former
            // "key_minted_email_only" path is removed). Money collected → human refund + cancellation.
            const operator_action = queueAction("refund_and_cancel", "unknown_checkout_reference", { subscription: ev.subscription, priority: "urgent", options: ["stop_future_charges", "refund_and_cancel"] });
            data.unlinked_checkouts ??= [];
            data.unlinked_checkouts.push({ event_id: ev.id, session: ev.session, customer: ev.customer, subscription: ev.subscription, at: this.now().toISOString() });
            return { duplicate: false, applied: "checkout_unlinked", operator_action };
          }
          if (!p || !ev.paid) {
            data.unlinked_checkouts ??= [];
            data.unlinked_checkouts.push({ event_id: ev.id, session: ev.session, customer: ev.customer, subscription: ev.subscription, at: this.now().toISOString() });
            return { duplicate: false, applied: !ev.paid ? "checkout_unpaid" : "checkout_unlinked" };
          }
          const known = ev.subscription ? subs[ev.subscription] : undefined;
          const status: SubscriptionStatus = known?.status ?? (ev.trial ? "trialing" : "active");
          if (p.state === "active" || p.state === "seats_full") {
            const rec = data.subscriptions.find((r) => r.key_hash === p.key_hash);
            if (rec) { rec.stripe_customer ??= ev.customer; rec.stripe_subscription ??= ev.subscription; }
            const firstSub = rec?.stripe_subscription;
            // Recette fix 3: the same payment link (same pairing) paid again → a second Stripe subscription with no key.
            if (ev.paid && ev.subscription && ((firstSub && firstSub !== ev.subscription) || (p.state === "seats_full" && !rec && !(data.operator_actions ?? []).some((a) => a.subscription === ev.subscription)))) {
              const operator_action = queueAction(DUPLICATE_PAYMENT_POLICY, "duplicate_payment", { subscription: ev.subscription, priority: "high", options: ["stop_future_charges", "refund_and_cancel"] });
              return { duplicate: false, applied: "duplicate_payment", duplicate_payment: true, operator_action };
            }
            if (ss) markCompleted(ss);
            return { duplicate: false, applied: "checkout_already_active" };
          }
          // Julien 29/11 17h40: no key (and no seat) without the Terms accepted on the Stripe page. The webhook always sets
          // terms_of_service (null when Stripe sent no consent); undefined = a direct call from older code / tests.
          // ONE urgent human review per session / subscription, alerted once; no new charge, never an automatic refund; the
          // pairing and the short reservation stay as they are so that a human can deliver the key by hand after acceptance.
          if (TERMS_ACCEPTANCE_REQUIRED && ev.terms_of_service !== undefined && ev.terms_of_service !== "accepted") {
            const before = (data.operator_actions ?? []).length;
            const a = queueAction("review_terms_not_accepted", "terms_not_accepted", { subscription: ev.subscription, priority: "urgent", options: TERMS_NOT_ACCEPTED_OPTIONS });
            const created = (data.operator_actions ?? []).length > before;
            a.rejected_reason ??= `terms_of_service:${ev.terms_of_service ?? "absent"}`;
            this.holdReservationForTerms(data, ss?.reservation_id ?? p.reservation_id, this.now());
            return { duplicate: false, applied: `terms_not_accepted:no_key${created ? "" : ":action_exists"}`, rejected: "terms_not_accepted", ...(created ? { operator_action: a } : {}) };
          }
          const refused = launchCheckoutRefused(p.plan_id, p, ss?.reservation_id ?? p.reservation_id);
          if (refused) return refused;
          if (ss) markCompleted(ss);
          const api_key = newSecret("xvc_", 32);
          const rec = this.newRecord(api_key, { plan_id: p.plan_id, quota: null, status, default_lang: p.lang });
          rec.stripe_customer = ev.customer;
          rec.stripe_subscription = ev.subscription;
          if (ev.trial || status === "trialing") {
            rec.stripe_trial = true;
            if (ev.subscription) { subs[ev.subscription] ??= { status, at: ev.created, customer: ev.customer }; subs[ev.subscription].trial_origin = true; }
          }
          if (ev.first_payment) { rec.paid_at = nowIso; if (ev.subscription) { subs[ev.subscription] ??= { status, at: ev.created, customer: ev.customer }; subs[ev.subscription].charged = true; } }
          if (email) rec.email = email;
          data.subscriptions.push(rec);
          p.state = "active";
          p.key_hash = rec.key_hash;
          // Recette phase 3: never overwrite the entry just set above (trial_origin / charged were lost when the checkout came first).
          if (ev.subscription && !known) subs[ev.subscription] = { ...subs[ev.subscription], status, at: ev.created, customer: ev.customer };
          if (seats.holders[ev.subscription ?? `session:${ev.session}`]) seats.holders[ev.subscription ?? `session:${ev.session}`].key_hash = rec.key_hash;
          const delivery = email && wrap ? this.newDelivery(data, api_key, rec.key_hash, email, p.lang, wrap, ev.id) : undefined;
          // Julien 24/11: the key is NEVER kept for the AI. Without an email link it cannot reach the customer: alert + action.
          const missing = delivery ? undefined : keyLinkMissing(ev.subscription);
          // Julien 16h08: Stripe must cancel the trial by itself at J+14 → schedule it now (durable preventive action).
          const arm = (ev.trial || status === "trialing") && ev.subscription ? armTrialCancel(ev.subscription) : undefined;
          return withLinkActions({ duplicate: false, applied: `key_minted:${status}${delivery ? "" : ":key_link_unavailable"}${arm ? ":trial_cancel_scheduling" : ""}`, ...(delivery ? { delivery } : {}), ...(missing ? { operator_action: missing } : {}), ...(arm ? { operator_actions: [arm] } : {}) });
        }
        case "subscription_status": {
          const ok = setSubStatus(ev.subscription, ev.status, ev.created, ev.customer);
          if (ev.price_ids?.length) {
            subs[ev.subscription] ??= { status: ev.status, at: ev.created, customer: ev.customer };
            subs[ev.subscription].price_ids = ev.price_ids;
          }
          if (ev.trial_missing_payment_method !== undefined || ev.has_payment_method !== undefined) {
            subs[ev.subscription] ??= { status: ev.status, at: ev.created, customer: ev.customer };
            if (ev.trial_missing_payment_method !== undefined) subs[ev.subscription].trial_missing_pm = ev.trial_missing_payment_method;
            if (ev.has_payment_method !== undefined) subs[ev.subscription].has_pm = ev.has_payment_method;
          }
          // BH3: the subscription event arrived AFTER the key was minted for a trial that ends with an automatic invoice.
          const keyed = bySub(ev.subscription);
          const lateGuard = keyed && ev.status === "trialing" && (this.o.trialGuard ?? TRIAL_GUARD_ENFORCED)
            && ev.trial_missing_payment_method && ev.trial_missing_payment_method !== TRIAL_STRIPE_REQUIREMENTS.missing_payment_method
            ? queueAction("trial_guard_violation", "trial_end_behavior_not_cancel", { subscription: ev.subscription, priority: "urgent", options: TRIAL_GUARD_VIOLATION_OPTIONS })
            : undefined;
          const released = (ok || ev.status === "canceled")
            && launchSeatReleased({ status: ev.status, cancel_at_period_end: ev.cancel_at_period_end })
            && releaseSeat(ev.subscription);
          const st = subs[ev.subscription];
          if (st && ev.status === "trialing") st.trial_origin = true;
          // Julien 16h08: is Stripe's own cancellation scheduled AT the end of the trial (never after it)?
          const scheduled = ev.cancel_at_period_end === true || (typeof ev.cancel_at === "number" && typeof ev.trial_end === "number" && ev.cancel_at <= ev.trial_end);
          let cancelGuard: OperatorAction | undefined;
          let arm: OperatorAction | undefined;
          if (ok && st && ev.status === "trialing" && !st.charged) {
            st.cancel_scheduled = scheduled;
            if (scheduled) {
              st.cancel_confirmed_once = true;
              for (const a of data.operator_actions ?? []) {
                if (a.subscription === ev.subscription && a.reason === "trial_cancel_not_scheduled" && (a.status === "pending" || a.status === "in_progress")) {
                  a.status = "executed"; a.done_at = nowIso; a.closed_by = "stripe_confirmed_cancel_at_trial_end";
                }
              }
            } else if (st.cancel_confirmed_once) {
              // Removed after Stripe confirmed it (Dashboard « Don't cancel », API…): Stripe would charge at J+14 → human, urgent.
              cancelGuard = queueAction("trial_guard_violation", "trial_cancel_not_scheduled", { subscription: ev.subscription, priority: "urgent", options: TRIAL_GUARD_VIOLATION_OPTIONS });
            } else arm = armTrialCancel(ev.subscription);
          }
          // Arbitrage (e): a payment method appeared on a trial (portal, Dashboard…): no renewal, BEFORE any invoice.
          const cardOnTrial = ok && ev.status === "trialing" && ev.has_payment_method === true && !scheduled && !cancelGuard && !arm
            ? queueAction("stop_trial_charges", "trial_card_added", { subscription: ev.subscription, priority: "urgent" }) : undefined;
          // Arbitrage (g) Q5: past_due keeps the seat until the effective end; follow-up + alert.
          const pastDue = ok && ev.status === "past_due" ? queueAction("past_due_follow_up", "past_due", { subscription: ev.subscription, priority: "high" }) : undefined;
          // Point 4: the trial ended without any charge → its open actions close themselves.
          const closed = ev.status === "canceled" && st?.trial_origin && !st.charged ? closeTrialActions(ev.subscription) : 0;
          const [action, ...more] = [lateGuard, cancelGuard, cardOnTrial, arm, pastDue].filter((a): a is OperatorAction => !!a);
          return withLinkActions({ duplicate: false, applied: (ok ? `status:${ev.status}${bySub(ev.subscription) ? "" : ":unlinked"}` : "stale_ignored") + (released ? ":launch_seat_released" : "") + (lateGuard ? ":trial_guard" : "") + (cancelGuard ? ":trial_cancel_removed" : "") + (arm ? ":trial_cancel_scheduling" : "") + (cardOnTrial ? ":stop_trial_charges" : "") + (closed ? `:actions_closed:${closed}` : ""), ...(action ? { operator_action: action } : {}), ...(more.length ? { operator_actions: more } : {}) });
        }
        case "invoice_paid":
        case "invoice_failed": {
          linkPayment(ev.subscription, ev.invoice, ev.payment_intent);
          const status: SubscriptionStatus = ev.kind === "invoice_paid" ? "active" : "past_due";
          // V1: first invoice actually paid (> 0) of a launch subscription (e.g. end of a Stripe trial) takes the seat.
          // A failed payment or a 0 € trial invoice never takes one.
          let seatNote = "";
          let conversionAction: OperatorAction | undefined;
          const paidMoney = ev.kind === "invoice_paid" && !!ev.subscription && (ev.amount_paid ?? 0) > 0;
          if (paidMoney && ev.subscription) {
            subs[ev.subscription] ??= { status: "active", at: ev.created, customer: ev.customer };
            const wasTrial = subs[ev.subscription].trial_origin === true;
            subs[ev.subscription].charged = true;
            const r0 = bySub(ev.subscription);
            if (this.serverCheckoutOnly && wasTrial) {
              // Arbitrage (e): a trial is never charged by consent (a conversion is a NEW subscription) → money taken
              // without consent: human refund + cancellation, never a seat, never automatic.
              conversionAction = queueAction("refund_and_cancel", "trial_charged_without_conversion", { subscription: ev.subscription, priority: "urgent", options: ["stop_future_charges", "refund_and_cancel"] });
              subs[ev.subscription].charged_without_consent = true;
              if (r0) {
                r0.launch_overflow_at ??= nowIso;
                // No automatic conversion: the trial access ends exactly as if the charge had been stopped (existing proofs
                // stay reachable through the post-termination window); the human refunds and cancels.
                if (r0.status !== "canceled") { r0.status = "canceled"; r0.ended_at ??= nowIso; }
              }
              seatNote = ":trial_charged_without_conversion";
            } else if (r0) {
              r0.paid_at ??= nowIso;
            }
          }
          if (ev.kind === "invoice_failed" && ev.subscription && bySub(ev.subscription)) {
            conversionAction = queueAction("past_due_follow_up", "past_due", { subscription: ev.subscription, priority: "high" });
          }
          if (!this.serverCheckoutOnly && ev.kind === "invoice_paid" && ev.subscription && (ev.amount_paid ?? 0) > 0) {
            const rec = bySub(ev.subscription);
            // Oracle 4: a late / out-of-order invoice of a subscription already ended never takes (back) a seat.
            if (rec && rec.plan_id === LAUNCH_PLAN_ID && !seats.holders[ev.subscription] && subs[ev.subscription]?.status !== "canceled") {
              if ((ev.currency ?? "").toLowerCase() !== EXPECTED_CURRENCY) {
                seatOverflow(ev.subscription, "currency_mismatch");
                seatNote = ":seat_not_counted_currency";
              } else if (takeSeat(ev.subscription, rec.key_hash)) {
                seatNote = ":launch_seat_taken";
              } else {
                seatOverflow(ev.subscription, "launch_seats_full_on_conversion");
                rec.launch_overflow_at = nowIso;
                // Charged although the J-3 check should have prevented it: urgent human review (stop charges first).
                conversionAction = queueAction("human_review_paid_without_seat", "launch_seats_full_on_conversion", { subscription: ev.subscription, priority: "urgent", options: PAID_WITHOUT_SEAT_OPTIONS });
                seatNote = ":launch_seats_full";
              }
            }
          }
          if (ev.subscription) {
            const cur = subs[ev.subscription];
            // A paid invoice never revives a trial into "active" before the subscription event says so,
            // and never reopens a canceled subscription.
            const extra = conversionAction ? { operator_action: conversionAction } : {};
            if (ev.kind === "invoice_paid" && cur?.status === "trialing") return withLinkActions({ duplicate: false, applied: "trialing_kept" + seatNote, ...extra });
            const ok = setSubStatus(ev.subscription, status, ev.created, ev.customer);
            return withLinkActions({ duplicate: false, applied: (ok ? `status:${status}` : "stale_ignored") + seatNote, ...extra });
          }
          return { duplicate: false, applied: "invoice_without_subscription" };
        }
        case "trial_will_end": {
          // Julien 24/11 14h02 / Oracle (b): J-3 is INFORMATION only — no reservation, no action. The trial ends without
          // any charge unless the customer clicks request_trial_conversion (server session + reservation).
          const rec = bySub(ev.subscription);
          const trialEnd = ev.trial_end ? new Date(ev.trial_end * 1000).toISOString() : undefined;
          if (rec && trialEnd) rec.trial_end_at = trialEnd;
          subs[ev.subscription] ??= { status: "trialing", at: ev.created, customer: ev.customer };
          subs[ev.subscription].trial_origin = true;
          if (rec && rec.plan_id === LAUNCH_PLAN_ID && this.seatsUsed(data) >= seatMax) rec.trial_end_seats_full_at = nowIso;
          return { duplicate: false, applied: "trial_will_end:info" };
        }
        case "invoice_created": {
          linkPayment(ev.subscription, ev.invoice);
          // Arbitrage (e): the draft invoice (~1 h before Stripe finalises and charges it) of a TRIAL subscription is never
          // consented (conversions are new subscriptions) → stop it: auto_advance off, void, cancel (StripeServerApi when
          // wired; otherwise URGENT human action due within 1 h) + alert.
          if (!ev.subscription || (ev.amount_due ?? 0) <= 0) return { duplicate: false, applied: "invoice_created:nothing_to_check" };
          const st = subs[ev.subscription];
          if (!st?.trial_origin || st.charged) return { duplicate: false, applied: "invoice_created:ok" };
          const operator_action = queueAction("void_trial_invoice", "trial_invoice_without_conversion", {
            subscription: ev.subscription, priority: "urgent", due_before: new Date(this.now().getTime() + 3600e3).toISOString(),
          });
          if (ev.invoice) operator_action.invoice = ev.invoice;
          operator_action.last_chance_at ??= nowIso;
          return { duplicate: false, applied: "invoice_created:trial_invoice_stopped", operator_action, last_chance: true };
        }
        case "payment_rejected": {
          // Recette phase 3 (9d): money was collected but the price check refused it → no key, no seat; a HUMAN refunds and
          // cancels (urgent, alerted). An open refund_and_cancel on the same subscription is reused (no double refund).
          const p = ev.ref ? data.pairings.find((x) => checkoutRefFromCodeHash(x.code_hash) === ev.ref) : undefined;
          if (p && p.state === "pending") p.state = "refused";
          const open = (x: OperatorAction) => x.status === "pending" || x.status === "in_progress";
          const existing = ev.subscription ? (data.operator_actions ?? []).find((x) => x.kind === "refund_and_cancel" && x.subscription === ev.subscription && open(x)) : undefined;
          const a = existing ?? queueAction("refund_and_cancel", "payment_rejected", { subscription: ev.subscription, priority: "urgent", options: PAID_WITHOUT_SEAT_OPTIONS });
          a.rejected_reason ??= ev.reason;
          return { duplicate: false, applied: `payment_rejected:${ev.reason}${existing ? ":action_exists" : ""}`, rejected: "payment_rejected", operator_action: a };
        }
        case "checkout_terminal": {
          // Arbitrage (a): ONLY a terminal Stripe state releases a reservation (never the clock).
          const ss = data.server_sessions?.[ev.session];
          if (!ss) return { duplicate: false, applied: "checkout_terminal:unknown_session" };
          if (ss.state === "completed") return { duplicate: false, applied: "checkout_terminal:after_completion_ignored" };
          ss.state = ev.state;
          const r = ss.reservation_id ? data.launch_reservations?.[ss.reservation_id] : undefined;
          if (r && r.state === "open") {
            const holdUntil = r.terms_hold_until ? Date.parse(r.terms_hold_until) : 0;
            if (holdUntil && this.now().getTime() < holdUntil) {
              return { duplicate: false, applied: `checkout_terminal:${ev.state}:reservation_held` };
            }
            r.state = "released"; r.released_at = nowIso; r.release_reason = ev.state;
            afterSeatChange();
            return withLinkActions({ duplicate: false, applied: `checkout_terminal:${ev.state}:reservation_released` });
          }
          return { duplicate: false, applied: `checkout_terminal:${ev.state}` };
        }
        case "customer_card": {
          // A card on the customer of a trial: no renewal at the end of the trial (cancel_at_period_end), at once.
          const trials = Object.entries(subs).filter(([, st]) => ev.customer && st.customer === ev.customer && st.trial_origin && st.status === "trialing" && !st.charged);
          if (!trials.length) return { duplicate: false, applied: "customer_card:no_trial" };
          const operator_actions = trials.map(([sub]) => queueAction("stop_trial_charges", "trial_card_added", { subscription: sub, priority: "urgent" }));
          return { duplicate: false, applied: `customer_card:stop_trial_charges:${operator_actions.length}`, operator_actions };
        }
        case "charge_refunded": {
          // Julien 29/11 20h23: only a FULL refund cuts the key and releases the launch seat.
          // A partial refund is ignored (ambiguous: a goodwill credit must not end access).
          linkPayment(ev.subscription, ev.invoice, ev.payment_intent);
          if (!ev.fully_refunded) return { duplicate: false, applied: "charge_refunded:partial_ignored" };
          let subId = ev.subscription || (ev.invoice ? invoices[ev.invoice] : undefined) || (ev.payment_intent ? pis[ev.payment_intent] : undefined);
          if (!subId && ev.customer) {
            const live = [...new Set(byCustomer(ev.customer).filter((r) => r.stripe_subscription && r.status !== "canceled").map((r) => r.stripe_subscription!))];
            if (live.length === 1) subId = live[0];
            else if (live.length > 1) return { duplicate: false, applied: "charge_refunded:ambiguous_customer" };
            else {
              const all = [...new Set(byCustomer(ev.customer).map((r) => r.stripe_subscription).filter((x): x is string => !!x))];
              if (all.length === 1) subId = all[0];
            }
          }
          if (!subId) return { duplicate: false, applied: "charge_refunded:unlinked" };
          linkPayment(subId, ev.invoice, ev.payment_intent);
          const already = bySub(subId)?.status === "canceled";
          const ok = setSubStatus(subId, "canceled", ev.created, ev.customer);
          const released = ok && releaseSeat(subId);
          return { duplicate: false, applied: "charge_refunded:" + (already ? "already_canceled" : "canceled") + (released ? ":launch_seat_released" : "") };
        }
        case "dispute": {
          const recs = byCustomer(ev.customer);
          for (const r of recs) r.disputed_at = this.now().toISOString();
          return { duplicate: false, applied: `dispute_flagged:${recs.length}` };
        }
        default:
          return { duplicate: false, applied: "ignored" };
      }
    });
  }

  private view(rec: SubscriptionRecord, data?: StoreFile): SubscriptionView {
    this.rollPeriod(rec);
    this.endTrialLocallyIfDue(rec);
    return {
      ok: true,
      status: rec.status,
      plan_id: rec.plan_id,
      quota: rec.quota,
      used_this_period: rec.used,
      next_reset: nextMonthStart(this.now()).toISOString(),
      default_lang: rec.default_lang,
      key_hint: rec.key_hint,
      ...(rec.expires_at ? { expires_at: rec.expires_at, trial_expired: this.isTrialExpired(rec) } : {}),
      ...(rec.launch_overflow_at ? { launch_seat: "not_granted_seats_full" as const }
        : rec.trial_end_seats_full_at && rec.status === "trialing" ? { launch_seat: "not_available_at_trial_end" as const, ...(rec.trial_end_at ? { trial_end_at: rec.trial_end_at } : {}) } : {}),
      ...(data ? { key_delivery: this.keyDeliveryView(data, rec) } : {}),
      ...((rec.status === "past_due" || rec.status === "canceled") && !rec.expires_at ? { pdf_access_until: postTerminationAccessUntil(rec).toISOString() } : {}),
      api_key: null,
    };
  }

  private keyDeliveryView(data: StoreFile, rec: SubscriptionRecord): NonNullable<SubscriptionView["key_delivery"]> {
    const ds = (data.key_deliveries ?? []).filter((d) => d.key_hash === rec.key_hash && !d.superseded_at);
    const d = ds[ds.length - 1];
    if (!d) return { channel: "email_link", status: "unavailable" };
    if (d.revealed_at) return { channel: "email_link", status: "revealed" };
    if (Date.parse(d.expires_at) <= this.now().getTime()) return { channel: "email_link", status: "expired", expires_at: d.expires_at };
    return { channel: "email_link", status: d.sent_at ? "sent" : d.send_error ? "failed" : "pending", expires_at: d.expires_at };
  }

  /**
   * Julien 24/11 (Q7 option B): a NEW secure link when the email did not arrive or the link expired, without paying
   * again. Only while the key was never revealed (so never used): the unrevealed key is rotated, every previous link
   * is invalidated, the new link goes to the payer's address on file only, frequency limited (KEY_LINK_RESEND).
   */
  /**
   * Arbitrage (b) — the real click to subscribe after a trial. Launch trial: atomic check + SHORT reservation (as in a),
   * then a server Checkout Session tied to the trial's customer. Full → LAUNCH_SEATS_FULL; Essentiel €29 only with explicit
   * consent (its own server session, no seat). No answer → nothing is created → the trial ends without charge.
   * No reservation exists before this click (J-3 is information only).
   */
  requestTrialConversion(key_hash: string, o: { choice: "launch" | "essentiel"; consent?: { quote: string; at: string };
    /** Julien 16h09: the human answered « M’abonner maintenant » after the notice, with this price shown (€ excl. VAT / month). */
    subscribe_now?: { confirmed?: boolean; price_eur_excl_vat?: number } }): Promise<
    | { ok: true; plan_id: string; reservation_id?: string; customer?: string; trial_subscription: string; lang: string; trial_end_at?: string; consent_essentiel?: boolean }
    | ToolError> {
    return this.tx(async (data) => {
      const rec = data.subscriptions.find((r) => r.key_hash === key_hash);
      const sub = rec?.stripe_subscription;
      if (!rec || !sub || rec.status !== "trialing" || rec.expires_at) {
        return toolError("NOT_IN_TRIAL", "Only a trial subscription can be continued this way.", false, "Tell the human in one sentence that there is nothing to do for this key.");
      }
      const nowIso = this.now().toISOString();
      const base = { trial_subscription: sub, lang: rec.default_lang ?? "fr", ...(rec.stripe_customer ? { customer: rec.stripe_customer } : {}), ...(rec.trial_end_at ? { trial_end_at: rec.trial_end_at } : {}) };
      /**
       * Julien 16h09 (option A): before ANY payment page, the notice word for word + the price; the human must answer
       * « M’abonner maintenant » for THIS price. Otherwise: no session, no reservation, nothing recorded.
       */
      const confirmation = (plan_id: string): ToolError | null => {
        const fr = (rec.default_lang ?? "fr").toLowerCase().startsWith("fr");
        const price = trialConversionPriceText(plan_id, rec.default_lang ?? "fr");
        if (o.subscribe_now?.confirmed === true && o.subscribe_now.price_eur_excl_vat === price.eur) return null;
        const notice = fr ? TRIAL_CONVERSION_NOTICE_TEXTS.fr : TRIAL_CONVERSION_NOTICE_TEXTS.en;
        const label = fr ? SUBSCRIBE_NOW_LABELS.fr : SUBSCRIBE_NOW_LABELS.en;
        return toolError("SUBSCRIBE_NOW_CONFIRMATION_REQUIRED", "The human must first read the notice and explicitly confirm subscribing now at the price shown.", false,
          `Show the human, word for word, conversion_notice_localized and the price price_text_localized, then ask them to answer « ${label} ». Only if they do, call request_trial_conversion again with subscribe_now_confirmed=true and price_shown_eur_excl_vat=${price.eur}${plan_id === "essentiel" && o.choice === "essentiel" ? " (and the Essentiel consent: human_confirmed=true, consent_quote)" : ""}. Otherwise do nothing: no payment page, the trial simply ends at the end of the 14 days with no charge.`,
          { ...(fr ? { message_localized: "Avant tout paiement, il faut lire ce texte puis confirmer explicitement « M’abonner maintenant » au prix affiché.", message_lang: "fr" as const, message_en: "The human must first read the notice and explicitly confirm subscribing now at the price shown." } : {}),
            plan_id, price_eur_excl_vat: price.eur, price_text_localized: price.text, conversion_notice_localized: notice, confirm_label_localized: label, conversion_notice_en: TRIAL_CONVERSION_NOTICE_TEXTS.en,
            ...(rec.trial_end_at ? { trial_end_at: rec.trial_end_at } : {}) });
      };
      if (o.choice === "essentiel") {
        if (!o.consent?.quote.trim()) return toolError("CONSENT_REQUIRED", "Explicit consent to Essentiel at €29 excl. VAT / month is required.", false, "Ask the human once whether they accept €29 excl. VAT / month; call again with human_confirmed=true and their words in consent_quote. Without consent the trial ends with no charge.", consentRequiredMessage("essentiel", rec.default_lang));
        const need = confirmation("essentiel");
        if (need) return need;
        rec.conversion_requested_at = nowIso;
        rec.essentiel_consent = { quote: o.consent.quote.slice(0, 500), at: o.consent.at };
        return { ok: true as const, plan_id: "essentiel", consent_essentiel: true, ...base };
      }
      if (rec.plan_id !== LAUNCH_PLAN_ID) {
        const need = confirmation(rec.plan_id);
        if (need) return need;
        rec.conversion_requested_at = nowIso;
        return { ok: true as const, plan_id: rec.plan_id, ...base };
      }
      const max = this.o.launchSeatsMax ?? LAUNCH_SEATS_MAX;
      if (this.seatsUsed(data) >= max) {
        rec.conversion_requested_at = nowIso;
        rec.trial_end_seats_full_at ??= nowIso;
        return toolError("LAUNCH_SEATS_FULL", SEATS_FULL_TEXTS.conversion.en.replace("{max}", String(max)), false,
          "Tell the human in two sentences: the launch price is full, so nothing will be charged at the end of the trial unless they choose the Essentiel plan at €29 excl. VAT / month (otherwise no charge: the trial simply ends). If they explicitly accept €29, call request_trial_conversion with choice=\"essentiel\", human_confirmed=true and their words in consent_quote (the notice and « M’abonner maintenant » at €29 then follow).",
          { max, ...(rec.trial_end_at ? { trial_end_at: rec.trial_end_at } : {}), ...localizedMessage(SEATS_FULL_TEXTS.conversion, rec.default_lang, { max: String(max) }) });
      }
      const need = confirmation(LAUNCH_PLAN_ID);
      if (need) return need;
      rec.conversion_requested_at = nowIso;
      const r = this.newReservation(data, "trial_conversion");
      return { ok: true as const, plan_id: LAUNCH_PLAN_ID, reservation_id: r.id, ...base };
    });
  }

  /**
   * Arbitrage (g) Q6 — operator: replace a key (lost / compromised) WITHOUT touching the seat: the old key stops working,
   * the new one is delivered only through a one-time email link (sent by the running server's delivery service).
   */
  /**
   * Arbitrage (g) Q6: new key, same record and seat. Recette phase 3 (écart 8): the email settings of THIS process are no
   * longer required (the operator CLI usually runs without them): the one-time link is queued (`queued`) and sent when
   * the server with key email resumes its queue (KeyDeliveryService.resume). `email_configured` tells the CLI to warn.
   */
  reissueKey(ref: string): Promise<{ ok: true; id: string; previous: string; delivery: PendingKeyDelivery; masked_email: string; queued: true; email_configured: boolean } | { ok: false; error: "not_found" | "ambiguous" | "canceled" | "no_email" }> {
    return this.tx(async (data) => {
      const rec = this.findKey(data, ref);
      if (rec === "not_found" || rec === "ambiguous") return { ok: false as const, error: rec };
      if (rec.status === "canceled") return { ok: false as const, error: "canceled" as const };
      if (!rec.email) return { ok: false as const, error: "no_email" as const };
      const wrap = await this.getWrapKey();
      const now = this.now().toISOString();
      for (const d of (data.key_deliveries ?? []).filter((x) => x.key_hash === rec.key_hash)) { this.clearDeliverySecrets(d); d.superseded_at ??= now; }
      const api_key = newSecret("xvc_", 32);
      const oldHash = rec.key_hash;
      rec.key_hash = hashSecret(api_key);
      rec.key_hint = api_key.slice(-4);
      for (const q of data.pairings) if (q.key_hash === oldHash) q.key_hash = rec.key_hash;
      for (const h of Object.values(data.launch_seats?.holders ?? {})) if (h.key_hash === oldHash) h.key_hash = rec.key_hash;
      const delivery = this.newDelivery(data, api_key, rec.key_hash, rec.email, rec.default_lang ?? "fr", wrap);
      (data.operator_log ??= []).push({ at: now, action: "reissue_key", id: keyIdOf(rec.key_hash), detail: `previous=${keyIdOf(oldHash)}` });
      return { ok: true as const, id: keyIdOf(rec.key_hash), previous: keyIdOf(oldHash), delivery, masked_email: maskEmail(rec.email), queued: true as const, email_configured: this.keyDeliveryEnabled };
    });
  }

  resendKeyLink(pairing_code: string): Promise<{ ok: true; delivery: PendingKeyDelivery; masked_email: string } | ToolError> {
    return this.tx(async (data) => {
      const p = data.pairings.find((x) => x.code_hash === hashSecret(pairing_code.trim()));
      if (!p || p.state !== "active" || !p.key_hash) return toolError("PAIRING_EXPIRED", "Unknown pairing code, or no paid subscription on it yet.", false, "Call get_subscription with the pairing_code first.");
      const rec = data.subscriptions.find((r) => r.key_hash === p.key_hash);
      if (!rec) return toolError("PAIRING_EXPIRED", "Subscription no longer exists.", false, "Call present_to_client.");
      if (!this.keyDeliveryEnabled) return toolError("KEY_EMAIL_UNAVAILABLE", "Key links by email are not available on this server.", false, "Tell the human that the operator will send the key link; do not ask for anything else.");
      if (!rec.email) return toolError("KEY_EMAIL_UNAVAILABLE", "No payer email on file for this subscription.", false, "Tell the human that the operator will send the key link; do not ask for anything else.");
      const mine = (data.key_deliveries ?? []).filter((d) => d.key_hash === rec.key_hash);
      if (mine.some((d) => d.revealed_at) || rec.used > 0) {
        return toolError("KEY_ALREADY_REVEALED", "The key was already shown once through the email link: it cannot be sent again.", false,
          "Tell the human: the key was already displayed once; if it was lost, they must contact the operator (the key will be replaced). Do not ask them to paste any key here.");
      }
      const now = this.now().getTime();
      const recent = (rec.key_link_resends ?? []).filter((t) => Date.parse(t) > now - 24 * 3600e3);
      const last = recent.length ? Math.max(...recent.map((t) => Date.parse(t))) : 0;
      if (last && now - last < KEY_LINK_RESEND.minIntervalMs) {
        return toolError("RATE_LIMITED", "A new link was sent a few minutes ago.", true, "Tell the human to check their inbox (and spam folder); a new link can be requested later.", { retry_after_seconds: Math.ceil((KEY_LINK_RESEND.minIntervalMs - (now - last)) / 1000) });
      }
      if (recent.length >= KEY_LINK_RESEND.maxPer24h) {
        const oldest = Math.min(...recent.map((t) => Date.parse(t)));
        return toolError("RATE_LIMITED", "Too many new links in 24 hours.", true, "Tell the human to check their inbox; otherwise the operator can help.", { retry_after_seconds: Math.ceil((oldest + 24 * 3600e3 - now) / 1000) });
      }
      const wrap = await this.getWrapKey();
      for (const d of mine) { this.clearDeliverySecrets(d); d.superseded_at = new Date(now).toISOString(); }
      const api_key = newSecret("xvc_", 32);
      const oldHash = rec.key_hash;
      rec.key_hash = hashSecret(api_key);
      rec.key_hint = api_key.slice(-4);
      for (const q of data.pairings) if (q.key_hash === oldHash) q.key_hash = rec.key_hash;
      for (const h of Object.values(data.launch_seats?.holders ?? {})) if (h.key_hash === oldHash) h.key_hash = rec.key_hash;
      rec.key_link_resends = [...recent, new Date(now).toISOString()];
      const delivery = this.newDelivery(data, api_key, rec.key_hash, rec.email, rec.default_lang ?? p.lang, wrap);
      (data.operator_log ??= []).push({ at: new Date(now).toISOString(), action: "resend_key_link", id: keyIdOf(rec.key_hash), detail: `previous=${keyIdOf(oldHash)}` });
      return { ok: true as const, delivery, masked_email: maskEmail(rec.email) };
    });
  }

  getSubscription(q: { pairing_code?: string; api_key?: string }): Promise<SubscriptionView | ToolError> {
    return this.tx((data) => {
      if (q.api_key) {
        const rec = data.subscriptions.find((s) => s.key_hash === hashSecret(q.api_key!.trim()));
        if (!rec) return toolError("INVALID_KEY", "This API key is not recognised.", false, "Call get_subscription with the pairing_code from request_upgrade, or present_to_client to start a subscription.");
        return this.view(rec);
      }
      if (!q.pairing_code) return toolError("INVALID_KEY", "Give either the pairing_code returned by request_upgrade or the API key.", false, "Call get_subscription with pairing_code.");
      const p = data.pairings.find((x) => x.code_hash === hashSecret(q.pairing_code!.trim()));
      if (!p) return toolError("PAIRING_EXPIRED", "Unknown or expired pairing code.", false, "Call present_to_client again, then request_upgrade after the human's consent.", { next_tool: "present_to_client" });
      if (p.state === "seats_full") {
        return toolError("LAUNCH_SEATS_FULL", SEATS_FULL_TEXTS.paid_full.en, false,
          "Tell the human in two sentences: the payment was received but the launch price was already full; the operator will refund it and cancel the subscription (no automatic switch to another price). Nothing to do now, and do not pay again. Do not ask anything.",
          { payment_received: true, api_key: null, operator_review: "refund_and_cancel", ...localizedMessage(SEATS_FULL_TEXTS.paid_full, p.lang) });
      }
      if (p.state === "trial_refused") {
        // Point 2 (recette 2 ter): not "NOT_PAID_YET" — the trial was refused (card collected / Stripe end behaviour).
        return toolError("TRIAL_REFUSED", "This trial was refused: a V1 trial must start without a card and end without any charge.", false,
          "Tell the human in two sentences: the trial could not start because a card was requested; nothing was charged and the operator cancels that trial. They can start a new trial with request_upgrade(trial=true), without a card.",
          { api_key: null, next_tool: "request_upgrade" });
      }
      if (p.state === "refused") {
        return toolError("CHECKOUT_REFUSED", "This payment did not come from a payment page created by XVcache for this request: no key was issued.", false,
          "Tell the human in two sentences: no key could be issued for that payment; if money was taken, the operator refunds it and cancels the subscription. Call request_upgrade again to get a valid payment page.",
          { api_key: null, next_tool: "request_upgrade" });
      }
      if (p.state === "pending") {
        if (Date.parse(p.expires_at) <= this.now().getTime()) {
          return toolError("PAIRING_EXPIRED", "The payment link expired before payment.", false, "Call request_upgrade again (the consent already given can be reused if the human confirms it in this conversation).", { next_tool: "request_upgrade" });
        }
        return toolError("NOT_PAID_YET", "The human has not completed checkout yet.", true, "Wait for the human to finish checkout (do not ask again), then call get_subscription again.", { retry_after_seconds: 20 });
      }
      const rec = data.subscriptions.find((s) => s.key_hash === p.key_hash);
      if (!rec) return toolError("PAIRING_EXPIRED", "Subscription no longer exists.", false, "Call present_to_client.");
      delete p.api_key_once; // legacy stores: erased, never returned (key by email link only)
      const view = this.view(rec, data);
      const paidSession = Object.values(data.server_sessions ?? {}).find((x) => x.pairing_hash === p.code_hash && x.state === "completed" && typeof x.amount_total === "number" && !!x.currency);
      return { ...view, ...(rec.email ? { masked_email: maskEmail(rec.email) } : {}), ...(paidSession ? { paid_amount: { amount_total: paidSession.amount_total!, currency: paidSession.currency! } } : {}) };
    });
  }
}
