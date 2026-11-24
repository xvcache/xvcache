/**
 * Arbitrages (a), (b), (d) — Julien 24/11/2026 14h02 / Oracle 4ae28c4d: every payment page is a Checkout Session CREATED
 * BY THE SERVER through StripeServerApi (restricted key — design only, mocked in tests, not wired in V1):
 * - launch: the short reservation is taken atomically with the pairing (createPairingIfAvailable) BEFORE Stripe is called;
 *   if Stripe refuses / is unreachable, no session exists and the reservation is released at once;
 * - Essentiel (€29) has its own price; trials (14 days, no card, cancelled at the end) are self-service and rate limited;
 * - price id, amount, currency and interval come from the price table (configuration), never from the code.
 */
import { checkoutRef, checkoutRefFromCodeHash, hashSecret, type SubscriptionStore, type PendingKeyDelivery, type OperatorAction, type TrialCreationRecord } from "./subscriptions.js";
import type { Billing, CheckoutRequest, CheckoutResult } from "./plans.js";
import type { PriceTable, PriceTableEntry } from "./stripe-price-table.js";
import { EXPECTED_CURRENCY, PRICE_INTERVAL_DEFAULT, V1_PLAN_PRICES } from "./v1-rules.js";
import { checkoutExpiresAt, isTransientStripeError, StripeApiError, StripePermissionError, type StripeServerApi } from "./stripe-server-api.js";

export type ConversionCheckoutRequest = {
  key_hash: string; plan_id: string; trial_subscription: string; lang: string;
  reservation_id?: string; customer?: string; consent_essentiel?: boolean;
};
/** Julien 16h23: result of a trial creation through the API (never a payment page). */
export type TrialCreationOutcome =
  | { state: "created"; delivery?: PendingKeyDelivery; masked_email?: string; operator_actions: OperatorAction[] }
  | { state: "pending" }
  | { state: "failed"; permission_denied?: true; operator_actions?: OperatorAction[];
      /** Correctifs rk_test: a Stripe customer exists (created before the failure): kept and reused, so never say « nothing was created ». */
      customer_kept?: true }
  | { state: "refused_unscheduled"; operator_actions: OperatorAction[] };
export interface ServerBilling extends Billing {
  readonly serverSessions: true;
  createConversionCheckout(req: ConversionCheckoutRequest): Promise<CheckoutResult>;
  /** Julien 16h23: the trial is created by the API, born with its cancellation at J+14 (no Checkout, no unprotected interval). */
  createTrial(req: { pairing_code: string; email: string }): Promise<TrialCreationOutcome>;
  /** Startup / timer: replays pending creations with their SAME Idempotency-Key; older than the window → human. */
  resumeTrialCreations(): Promise<{ outcomes: TrialCreationOutcome[]; unconfirmed: OperatorAction[] }>;
}

/** The table entry of a plan, with the V1 terms checked (EUR, V1 amount, monthly). */
export function planPrice(table: PriceTable, plan_id: string): PriceTableEntry & { price_id: string } {
  const e = table.entries.find((x) => x.plan_id === plan_id && x.price_id);
  if (!e || !e.price_id) throw new Error(`no Stripe price configured for plan ${plan_id}`);
  const v1 = V1_PLAN_PRICES[plan_id];
  if (e.currency !== EXPECTED_CURRENCY || (v1 && e.amount !== v1.amount) || (e.interval ?? PRICE_INTERVAL_DEFAULT) !== PRICE_INTERVAL_DEFAULT) {
    throw new Error(`price table entry for ${plan_id} does not match the V1 terms`);
  }
  return e as PriceTableEntry & { price_id: string };
}

export function serverCheckoutBilling(o: { api: StripeServerApi; store: SubscriptionStore; priceTable: PriceTable; publicBaseUrl: string; now?: () => Date;
  /** Sandbox recette only (Julien 16h23 protocol): customers of new trials are created on this Stripe test clock. */
  testClock?: string;
  /** Julien 17h27: alert for a missing permission of the restricted key (once per endpoint; never contains a key). */
  onOperatorAlert?: (m: string) => void }): ServerBilling {
  const now = o.now ?? (() => new Date());
  const base = o.publicBaseUrl.replace(/\/+$/, "");
  // Oracle phase 3 (point 4): Stripe substitutes {CHECKOUT_SESSION_ID}; /checkout/done shows that session's known state.
  const urls = { success_url: `${base}/checkout/done?session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${base}/checkout/cancel` };
  const iso = (sec: number) => new Date(sec * 1000).toISOString();
  /** Julien 17h27: 403 → ONE deduplicated human action (high, not urgent: nothing was created, no money at stake) + one alert. */
  const alert = (m: string) => { try { (o.onOperatorAlert ?? ((x: string) => process.stderr.write(x + "\n")))(m); } catch { /* alerting never breaks billing */ } };
  const permissionDenied = async (e: StripePermissionError): Promise<OperatorAction[]> => {
    // Correctifs rk_test: a 403 at step 1 of a trial creation comes AFTER Stripe created the customer (e.customer).
    const orphan = e.customer;
    const { action, created } = await o.store.recordStripePermissionDenied({ method: e.method, path: e.path, ...(orphan ? { orphan_customer: orphan } : {}) });
    if (created) {
      alert(`[XVcache] operator action ${action.id} fix_stripe_permission (STRIPE_PERMISSION_DENIED) ${action.endpoint}: the restricted Stripe key lacks this permission; nothing is retried. `
        + (orphan ? `Stripe customer ${orphan} was created just before the refusal (orphan customer: no subscription, no payment method, nothing charged); it is kept and reused on the next attempt of the same person, never deleted automatically. `
          : "Nothing was created in Stripe. ")
        + "A human checks the key permissions in the Stripe Dashboard (xvcache-remote --billing-actions). The key is never shown.");
    }
    return created ? [action] : [];
  };
  /** One attempt (first call or replay): the SAME Idempotency-Key, so Stripe never creates a second customer / subscription. */
  const attempt = async (c: TrialCreationRecord & { email?: string }): Promise<TrialCreationOutcome> => {
    try {
      const res = await o.api.createTrialSubscription({ plan_id: c.plan_id, price_id: c.price_id, email: c.email ?? "", idempotency_key: c.idempotency_key,
        trial_ref: c.trial_ref, lang: c.lang, ...(o.testClock ? { test_clock: o.testClock } : {}),
        // Correctifs rk_test: the customer Stripe already created for this intent / this person is reused (never a duplicate).
        ...(c.customer && !c.subscription ? { customer: c.customer } : {}) });
      const done = await o.store.completeTrialCreation(c.id, res);
      if (!done.ok) return { state: "refused_unscheduled", operator_actions: done.operator_actions };
      return { state: "created", ...(done.delivery ? { delivery: done.delivery } : {}), ...(done.masked_email ? { masked_email: done.masked_email } : {}), operator_actions: done.operator_actions };
    } catch (e) {
      const transient = isTransientStripeError(e);
      const customer = e instanceof StripeApiError ? e.customer : undefined;
      const f = await o.store.failTrialCreation(c.id, { transient, error: e instanceof Error ? e.message : String(e), ...(customer ? { customer } : {}),
        ...(e instanceof StripePermissionError ? { permission: true } : {}) });
      const kept = !!f?.customer && !f.subscription;
      if (e instanceof StripePermissionError) return { state: "failed", permission_denied: true, operator_actions: await permissionDenied(e), ...(kept ? { customer_kept: true as const } : {}) };
      if (transient) return { state: "pending" };
      if (f?.orphan_action) {
        alert(`[XVcache] operator action ${f.orphan_action.id} stripe_orphan_customer: Stripe customer ${f.orphan_action.customer} was created but the trial subscription was refused by Stripe (${e instanceof StripeApiError ? `${e.status ?? "network"}${e.code ? ` ${e.code}` : ""}` : "error"}); orphan customer: no subscription, no payment method, nothing charged. It is kept and reused if the same person tries again; never deleted automatically (xvcache-remote --billing-actions).`);
      }
      return { state: "failed", ...(f?.orphan_action ? { operator_actions: [f.orphan_action] } : {}), ...(kept ? { customer_kept: true as const } : {}) };
    }
  };
  const inFlight = new Set<string>();
  return {
    live: true,
    serverSessions: true,
    async createTrial(req: { pairing_code: string; email: string }): Promise<TrialCreationOutcome> {
      const info = await o.store.pairingReservation(req.pairing_code);
      if (!info || !info.trial) throw new Error("unknown trial pairing");
      const price = planPrice(o.priceTable, info.plan_id);
      const c = await o.store.beginTrialCreation({ pairing_code: req.pairing_code, email: req.email, price_id: price.price_id });
      if ("code" in c) throw new Error("unknown trial pairing");
      if (c.state !== "pending") return c.state === "created" ? { state: "created", operator_actions: [] } : { state: "failed" };
      if (inFlight.has(c.id)) return { state: "pending" };
      inFlight.add(c.id);
      try { return await attempt(c); } finally { inFlight.delete(c.id); }
    },
    async resumeTrialCreations() {
      const r = await o.store.trialCreationsToResume();
      const outcomes: TrialCreationOutcome[] = [];
      for (const c of r.pending) {
        if (inFlight.has(c.id)) continue;
        inFlight.add(c.id);
        try { outcomes.push(await attempt(c)); } finally { inFlight.delete(c.id); }
      }
      return { outcomes, unconfirmed: r.unconfirmed };
    },
    async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
      if (!req.pairing_code) throw new Error("no pairing code");
      const info = await o.store.pairingReservation(req.pairing_code);
      if (!info) throw new Error("unknown pairing");
      try {
        const price = planPrice(o.priceTable, info.plan_id);
        const s = await o.api.createCheckoutSession({
          plan_id: info.plan_id, price_id: price.price_id, client_reference_id: checkoutRef(req.pairing_code),
          expires_at: checkoutExpiresAt(now()), locale: info.lang === "fr" ? "fr" : "auto", trial: info.trial,
          metadata: { plan_id: info.plan_id, price_id: price.price_id, xvcache_origin: "server", ...(info.reservation_id ? { reservation_id: info.reservation_id } : {}) },
          ...urls,
        });
        await o.store.registerServerSession({ session_id: s.id, expires_at: iso(s.expires_at), plan_id: info.plan_id, trial: info.trial, purpose: info.trial ? "trial" : "new", pairing_code: req.pairing_code, ...(info.reservation_id ? { reservation_id: info.reservation_id } : {}) });
        return { checkout_url: s.url, expires_at: iso(s.expires_at), pairing_code: req.pairing_code };
      } catch (e) {
        if (info.reservation_id) await o.store.releaseReservationWithoutSession(info.reservation_id);
        if (e instanceof StripePermissionError) await permissionDenied(e);
        throw e;
      }
    },
    async createConversionCheckout(req: ConversionCheckoutRequest): Promise<CheckoutResult> {
      try {
        const price = planPrice(o.priceTable, req.plan_id);
        // Public reference derived from a hash of the key hash: neither the key nor its hash goes to Stripe.
        const ref = checkoutRefFromCodeHash(hashSecret(`conversion:${req.key_hash}`));
        const s = await o.api.createCheckoutSession({
          plan_id: req.plan_id, price_id: price.price_id, client_reference_id: ref, expires_at: checkoutExpiresAt(now()),
          locale: req.lang === "fr" ? "fr" : "auto", ...(req.customer ? { customer: req.customer } : {}),
          metadata: { plan_id: req.plan_id, price_id: price.price_id, xvcache_origin: "server", converts_subscription: req.trial_subscription,
            ...(req.reservation_id ? { reservation_id: req.reservation_id } : {}), ...(req.consent_essentiel ? { consent_essentiel: "1" } : {}) },
          ...urls,
        });
        await o.store.registerServerSession({ session_id: s.id, expires_at: iso(s.expires_at), plan_id: req.plan_id, trial: false, purpose: "trial_conversion",
          key_hash: req.key_hash, converts_subscription: req.trial_subscription, ...(req.reservation_id ? { reservation_id: req.reservation_id } : {}), ...(req.consent_essentiel ? { consent_essentiel: true } : {}) });
        return { checkout_url: s.url, expires_at: iso(s.expires_at) };
      } catch (e) {
        if (req.reservation_id) await o.store.releaseReservationWithoutSession(req.reservation_id);
        if (e instanceof StripePermissionError) await permissionDenied(e);
        throw e;
      }
    },
  };
}

export function isServerBilling(b: Billing | undefined): b is ServerBilling {
  return !!b && (b as Partial<ServerBilling>).serverSessions === true && typeof (b as Partial<ServerBilling>).createConversionCheckout === "function";
}
