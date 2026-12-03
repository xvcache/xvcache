/**
 * 0.5.0 (Julien 03/12/2026 22h08 « ouvre les vannes ») : branchement de la facturation du serveur hébergé
 * (serverCheckoutBilling : sessions Checkout créées par le serveur, essai créé par l'API) — seulement si TOUTES les
 * conditions sont réunies. Sinon la facturation reste éteinte, comme en 0.4.x, et le service démarre quand même.
 * Conditions : XVCACHE_PAYMENT_LIVE=true ; clé restreinte configurée et acceptée (une rk_live_ exige
 * XVCACHE_STRIPE_ALLOW_LIVE_KEY=1, contrôle déjà fait au démarrage) ; table de prix valide et de même livemode que la clé ;
 * secret webhook présent ; e-mail de clé RÉEL (XVCACHE_KEY_EMAIL=on, pas « outbox ») ; XVCACHE_PUBLIC_URL en https.
 * Aucune ligne ne contient de clé.
 */
import { resolveStripeKey, stripeHttpServerApi } from "./stripe-key-config.js";
import { serverCheckoutBilling, type ServerBilling } from "./server-checkout.js";
import type { StripeServerApi } from "./stripe-server-api.js";
import type { PriceTableLoad } from "./stripe-price-table.js";
import type { SubscriptionStore } from "./subscriptions.js";
import { assertTrialLiveAllowed } from "./v1-rules.js";
import { envFlagTrue, PAYMENT_LIVE_ENV, TRIAL_LIVE_ENV, setSalesFlags } from "./sales-flags.js";

export type SalesWiring = {
  billing: ServerBilling | undefined;
  /** Same executor, for the webhook's preventive actions (trial invoice stop, trial cancellation). */
  stripeServerApi: StripeServerApi | undefined;
  paymentLive: boolean;
  trialLive: boolean;
  livemode: boolean | undefined;
  lines: string[];
};

export function resolveSalesWiring(o: {
  env: Record<string, string | undefined>;
  store: SubscriptionStore;
  priceTable: PriceTableLoad;
  webhookSecret: string | undefined;
  /** Real key email configured (XVCACHE_KEY_EMAIL=on with all its settings). Outbox does not count. */
  keyEmailReal: boolean;
  publicBaseUrl: string;
  onOperatorAlert?: (m: string) => void;
  /** Tests only. */
  fetch?: typeof fetch;
}): SalesWiring {
  const lines: string[] = [];
  const off = (why: string): SalesWiring => {
    lines.push(`sales: billing off — ${why}`);
    setSalesFlags({ paymentLive: false, trialLive: false });
    return { billing: undefined, stripeServerApi: undefined, paymentLive: false, trialLive: false, livemode: undefined, lines };
  };
  if (!envFlagTrue(o.env[PAYMENT_LIVE_ENV])) return off(`${PAYMENT_LIVE_ENV} is not "true" (closed by default)`);
  const k = resolveStripeKey(o.env);
  if (!k.ok) return off("restricted Stripe key configuration refused");
  if (k.mode !== "restricted") return off("no restricted Stripe key configured (XVCACHE_STRIPE_RESTRICTED_KEY)");
  if (!o.priceTable.ok) return off(`price table ${o.priceTable.reason}`);
  if (o.priceTable.table.livemode !== k.livemode) return off(`price table livemode=${o.priceTable.table.livemode} does not match the key (livemode=${k.livemode})`);
  if (!o.webhookSecret) return off("STRIPE_WEBHOOK_SECRET missing (paid checkouts could not be confirmed)");
  if (!o.keyEmailReal) return off("real key email not configured (XVCACHE_KEY_EMAIL=on required; outbox does not deliver keys)");
  if (!/^https:\/\//.test(o.publicBaseUrl)) return off("XVCACHE_PUBLIC_URL (https) missing");
  const api = stripeHttpServerApi({ key: k.key, live: k.livemode }, o.fetch ? { fetch: o.fetch } : {});
  const billing = serverCheckoutBilling({ api, store: o.store, priceTable: o.priceTable.table, publicBaseUrl: o.publicBaseUrl, ...(o.onOperatorAlert ? { onOperatorAlert: o.onOperatorAlert } : {}) });
  let trialLive = false;
  if (envFlagTrue(o.env[TRIAL_LIVE_ENV])) {
    try { assertTrialLiveAllowed(true); trialLive = true; } catch (e) { lines.push(`sales: trial stays closed — ${e instanceof Error ? e.message : String(e)}`); }
  }
  setSalesFlags({ paymentLive: true, trialLive });
  lines.push(`sales: billing ON — server Checkout Sessions (${k.livemode ? "Stripe LIVE" : "Stripe TEST"}), key email on; trial ${trialLive ? "open" : "closed"}`);
  return { billing, stripeServerApi: api, paymentLive: true, trialLive, livemode: k.livemode, lines };
}
