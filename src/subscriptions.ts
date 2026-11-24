import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { toolError, type ToolError } from "./errors.js";
import { EXPECTED_CURRENCY, LAUNCH_PLAN_ID, LAUNCH_SEATS_MAX, LAUNCH_SEAT_RELEASE_POLICY, TRIAL_DAYS, TRIAL_PDF_ACCESS_DAYS, launchSeatReleased, FULL_SEATS_POLICY, DUPLICATE_PAYMENT_POLICY, TRIAL_CONVERSION_FULL_POLICY, type SeatReleasePolicy, type PaidWithoutSeatAction } from "./v1-rules.js";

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
  /** Action chosen by TRIAL_CONVERSION_FULL_POLICY for that case. */
  launch_overflow_action?: PaidWithoutSeatAction;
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
export type OperatorLogLine = { at: string; action: "create_trial_key" | "revoke_key"; id: string; detail?: string };

/**
 * 0.3.0 — key delivery by email: a ONE-TIME link valid a short time (24 h by default).
 * Only the SHA-256 of the link token is stored; the API key is stored encrypted with a key derived from the
 * link token (AES-256-GCM), so neither the store file alone nor the email ever reveals the key.
 * The ciphertext is erased as soon as the key is revealed, or when the link expires.
 */
export type KeyDeliveryRecord = {
  token_hash: string;
  key_hash: string;
  email: string;
  lang: string;
  created_at: string;
  expires_at: string;
  sent_at?: string;
  send_error?: string;
  revealed_at?: string;
  enc?: { iv: string; ct: string; tag: string };
  /** Stripe event that minted this delivery; used to re-queue the email on a retry. */
  event_id?: string;
  /** Link token wrapped with the server-side delivery-wrap.key (not the raw token). */
  token_wrap?: { iv: string; ct: string; tag: string };
};

/** Returned once by applyBillingEvent to the webhook, which emails the link. Never persisted in clear. */
export type PendingKeyDelivery = { token: string; token_hash: string; email: string; lang: string; expires_at: string };

export type DeliveryState = "valid" | "revealed" | "expired" | "unknown";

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
  state: "pending" | "active" | "seats_full";
  seats_full_action?: PaidWithoutSeatAction;
  key_hash?: string;
  /** Plain key kept only between activation and the first get_subscription, then erased. */
  api_key_once?: string;
};

type StripeSubState = { status: SubscriptionStatus; at: number; customer?: string; /** price ids of the subscription items (from customer.subscription.*) */ price_ids?: string[] };

/** Money received without a key or a seat: to refund / cancel / switch by the operator (never executed by default). */
export type OperatorAction = {
  id: string;
  at: string;
  kind: PaidWithoutSeatAction;
  reason: "launch_seats_full" | "duplicate_payment" | "launch_seats_full_on_conversion";
  event_id: string;
  subscription?: string;
  customer?: string;
  session?: string;
  status: "pending" | "executed" | "failed";
  done_at?: string;
  error?: string;
};

type StoreFile = {
  version: 1;
  subscriptions: SubscriptionRecord[];
  pairings: PairingRecord[];
  /** L4 webhook: ids of Stripe events already applied (idempotence), most recent last. */
  stripe_events?: string[];
  /** L4 webhook: last known status per Stripe subscription (events can arrive out of order). */
  stripe_subs?: Record<string, StripeSubState>;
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
  };
  /** Sandbox recette fixes: refunds / cancellations / plan switches to do (see OperatorAction). */
  operator_actions?: OperatorAction[];
};

export type LaunchSeatsView = { max: number; held: number; available: number; overflow: number };

/** Normalised billing event (built from a verified Stripe event by stripe-webhook.ts). */
export type BillingEvent =
  | { id: string; created: number; kind: "checkout_completed"; session: string; ref: string | null; customer?: string; subscription?: string; paid: boolean; email?: string; locale?: string; plan_id?: string;
      /** V1: true only when money was actually collected (payment_status "paid" and amount_total > 0); a trial checkout is false. */
      first_payment?: boolean; amount_total?: number; currency?: string;
      /** Set by the webhook when the price check recognised a Stripe trial checkout (0 € now, price from metadata). */
      trial?: boolean }
  | { id: string; created: number; kind: "subscription_status"; subscription: string; customer?: string; status: SubscriptionStatus; cancel_at_period_end?: boolean; price_ids?: string[] }
  | { id: string; created: number; kind: "invoice_paid" | "invoice_failed"; subscription?: string; customer?: string; amount_paid?: number; currency?: string }
  | { id: string; created: number; kind: "dispute"; customer?: string; charge?: string }
  | { id: string; created: number; kind: "ignored"; type: string };

export type BillingResult = { duplicate: boolean; applied: string; delivery?: PendingKeyDelivery; rejected?: "launch_seats_full" | "currency_mismatch"; operator_action?: OperatorAction; duplicate_payment?: boolean };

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

export function postTerminationAccessUntil(rec: Pick<SubscriptionRecord, "ended_at" | "period_start" | "created_at">): Date {
  return new Date(Date.parse(terminationStartedAt(rec)) + POST_TERMINATION_ACCESS_DAYS * MS_PER_DAY);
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
  launch_seat?: "not_granted_seats_full";
  launch_overflow_action?: PaidWithoutSeatAction;
  /** past_due / canceled: last day to download PDFs of existing proofs (A4). */
  pdf_access_until?: string;
  /** Plain API key: returned once (first get_subscription after activation), null afterwards. */
  api_key: string | null;
};

export class SubscriptionStore {
  private chain: Promise<unknown> = Promise.resolve();

  /**
   * @param o.keyDeliveryTtlMs when set (key delivery by email enabled), every key minted from a paid checkout that
   *   carries an email also gets a one-time link (see KeyDeliveryRecord). Unset = feature off (default).
   */
  constructor(private file: string, private now: () => Date = () => new Date(), private o: {
    keyDeliveryTtlMs?: number;
    /** V1 launch seats: release policy (default LAUNCH_SEAT_RELEASE_POLICY) and cap (default LAUNCH_SEATS_MAX). */
    seatReleasePolicy?: SeatReleasePolicy;
    launchSeatsMax?: number;
    /** Days of PDF access after the end of a trial key (default TRIAL_PDF_ACCESS_DAYS = 90). */
    trialPdfAccessDays?: number;
    /** Overrides of the V1 policies (tests / future decision of Julien). */
    fullSeatsPolicy?: PaidWithoutSeatAction;
    trialConversionFullPolicy?: PaidWithoutSeatAction;
  } = {}) {}

  get fullSeatsPolicy(): PaidWithoutSeatAction { return this.o.fullSeatsPolicy ?? FULL_SEATS_POLICY; }
  get trialConversionFullPolicy(): PaidWithoutSeatAction { return this.o.trialConversionFullPolicy ?? TRIAL_CONVERSION_FULL_POLICY; }

  /** Operator actions (refund / cancel / switch) recorded by the webhook. No personal data. */
  operatorActions(): Promise<OperatorAction[]> {
    return this.tx((data) => [...(data.operator_actions ?? [])], false);
  }

  markOperatorAction(id: string, r: { ok: boolean; error?: string }): Promise<void> {
    return this.tx((data) => {
      const a = (data.operator_actions ?? []).find((x) => x.id === id);
      if (!a) return;
      a.status = r.ok ? "executed" : "failed";
      a.done_at = this.now().toISOString();
      if (r.error) a.error = r.error.replace(/[\r\n]+/g, " ").slice(0, 200); else delete a.error;
    });
  }

  /** Price ids of a Stripe subscription, as last seen in customer.subscription.* events (undefined if unknown). */
  subscriptionPriceIds(sub: string | null | undefined): Promise<string[] | undefined> {
    if (!sub) return Promise.resolve(undefined);
    return this.tx((data) => data.stripe_subs?.[sub]?.price_ids, false);
  }

  /** V1: launch seats taken / left (no personal data). */
  launchSeats(): Promise<LaunchSeatsView> {
    return this.tx((data) => {
      const max = this.o.launchSeatsMax ?? LAUNCH_SEATS_MAX;
      const held = Object.keys(data.launch_seats?.holders ?? {}).length;
      return { max, held, available: Math.max(0, max - held), overflow: (data.launch_seats?.overflow ?? []).length };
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
    data.key_deliveries.push({
      token_hash, key_hash, email, lang,
      created_at: created.toISOString(), expires_at,
      enc: sealKey(api_key, token, token_hash),
      token_wrap: sealWith(wrap, token, token_hash),
      ...(event_id ? { event_id } : {}),
    });
    return { token, token_hash, email, lang, expires_at };
  }

  private unwrapDelivery(d: KeyDeliveryRecord, wrap: Buffer | null): PendingKeyDelivery | undefined {
    if (!d.token_wrap || !wrap || d.revealed_at || !d.enc) return undefined;
    if (Date.parse(d.expires_at) <= this.now().getTime()) return undefined;
    try {
      const token = openWith(wrap, d.token_wrap, d.token_hash);
      if (hashSecret(token) !== d.token_hash) return undefined;
      return { token, token_hash: d.token_hash, email: d.email, lang: d.lang, expires_at: d.expires_at };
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
      let api_key = pairing?.api_key_once;
      if (!api_key) {
        const rec = data.subscriptions.find((s) => s.key_hash === d.key_hash);
        if (!rec) return undefined;
        api_key = newSecret("xvc_", 32);
        rec.key_hash = hashSecret(api_key);
        rec.key_hint = api_key.slice(-4);
        if (pairing) {
          pairing.key_hash = rec.key_hash;
          pairing.api_key_once = api_key;
        }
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
  deliveryState(token: string): Promise<{ state: DeliveryState; lang: string; expires_at?: string }> {
    return this.tx((data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === hashSecret(token));
      if (!d) return { state: "unknown" as const, lang: "en" };
      if (d.revealed_at) return { state: "revealed" as const, lang: d.lang };
      if (!d.enc || Date.parse(d.expires_at) <= this.now().getTime()) return { state: "expired" as const, lang: d.lang };
      return { state: "valid" as const, lang: d.lang, expires_at: d.expires_at };
    }, false);
  }

  /** Reveal the key ONCE (POST from the page): decrypts, then erases the ciphertext. */
  revealDeliveredKey(token: string): Promise<{ ok: true; api_key: string; lang: string; key_hint: string } | { ok: false; state: Exclude<DeliveryState, "valid">; lang: string }> {
    return this.tx((data) => {
      const d = (data.key_deliveries ?? []).find((x) => x.token_hash === hashSecret(token));
      if (!d) return { ok: false as const, state: "unknown" as const, lang: "en" };
      if (d.revealed_at) return { ok: false as const, state: "revealed" as const, lang: d.lang };
      if (!d.enc || Date.parse(d.expires_at) <= this.now().getTime()) {
        this.clearDeliverySecrets(d);
        return { ok: false as const, state: "expired" as const, lang: d.lang };
      }
      const api_key = openKey(d.enc, token, d.token_hash);
      this.clearDeliverySecrets(d);
      d.revealed_at = this.now().toISOString();
      return { ok: true as const, api_key, lang: d.lang, key_hint: api_key.slice(-4) };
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

  operatorLog(): Promise<OperatorLogLine[]> {
    return this.tx((data) => [...(data.operator_log ?? [])], false);
  }

  authenticate(api_key: string | undefined | null): Promise<SubscriptionRecord | null> {
    if (!api_key) return Promise.resolve(null);
    const h = hashSecret(api_key.trim());
    return this.tx((data) => {
      const rec = data.subscriptions.find((s) => s.key_hash === h);
      if (!rec) return null;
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
  createPairing(o: { plan_id: string; lang: string; consent: { quote: string; at: string } }): Promise<{ pairing_code: string; expires_at: string }> {
    return this.tx((data) => {
      const pairing_code = newSecret("xvp_", 24);
      const created = this.now();
      const expires_at = new Date(created.getTime() + PAIRING_TTL_MS).toISOString();
      data.pairings = data.pairings.filter((p) => p.state !== "pending" || Date.parse(p.expires_at) > created.getTime() - 7 * PAIRING_TTL_MS);
      data.pairings.push({ code_hash: hashSecret(pairing_code), plan_id: o.plan_id, lang: o.lang, consent: o.consent, created_at: created.toISOString(), expires_at, state: "pending" });
      return { pairing_code, expires_at };
    });
  }

  /** Billing (L4 webhook) or operator: the payment / trial is confirmed → mint the key for this pairing. */
  activatePairing(pairing_code: string, o: { status: SubscriptionStatus; quota: number | null }): Promise<{ ok: boolean }> {
    return this.tx((data) => {
      const p = data.pairings.find((x) => x.code_hash === hashSecret(pairing_code));
      if (!p) return { ok: false };
      if (p.state === "active") return { ok: true };
      const api_key = newSecret("xvc_", 32);
      const rec = this.newRecord(api_key, { plan_id: p.plan_id, quota: o.quota, status: o.status, default_lang: p.lang });
      data.subscriptions.push(rec);
      p.state = "active";
      p.key_hash = rec.key_hash;
      p.api_key_once = api_key;
      return { ok: true };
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
      const bySub = (id?: string) => (id ? data.subscriptions.find((r) => r.stripe_subscription === id) : undefined);
      const byCustomer = (id?: string) => (id ? data.subscriptions.filter((r) => r.stripe_customer === id) : []);
      const setSubStatus = (subId: string, status: SubscriptionStatus, at: number, customer?: string, force = false): boolean => {
        const cur = subs[subId];
        if (cur && !force && cur.at > at) return false; // stale event
        if (cur && cur.status === "canceled" && status !== "canceled" && !force) return false; // canceled is final
        subs[subId] = { status, at, customer: customer ?? cur?.customer };
        const rec = bySub(subId);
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
        if (Object.keys(seats.holders).length >= seatMax) return false;
        seats.holders[holder] = { at: nowIso, event_id: ev.id, ...(key_hash ? { key_hash } : {}) };
        return true;
      };
      const releaseSeat = (holder: string): boolean => {
        if (!seats.holders[holder]) return false;
        delete seats.holders[holder];
        (seats.released ??= []).push({ holder, at: nowIso, event_id: ev.id });
        if (seats.released.length > 1000) seats.released.splice(0, seats.released.length - 1000);
        return true;
      };
      const seatOverflow = (holder: string, reason: "launch_seats_full" | "launch_seats_full_on_conversion" | "currency_mismatch") => {
        (seats.overflow ??= []).push({ event_id: ev.id, holder, at: nowIso, reason });
      };
      const queueAction = (kind: PaidWithoutSeatAction, reason: OperatorAction["reason"], subscription?: string): OperatorAction => {
        data.operator_actions ??= [];
        const same = data.operator_actions.find((a) => a.reason === reason && a.subscription && a.subscription === subscription);
        if (same) return same;
        const a: OperatorAction = {
          id: "act_" + randomBytes(8).toString("hex"), at: nowIso, kind, reason, event_id: ev.id, status: "pending",
          ...(subscription ? { subscription } : {}),
          ...("customer" in ev && ev.customer ? { customer: ev.customer } : {}),
          ...(ev.kind === "checkout_completed" ? { session: ev.session } : {}),
        };
        data.operator_actions.push(a);
        return a;
      };
      /** Checkout of a launch plan with money collected: the seat must be taken BEFORE any key is minted. */
      const launchCheckoutRefused = (plan: string | undefined, pairingRec?: PairingRecord): BillingResult | null => {
        if (ev.kind !== "checkout_completed" || plan !== LAUNCH_PLAN_ID || !ev.first_payment) return null;
        const holder = ev.subscription ?? `session:${ev.session}`;
        if ((ev.currency ?? "").toLowerCase() !== EXPECTED_CURRENCY) {
          seatOverflow(holder, "currency_mismatch");
          return { duplicate: false, applied: "currency_mismatch", rejected: "currency_mismatch" };
        }
        if (!takeSeat(holder)) {
          seatOverflow(holder, "launch_seats_full");
          // Recette fix 2: money was taken. The pairing says so (get_subscription must not answer NOT_PAID_YET) and an
          // operator action is queued according to FULL_SEATS_POLICY (never executed automatically by default).
          const kind = this.fullSeatsPolicy;
          if (pairingRec) { pairingRec.state = "seats_full"; pairingRec.seats_full_action = kind; }
          const operator_action = queueAction(kind, "launch_seats_full", ev.subscription);
          return { duplicate: false, applied: "launch_seats_full", rejected: "launch_seats_full", operator_action };
        }
        return null;
      };
      switch (ev.kind) {
        case "checkout_completed": {
          const p = ev.ref ? data.pairings.find((x) => checkoutRefFromCodeHash(x.code_hash) === ev.ref) : undefined;
          const email = isEmail(ev.email) ? ev.email.trim() : undefined;
          if (!p && ev.paid && email && this.keyDeliveryEnabled && ev.subscription) {
            // Paid on the public payment link without an AI pairing (e.g. from the website): the key is minted
            // and delivered ONLY through the one-time email link.
            if (data.subscriptions.some((r) => r.stripe_subscription === ev.subscription)) return { duplicate: false, applied: "checkout_already_active" };
            const refusedEmail = launchCheckoutRefused(ev.plan_id);
            if (refusedEmail) return refusedEmail;
            const known = subs[ev.subscription];
            const status: SubscriptionStatus = known?.status ?? (ev.trial ? "trialing" : "active");
            const lang = (ev.locale ?? "").toLowerCase().startsWith("fr") ? "fr" : "en";
            const api_key = newSecret("xvc_", 32);
            const rec = this.newRecord(api_key, { plan_id: ev.plan_id ?? "coffre-horodate", quota: null, status, default_lang: lang });
            rec.stripe_customer = ev.customer;
            rec.stripe_subscription = ev.subscription;
            rec.email = email;
            data.subscriptions.push(rec);
            if (!known) subs[ev.subscription] = { status, at: ev.created, customer: ev.customer };
            const delivery = wrap ? this.newDelivery(data, api_key, rec.key_hash, email, lang, wrap, ev.id) : undefined;
            return { duplicate: false, applied: `key_minted_email_only:${status}`, ...(delivery ? { delivery } : {}) };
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
              const operator_action = queueAction(DUPLICATE_PAYMENT_POLICY, "duplicate_payment", ev.subscription);
              return { duplicate: false, applied: "duplicate_payment", duplicate_payment: true, operator_action };
            }
            return { duplicate: false, applied: "checkout_already_active" };
          }
          const refused = launchCheckoutRefused(p.plan_id, p);
          if (refused) return refused;
          const api_key = newSecret("xvc_", 32);
          const rec = this.newRecord(api_key, { plan_id: p.plan_id, quota: null, status, default_lang: p.lang });
          rec.stripe_customer = ev.customer;
          rec.stripe_subscription = ev.subscription;
          if (email) rec.email = email;
          data.subscriptions.push(rec);
          p.state = "active";
          p.key_hash = rec.key_hash;
          p.api_key_once = api_key;
          if (ev.subscription && !known) subs[ev.subscription] = { status, at: ev.created, customer: ev.customer };
          if (seats.holders[ev.subscription ?? `session:${ev.session}`]) seats.holders[ev.subscription ?? `session:${ev.session}`].key_hash = rec.key_hash;
          const delivery = email && wrap ? this.newDelivery(data, api_key, rec.key_hash, email, p.lang, wrap, ev.id) : undefined;
          return { duplicate: false, applied: `key_minted:${status}`, ...(delivery ? { delivery } : {}) };
        }
        case "subscription_status": {
          const ok = setSubStatus(ev.subscription, ev.status, ev.created, ev.customer);
          if (ev.price_ids?.length) {
            subs[ev.subscription] ??= { status: ev.status, at: ev.created, customer: ev.customer };
            subs[ev.subscription].price_ids = ev.price_ids;
          }
          const released = (ok || ev.status === "canceled")
            && launchSeatReleased({ status: ev.status, cancel_at_period_end: ev.cancel_at_period_end }, this.o.seatReleasePolicy ?? LAUNCH_SEAT_RELEASE_POLICY)
            && releaseSeat(ev.subscription);
          return { duplicate: false, applied: (ok ? `status:${ev.status}${bySub(ev.subscription) ? "" : ":unlinked"}` : "stale_ignored") + (released ? ":launch_seat_released" : "") };
        }
        case "invoice_paid":
        case "invoice_failed": {
          const status: SubscriptionStatus = ev.kind === "invoice_paid" ? "active" : "past_due";
          // V1: first invoice actually paid (> 0) of a launch subscription (e.g. end of a Stripe trial) takes the seat.
          // A failed payment or a 0 € trial invoice never takes one.
          let seatNote = "";
          let conversionAction: OperatorAction | undefined;
          if (ev.kind === "invoice_paid" && ev.subscription && (ev.amount_paid ?? 0) > 0) {
            const rec = bySub(ev.subscription);
            if (rec && rec.plan_id === LAUNCH_PLAN_ID && !seats.holders[ev.subscription]) {
              if ((ev.currency ?? "").toLowerCase() !== EXPECTED_CURRENCY) {
                seatOverflow(ev.subscription, "currency_mismatch");
                seatNote = ":seat_not_counted_currency";
              } else if (takeSeat(ev.subscription, rec.key_hash)) {
                seatNote = ":launch_seat_taken";
              } else {
                seatOverflow(ev.subscription, "launch_seats_full_on_conversion");
                rec.launch_overflow_at = nowIso;
                rec.launch_overflow_action = this.trialConversionFullPolicy;
                conversionAction = queueAction(this.trialConversionFullPolicy, "launch_seats_full_on_conversion", ev.subscription);
                seatNote = ":launch_seats_full";
              }
            }
          }
          if (ev.subscription) {
            const cur = subs[ev.subscription];
            // A paid invoice never revives a trial into "active" before the subscription event says so,
            // and never reopens a canceled subscription.
            const extra = conversionAction ? { operator_action: conversionAction } : {};
            if (ev.kind === "invoice_paid" && cur?.status === "trialing") return { duplicate: false, applied: "trialing_kept" + seatNote, ...extra };
            const ok = setSubStatus(ev.subscription, status, ev.created, ev.customer);
            return { duplicate: false, applied: (ok ? `status:${status}` : "stale_ignored") + seatNote, ...extra };
          }
          return { duplicate: false, applied: "invoice_without_subscription" };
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

  private view(rec: SubscriptionRecord, api_key: string | null): SubscriptionView {
    this.rollPeriod(rec);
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
      ...(rec.launch_overflow_at ? { launch_seat: "not_granted_seats_full" as const, launch_overflow_action: rec.launch_overflow_action ?? this.trialConversionFullPolicy } : {}),
      ...((rec.status === "past_due" || rec.status === "canceled") && !rec.expires_at ? { pdf_access_until: postTerminationAccessUntil(rec).toISOString() } : {}),
      api_key,
    };
  }

  getSubscription(q: { pairing_code?: string; api_key?: string }): Promise<SubscriptionView | ToolError> {
    return this.tx((data) => {
      if (q.api_key) {
        const rec = data.subscriptions.find((s) => s.key_hash === hashSecret(q.api_key!.trim()));
        if (!rec) return toolError("INVALID_KEY", "This API key is not recognised.", false, "Call get_subscription with the pairing_code from request_upgrade, or present_to_client to start a subscription.");
        return this.view(rec, null);
      }
      if (!q.pairing_code) return toolError("INVALID_KEY", "Give either the pairing_code returned by request_upgrade or the API key.", false, "Call get_subscription with pairing_code.");
      const p = data.pairings.find((x) => x.code_hash === hashSecret(q.pairing_code!.trim()));
      if (!p) return toolError("PAIRING_EXPIRED", "Unknown or expired pairing code.", false, "Call present_to_client again, then request_upgrade after the human's consent.", { next_tool: "present_to_client" });
      if (p.state === "seats_full") {
        const refund = (p.seats_full_action ?? this.fullSeatsPolicy) === "refund_and_cancel";
        return toolError("LAUNCH_SEATS_FULL", "The payment was received, but the launch-price seats were all taken at that moment: no API key was issued.", false,
          refund
            ? "Tell the human in one or two sentences: the payment was received, the launch price was already full, so the operator will refund it and cancel the subscription; nothing else to do, and do not pay again. Do not ask anything."
            : "Tell the human in one or two sentences: the payment was received, the launch price was already full; the operator will contact them to offer the Essentiel plan (€29 excl. VAT / month, only with their consent) or refund them; do not pay again. Do not ask anything.",
          { payment_received: true, api_key: null, operator_action: p.seats_full_action ?? this.fullSeatsPolicy });
      }
      if (p.state === "pending") {
        if (Date.parse(p.expires_at) <= this.now().getTime()) {
          return toolError("PAIRING_EXPIRED", "The payment link expired before payment.", false, "Call request_upgrade again (the consent already given can be reused if the human confirms it in this conversation).", { next_tool: "request_upgrade" });
        }
        return toolError("NOT_PAID_YET", "The human has not completed checkout yet.", true, "Wait for the human to finish checkout (do not ask again), then call get_subscription again.", { retry_after_seconds: 20 });
      }
      const rec = data.subscriptions.find((s) => s.key_hash === p.key_hash);
      if (!rec) return toolError("PAIRING_EXPIRED", "Subscription no longer exists.", false, "Call present_to_client.");
      const once = p.api_key_once ?? null;
      delete p.api_key_once;
      return this.view(rec, once);
    });
  }
}
