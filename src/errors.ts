/**
 * Uniform tool errors: { code, message_localized, retryable, next_action }.
 * next_action never asks the lawyer anything, except for CONSENT_REQUIRED (the payment "yes").
 * Messages are English for now (message_lang); the calling AI translates them.
 */
export type ToolErrorCode =
  | "CONSENT_REQUIRED"
  /** Julien 16h09: the trial conversion notice was not shown / « M’abonner maintenant » not confirmed at the price shown. */
  | "SUBSCRIBE_NOW_CONFIRMATION_REQUIRED"
  /** Julien 16h23: a trial is created by the API and its key sent by email: an email is required. */
  | "EMAIL_REQUIRED"
  /** Julien 16h23: Stripe did not confirm the trial creation yet; replayed automatically with the same Idempotency-Key. */
  | "TRIAL_PENDING"
  | "PLAN_UNKNOWN"
  | "BILLING_UNAVAILABLE"
  | "PAYMENT_REQUIRED"
  | "ACCESS_ENDED"
  | "QUOTA_EXCEEDED"
  | "INVALID_KEY"
  | "PAIRING_EXPIRED"
  | "NOT_PAID_YET"
  | "HASH_INVALID"
  | "LABEL_INVALID"
  | "TSA_UNAVAILABLE"
  | "NOT_FOUND"
  | "PROOF_NOT_FOUND"
  | "PROOF_INVALID"
  | "TRIAL_EXPIRED"
  | "LAUNCH_SEATS_FULL"
  | "KEY_EMAIL_UNAVAILABLE"
  | "KEY_ALREADY_REVEALED"
  | "RATE_LIMITED"
  | "NOT_IN_TRIAL"
  | "TRIAL_REFUSED"
  | "CHECKOUT_REFUSED"
  /** Sophie 29/11 point 2: the price accepted is not the price that would be billed now (launch seats re-read). */
  | "PRICE_CHANGED";

export type ToolError = {
  ok: false;
  code: ToolErrorCode;
  message_localized: string;
  message_lang: string;
  retryable: boolean;
  next_action: string;
  [k: string]: unknown;
};

export function toolError(
  code: ToolErrorCode,
  message: string,
  retryable: boolean,
  next_action: string,
  extra: Record<string, unknown> = {},
): ToolError {
  return { ok: false, code, message_localized: message, message_lang: "en", retryable, next_action, ...extra };
}

export function isToolError(x: unknown): x is ToolError {
  return !!x && typeof x === "object" && (x as { ok?: unknown }).ok === false && typeof (x as { code?: unknown }).code === "string";
}
