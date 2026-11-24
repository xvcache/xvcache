/**
 * Arbitrages (a), (b), (d) — Julien 24/11/2026 14h02 / Oracle 4ae28c4d: every payment page is a Checkout Session CREATED
 * BY THE SERVER through StripeServerApi (restricted key — design only, mocked in tests, not wired in V1):
 * - launch: the short reservation is taken atomically with the pairing (createPairingIfAvailable) BEFORE Stripe is called;
 *   if Stripe refuses / is unreachable, no session exists and the reservation is released at once;
 * - Essentiel (€29) has its own price; trials (14 days, no card, cancelled at the end) are self-service and rate limited;
 * - price id, amount, currency and interval come from the price table (configuration), never from the code.
 */
import { checkoutRef, checkoutRefFromCodeHash, hashSecret, type SubscriptionStore } from "./subscriptions.js";
import type { Billing, CheckoutRequest, CheckoutResult } from "./plans.js";
import type { PriceTable, PriceTableEntry } from "./stripe-price-table.js";
import { EXPECTED_CURRENCY, PRICE_INTERVAL_DEFAULT, V1_PLAN_PRICES } from "./v1-rules.js";
import { checkoutExpiresAt, type StripeServerApi } from "./stripe-server-api.js";

export type ConversionCheckoutRequest = {
  key_hash: string; plan_id: string; trial_subscription: string; lang: string;
  reservation_id?: string; customer?: string; consent_essentiel?: boolean;
};
export interface ServerBilling extends Billing {
  readonly serverSessions: true;
  createConversionCheckout(req: ConversionCheckoutRequest): Promise<CheckoutResult>;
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

export function serverCheckoutBilling(o: { api: StripeServerApi; store: SubscriptionStore; priceTable: PriceTable; publicBaseUrl: string; now?: () => Date }): ServerBilling {
  const now = o.now ?? (() => new Date());
  const base = o.publicBaseUrl.replace(/\/+$/, "");
  // Oracle phase 3 (point 4): Stripe substitutes {CHECKOUT_SESSION_ID}; /checkout/done shows that session's known state.
  const urls = { success_url: `${base}/checkout/done?session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${base}/checkout/cancel` };
  const iso = (sec: number) => new Date(sec * 1000).toISOString();
  return {
    live: true,
    serverSessions: true,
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
        throw e;
      }
    },
  };
}

export function isServerBilling(b: Billing | undefined): b is ServerBilling {
  return !!b && (b as Partial<ServerBilling>).serverSessions === true && typeof (b as Partial<ServerBilling>).createConversionCheckout === "function";
}
