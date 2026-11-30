/**
 * Arbitrage (c) — Julien 24/11/2026 14h02 / Oracle 4ae28c4d: a RESTRICTED Stripe key on the server, DESIGN ONLY.
 *
 * - No key is created (neither live nor test) and none is wired: `StripeServerApi` is an interface, mocked in the tests.
 * - The key would come only from the environment variable STRIPE_RESTRICTED_KEY_ENV (masked field of the host), never
 *   from the code, the notes or a conversation; a full secret key (sk_…) must be refused — restricted keys only (rk_…).
 * - Every request the server would ever send is built by the pure functions below, so the exact endpoint list is tested
 *   against RESTRICTED_KEY_ENDPOINTS (no refund endpoint: refunds stay human, Julien 24/11).
 */
import { LAUNCH_CHECKOUT, CHECKOUT_CONSENT, CHECKOUT_TAX, checkoutTermsAcceptanceMessage, STRIPE_CHECKOUT_EXPIRY_LIMITS_MINUTES, TRIAL_DAYS, TRIAL_STRIPE_REQUIREMENTS } from "./v1-rules.js";

export const STRIPE_RESTRICTED_KEY_ENV = "XVCACHE_STRIPE_RESTRICTED_KEY";

export type ServerCheckoutParams = {
  plan_id: string;
  price_id: string;
  /** Links the session to the pairing (or to the trial being converted). Never the key. */
  client_reference_id: string;
  /** Epoch seconds; 30 min to 24 h after creation (Stripe API, checkout.sessions.create expires_at). */
  expires_at: number;
  /** Existing Stripe customer (trial conversion): the session is tied to that customer. */
  customer?: string;
  locale?: "fr" | "en" | "auto";
  /** Test A6 only (operator command): the payer email is prefilled and locked on the Stripe page. */
  customer_email?: string;
  /** Self-service trial: 14 days, no card, cancelled at the end without a payment method. */
  trial?: boolean;
  metadata: Record<string, string>;
  success_url: string;
  cancel_url: string;
};
export type ServerCheckoutSession = { id: string; url: string; expires_at: number };

/** Julien 16h23: trial created directly by the API (no Checkout), cancellation scheduled in the creating request itself. */
export type TrialSubscriptionParams = {
  plan_id: string;
  price_id: string;
  email: string;
  /** Persisted BEFORE the first call; "-customer" / "-subscription" are appended per request. */
  idempotency_key: string;
  /** Public reference of the pairing (xvr_…), never the key. */
  trial_ref: string;
  lang: string;
  /** Sandbox recette only: a Stripe test clock (clock_…) for the customer. */
  test_clock?: string;
  /**
   * Correctifs rk_test: a customer Stripe already created for this person (earlier attempt failed after step 0): reused,
   * no POST /v1/customers (same customer, never a duplicate).
   */
  customer?: string;
};
export type TrialSubscriptionResult = { customer: string; subscription: string; status: string; cancel_at_period_end: boolean; trial_end?: number; /** Stripe `created` (epoch s), when known. */ created?: number };

/** Mockable executor. The hosted V1 server wires none (no Stripe key on the server). */
export interface StripeServerApi {
  /** POST /v1/checkout/sessions */
  createCheckoutSession(p: ServerCheckoutParams): Promise<ServerCheckoutSession>;
  /**
   * Julien 16h23: POST /v1/customers then POST /v1/subscriptions (trialCustomerRequest, trialSubscriptionRequest), each with
   * its Idempotency-Key. Throws StripeApiError (status undefined = network / response lost) on failure.
   */
  createTrialSubscription(p: TrialSubscriptionParams): Promise<TrialSubscriptionResult>;
  /**
   * Draft invoice of a trial that nobody agreed to pay: auto_advance=false, finalize without collection, void, cancel
   * (stopTrialInvoiceRequests). Starts at `fromStep` (retry after a partial failure: no second finalize); on failure throws
   * a StripeApiError carrying the HTTP status and the index of the step that failed (see runStripeSteps).
   * Oracle phase 3: `onStepDone(n)` is awaited after each successful step (n = steps done) so the progress is on disk
   * before the next call — a process stopped between finalize and void resumes at the void after a restart.
   */
  stopTrialInvoice(invoice: string, subscription: string, fromStep?: number, onStepDone?: StepDone): Promise<void>;
  /** A payment method appeared on a trial (e.g. portal): no renewal at the end of the trial (no invoice at all). */
  stopTrialCharges(subscription: string): Promise<void>;
  /** A trial replaced by a paid server session, or started outside the server: cancelled now, without invoice. */
  cancelTrialSubscription(subscription: string): Promise<void>;
}

export type StripeRequest = { method: "POST" | "DELETE"; path: string; form: Record<string, string>; /** Idempotency-Key header */ idempotency_key?: string };
export type StepDone = (stepsDone: number) => Promise<void> | void;

/** Error of a Stripe call: HTTP status (undefined = network error) and index of the step that failed in a chain. */
export class StripeApiError extends Error {
  /** `code`: Stripe's error.code when the executor has it (e.g. "invalid_canceled_subscription_fields"). */
  constructor(message: string, readonly status?: number, readonly step: number = 0, readonly code?: string) {
    super(message);
    this.name = "StripeApiError";
  }
  /**
   * Correctifs rk_test (Mochi 18h06): trial creation failed at step 1 (POST /v1/subscriptions) AFTER Stripe created this
   * customer (cus_…). Kept by the caller (reused on the replay / next attempt of the same person), never deleted.
   */
  customer?: string;
}
/**
 * Oracle phase 3 (point 2): refused BEFORE any Stripe call — the object's XVcache mark was never verified on a signed
 * webhook event. Never retried (a human checks the object in the Dashboard).
 */
export class XvcacheMarkError extends StripeApiError {
  readonly nonTransient = true;
  constructor(readonly object: string) {
    super(`XVcache mark not verified for ${object}: no Stripe call made`, undefined, 0);
    this.name = "XvcacheMarkError";
  }
}
/** "/v1/subscriptions/sub_123" → "/v1/subscriptions/:id" (the matrix form; object ids are not secrets but stay out of types). */
export function normalizeStripePath(p: string): string {
  return p.replace(/\/(sub|in|cs|cus|pm|pi|ch|re)_[A-Za-z0-9_]+/g, "/:id");
}
/**
 * Julien 17h27: Stripe refused the request for lack of permission (HTTP 403) — the restricted key does not cover it.
 * Never retried, never retried with another key; one deduplicated human action (fix_stripe_permission).
 */
export class StripePermissionError extends StripeApiError {
  readonly nonTransient = true;
  readonly stripeCode?: string;
  constructor(readonly method: string, rawPath: string, stripeCode?: string, step = 0) {
    const p = normalizeStripePath(rawPath);
    super(`Stripe permission denied (STRIPE_PERMISSION_DENIED) on ${method} ${p}: the restricted key lacks this permission`, 403, step, "STRIPE_PERMISSION_DENIED");
    this.name = "StripePermissionError";
    this.path = p;
    this.stripeCode = stripeCode;
  }
  readonly path: string;
}
/** Recette phase 3: 429 (rate limit, test clock advancing) and 5xx / network errors are retried; any other 4xx is not. */
export function isTransientStripeError(e: unknown): boolean {
  if (e instanceof XvcacheMarkError || e instanceof StripePermissionError) return false;
  const status = e instanceof StripeApiError ? e.status : (e as { status?: unknown })?.status;
  if (typeof status !== "number") return true;
  return status === 429 || status >= 500;
}
/**
 * Post-recette f20104a (point 2): Stripe refused a change because the subscription is ALREADY canceled. Seen in the recette
 * (P4G-stripe-appels.jsonl): POST /v1/subscriptions/:id → 400 invalid_request_error / invalid_canceled_subscription_fields
 * « A canceled subscription can only update its cancellation_details and metadata. » Only that exact 400 counts: any other
 * 4xx (unknown object, bad parameter, permission…) still goes to a human.
 */
export const STRIPE_ALREADY_CANCELED_CODES: readonly string[] = Object.freeze(["invalid_canceled_subscription_fields"]);
export function stripeSaysAlreadyCanceled(e: unknown): boolean {
  if (!(e instanceof StripeApiError) || e instanceof XvcacheMarkError || e.status !== 400) return false;
  if (e.code) return STRIPE_ALREADY_CANCELED_CODES.includes(e.code);
  return STRIPE_ALREADY_CANCELED_CODES.some((c) => new RegExp(`\\b${c}\\b`).test(e.message)) || /A canceled subscription can only update/i.test(e.message);
}
/** Runs a chain of requests from `fromStep`; a failure is rethrown as StripeApiError with its step index. */
export async function runStripeSteps(send: (r: StripeRequest) => Promise<void>, reqs: readonly StripeRequest[], fromStep = 0, onStepDone?: StepDone): Promise<void> {
  for (let i = Math.max(0, fromStep); i < reqs.length; i++) {
    try { await send(reqs[i]); } catch (e) {
      const status = e instanceof StripeApiError ? e.status : typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : undefined;
      const code = e instanceof StripeApiError ? e.code : typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : undefined;
      throw new StripeApiError(e instanceof Error ? e.message : String(e), status, i, code);
    }
    await onStepDone?.(i + 1);
  }
}

export function checkoutExpiresAt(now: Date, minutes: number = LAUNCH_CHECKOUT.expiresMinutes): number {
  const m = Math.min(Math.max(minutes, STRIPE_CHECKOUT_EXPIRY_LIMITS_MINUTES.min), STRIPE_CHECKOUT_EXPIRY_LIMITS_MINUTES.max);
  return Math.floor(now.getTime() / 1000) + m * 60;
}

/** Exact form of POST /v1/checkout/sessions (card only, one recurring price, metadata on the session AND the subscription). */
export function checkoutSessionRequest(p: ServerCheckoutParams): StripeRequest {
  const f: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": p.price_id,
    "line_items[0][quantity]": "1",
    client_reference_id: p.client_reference_id,
    expires_at: String(p.expires_at),
    success_url: p.success_url,
    cancel_url: p.cancel_url,
  };
  // Recette 29/11/2026 (D1): Stripe rejects payment_method_types on Checkout Sessions; use allowed_payment_method_types.
  LAUNCH_CHECKOUT.paymentMethodTypes.forEach((t, i) => { f[`allowed_payment_method_types[${i}]`] = t; });
  if (p.customer) f.customer = p.customer;
  else if (p.customer_email) f.customer_email = p.customer_email;
  if (p.locale) f.locale = p.locale;
  // Julien 29/11 17h40: mandatory Terms checkbox + business VAT number on every server session (trial checkouts too).
  // Sophie C3 (relecture lot CGV c41de37): professional declaration + Terms acceptance, FR if locale is "fr", otherwise EN.
  f["consent_collection[terms_of_service]"] = CHECKOUT_CONSENT.termsOfService;
  f["custom_text[terms_of_service_acceptance][message]"] = checkoutTermsAcceptanceMessage(p.locale);
  if (CHECKOUT_CONSENT.taxIdCollection) {
    f["tax_id_collection[enabled]"] = "true";
    if (p.customer) {
      // Recette 29/11/2026 (D2): name=auto is not enough; Stripe also requires address=auto to save the tax ID.
      f["customer_update[name]"] = "auto";
      f["customer_update[address]"] = "auto";
    }
  }
  // Julien 30/11 17h01: prices excl. VAT + automatic tax; the billing address is the tax location (always collected).
  if (CHECKOUT_TAX.automaticTax) {
    f["automatic_tax[enabled]"] = "true";
    f.billing_address_collection = CHECKOUT_TAX.billingAddressCollection;
    if (p.customer) f["customer_update[address]"] = "auto";
  }
  for (const [k, v] of Object.entries(p.metadata)) { f[`metadata[${k}]`] = v; f[`subscription_data[metadata][${k}]`] = v; }
  if (p.trial) {
    f.payment_method_collection = TRIAL_STRIPE_REQUIREMENTS.payment_method_collection;
    f["subscription_data[trial_period_days]"] = String(TRIAL_DAYS);
    f["subscription_data[trial_settings][end_behavior][missing_payment_method]"] = TRIAL_STRIPE_REQUIREMENTS.missing_payment_method;
  } else {
    f.payment_method_collection = "always";
  }
  return { method: "POST", path: "/v1/checkout/sessions", form: f };
}

/** Julien 16h23 — step 1: the trial's customer (email for Stripe's records; the key link is sent by XVcache). */
export function trialCustomerRequest(p: TrialSubscriptionParams): StripeRequest {
  const form: Record<string, string> = {
    email: p.email,
    "metadata[xvcache_origin]": "server", "metadata[plan_id]": p.plan_id, "metadata[trial_ref]": p.trial_ref,
    "preferred_locales[0]": p.lang === "fr" ? "fr" : "en",
  };
  if (p.test_clock && /^clock_[A-Za-z0-9]+$/.test(p.test_clock)) form.test_clock = p.test_clock;
  return { method: "POST", path: "/v1/customers", form, idempotency_key: `${p.idempotency_key}-customer` };
}
/**
 * Julien 16h23 — step 2: the trial subscription, born with its cancellation at the end of the trial (no unprotected
 * interval): cancel_at_period_end=true in the creating request. During a trial the current period ends at trial_end, so
 * Stripe cancels it then, without invoice or proration, even with a card added and the server down. No payment method.
 */
export function trialSubscriptionRequest(p: TrialSubscriptionParams, customer: string): StripeRequest {
  return { method: "POST", path: "/v1/subscriptions", idempotency_key: `${p.idempotency_key}-subscription`, form: {
    customer, "items[0][price]": p.price_id, "items[0][quantity]": "1",
    trial_period_days: String(TRIAL_DAYS), cancel_at_period_end: "true",
    "trial_settings[end_behavior][missing_payment_method]": TRIAL_STRIPE_REQUIREMENTS.missing_payment_method,
    payment_behavior: "error_if_incomplete", collection_method: "charge_automatically",
    "metadata[xvcache_origin]": "server", "metadata[plan_id]": p.plan_id, "metadata[price_id]": p.price_id, "metadata[trial_ref]": p.trial_ref,
  } };
}

/** Stop a draft trial invoice before Stripe finalises it (~1 h after invoice.created), then end the trial without charge. */
export function stopTrialInvoiceRequests(invoice: string, subscription: string): StripeRequest[] {
  return [
    { method: "POST", path: `/v1/invoices/${invoice}`, form: { auto_advance: "false" } },
    { method: "POST", path: `/v1/invoices/${invoice}/finalize`, form: { auto_advance: "false" } },
    { method: "POST", path: `/v1/invoices/${invoice}/void`, form: {} },
    { method: "DELETE", path: `/v1/subscriptions/${subscription}`, form: { invoice_now: "false", prorate: "false" } },
  ];
}
export function stopTrialChargesRequest(subscription: string): StripeRequest {
  return { method: "POST", path: `/v1/subscriptions/${subscription}`, form: { cancel_at_period_end: "true" } };
}
export function cancelTrialSubscriptionRequest(subscription: string): StripeRequest {
  return { method: "DELETE", path: `/v1/subscriptions/${subscription}`, form: { invoice_now: "false", prorate: "false" } };
}

/** The complete list: anything else (refunds, payment links, customers, prices, portal…) is NOT granted to the key. */
/**
 * Every request the server can send, with the permission and the code that sends it (`used_by` = "file#symbol", checked by
 * the tests and listed in docs/STRIPE-V1-PRODUCTION.md section 2 undecies). No GET anywhere: no Read permission is needed.
 */
export const RESTRICTED_KEY_ENDPOINTS: readonly { method: string; path: string; permission: string; why: string; used_by: readonly string[] }[] = Object.freeze([
  { method: "POST", path: "/v1/checkout/sessions", permission: "Checkout Sessions: Write", why: "paid server sessions only: launch after the atomic reservation, Essentiel, trial conversion (trials no longer use Checkout)",
    used_by: ["src/server-checkout.ts#createCheckoutSession", "src/server-checkout.ts#createConversionCheckout", "src/stripe-server-api.ts#checkoutSessionRequest"] },
  { method: "POST", path: "/v1/customers", permission: "Customers: Write", why: "Julien 16h23: the customer of a trial created by the API (a subscription needs a customer); the server only ever creates (Stripe grants read/update with Write: accepted, never used)",
    used_by: ["src/server-checkout.ts#createTrialSubscription", "src/stripe-server-api.ts#trialCustomerRequest"] },
  { method: "POST", path: "/v1/subscriptions", permission: "Subscriptions: Write", why: "Julien 16h23: create the 14-day trial WITH cancel_at_period_end=true in the same request (no unprotected interval)",
    used_by: ["src/server-checkout.ts#createTrialSubscription", "src/stripe-server-api.ts#trialSubscriptionRequest"] },
  { method: "POST", path: "/v1/invoices/:id", permission: "Invoices: Write", why: "auto_advance=false on the draft invoice of a trial without consented conversion",
    used_by: ["src/subscriptions.ts#void_trial_invoice", "src/stripe-webhook.ts#stopTrialInvoice", "src/stripe-server-api.ts#stopTrialInvoiceRequests"] },
  { method: "POST", path: "/v1/invoices/:id/finalize", permission: "Invoices: Write", why: "finalise WITHOUT collection (auto_advance=false) so the invoice can be voided",
    used_by: ["src/subscriptions.ts#void_trial_invoice", "src/stripe-webhook.ts#stopTrialInvoice", "src/stripe-server-api.ts#stopTrialInvoiceRequests"] },
  { method: "POST", path: "/v1/invoices/:id/void", permission: "Invoices: Write", why: "void that invoice (no charge)",
    used_by: ["src/subscriptions.ts#void_trial_invoice", "src/stripe-webhook.ts#stopTrialInvoice", "src/stripe-server-api.ts#stopTrialInvoiceRequests"] },
  { method: "POST", path: "/v1/subscriptions/:id", permission: "Subscriptions: Write", why: "cancel_at_period_end=true on a trial created by Checkout before 16h23 (Julien 16h08), and again when a card appears on a trial whose scheduled cancellation was removed",
    used_by: ["src/subscriptions.ts#stop_trial_charges", "src/stripe-webhook.ts#stopTrialCharges", "src/stripe-server-api.ts#stopTrialChargesRequest"] },
  { method: "DELETE", path: "/v1/subscriptions/:id", permission: "Subscriptions: Write", why: "end a trial without charge (replaced by a paid subscription, Stripe answer without scheduled cancellation, or last step of the invoice stop chain)",
    used_by: ["src/subscriptions.ts#cancel_trial_subscription", "src/stripe-webhook.ts#cancelTrialSubscription", "src/stripe-server-api.ts#cancelTrialSubscriptionRequest", "src/stripe-server-api.ts#stopTrialInvoiceRequests"] },
]);
export const RESTRICTED_KEY_PERMISSIONS: Readonly<Record<string, "Write" | "Read" | "None">> = Object.freeze({
  "Checkout Sessions": "Write",
  Invoices: "Write",
  Subscriptions: "Write",
  Refunds: "None",
  "Payment Links": "None",
  "Customer portal": "None",
  Customers: "Write",
  Prices: "None",
  "Webhook Endpoints": "None",
});

/** A configured key must be a restricted one; a full secret key is refused (and never logged). */
export function restrictedKeyAccepted(value: string | undefined): { ok: true } | { ok: false; reason: "missing" | "not_restricted" } {
  const v = (value ?? "").trim();
  if (!v) return { ok: false, reason: "missing" };
  return /^rk_(test|live)_[A-Za-z0-9]+$/.test(v) ? { ok: true } : { ok: false, reason: "not_restricted" };
}
