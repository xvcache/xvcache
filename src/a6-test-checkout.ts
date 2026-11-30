/**
 * Test A6 (Julien, 30/11/2026 16h36 : « Vrai achat à 19 €, remboursé juste après »).
 *
 * Commande opérateur, exécutée SUR LE SERVEUR (jamais par HTTP, jamais par un outil MCP) :
 *   xvcache-remote --a6-checkout --email <adresse> [--plan launch|essentiel] [--lang fr|en]
 *
 * - Crée UNE Checkout Session serveur SANS essai (débit réel au paiement), enregistrée dans le store comme toute session
 *   serveur : le webhook existant émet la clé, réserve la place de lancement et, au remboursement total (charge.refunded),
 *   coupe la clé et libère la place (9d95e18).
 * - Verrous : XVCACHE_A6_TEST_EMAIL doit être défini et égal à --email (insensible à la casse) ; l'e-mail est prérempli sur
 *   la page de paiement ; une clé restreinte est obligatoire ; la table de prix doit avoir le même livemode que la clé.
 * - N'ouvre PAS la vente : plans.json payment_live et TRIAL_LIVE restent à false, et request_upgrade public répond toujours
 *   BILLING_UNAVAILABLE (texte SALES_NOT_OPEN) car le serveur ne branche aucun billing public.
 * - Sortie : l'URL de paiement (valable ~30 min) et le code d'appairage, une seule fois sur stdout. Jamais de clé.
 */
import { checkoutRef, type SubscriptionStore } from "./subscriptions.js";
import type { PriceTable } from "./stripe-price-table.js";
import { planPrice } from "./server-checkout.js";
import { checkoutExpiresAt, type StripeServerApi } from "./stripe-server-api.js";
import { LAUNCH_PLAN_ID } from "./v1-rules.js";
import { PAID_PLAN_ID } from "./plans.js";

export const A6_TEST_EMAIL_ENV = "XVCACHE_A6_TEST_EMAIL";
export const A6_CONSENT_QUOTE = "Test A6 opérateur — Julien 30/11/2026 16h36 : « Vrai achat à 19 €, remboursé juste après »";

export type A6Args = { email?: string; plan_id: string; lang: "fr" | "en" };
export type A6Result =
  | { ok: true; checkout_url: string; expires_at: string; pairing_code: string; session_id: string; plan_id: string; livemode: boolean }
  | { ok: false; error: string };

/** Parses `--a6-checkout --email x [--plan launch] [--lang fr]`; returns null when the command is not --a6-checkout. */
export function parseA6Args(argv: readonly string[]): A6Args | null {
  if (argv[0] !== "--a6-checkout") return null;
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const plan = (get("--plan") ?? LAUNCH_PLAN_ID).trim();
  const lang = (get("--lang") ?? "fr").trim() === "en" ? "en" : "fr";
  return { email: get("--email")?.trim(), plan_id: plan, lang };
}

export async function createA6TestCheckout(o: {
  args: A6Args; env: Record<string, string | undefined>; store: SubscriptionStore; api: StripeServerApi | undefined;
  keyLivemode: boolean | undefined; priceTable: PriceTable | undefined; publicBaseUrl: string; now?: () => Date;
}): Promise<A6Result> {
  const allowed = (o.env[A6_TEST_EMAIL_ENV] ?? "").trim().toLowerCase();
  const email = (o.args.email ?? "").trim().toLowerCase();
  if (!allowed) return { ok: false, error: `${A6_TEST_EMAIL_ENV} is not set: the A6 command is disabled` };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "--email <address> is required" };
  if (email !== allowed) return { ok: false, error: `--email does not match ${A6_TEST_EMAIL_ENV}: refused` };
  if (o.args.plan_id !== LAUNCH_PLAN_ID && o.args.plan_id !== PAID_PLAN_ID) return { ok: false, error: `--plan must be ${LAUNCH_PLAN_ID} or ${PAID_PLAN_ID}` };
  if (!o.api || o.keyLivemode === undefined) return { ok: false, error: "no restricted Stripe key configured" };
  if (!o.priceTable) return { ok: false, error: "price table missing or invalid" };
  if (o.priceTable.livemode !== o.keyLivemode) return { ok: false, error: `price table livemode=${o.priceTable.livemode} does not match the key (livemode=${o.keyLivemode})` };
  if (!/^https:\/\//.test(o.publicBaseUrl)) return { ok: false, error: "XVCACHE_PUBLIC_URL (https) is required for the return pages" };
  // Julien 30/11 17h07: when the operator test price (19.00 € incl. VAT, XVCACHE_A6_TEST_PRICE_ID) is configured, A6 uses
  // it, and only for the launch plan; otherwise the public price of the table (19 € excl. VAT + VAT).
  const op = o.priceTable.operator_test;
  if (op && o.args.plan_id !== op.plan_id) return { ok: false, error: `the operator test price is for --plan ${op.plan_id} only` };
  let price: { price_id: string };
  if (op) price = { price_id: op.price_id };
  else {
    try { price = planPrice(o.priceTable, o.args.plan_id); } catch { return { ok: false, error: `no price configured for plan ${o.args.plan_id}` }; }
  }
  const now = o.now ?? (() => new Date());
  const made = await o.store.createPairingIfAvailable({ plan_id: o.args.plan_id, lang: o.args.lang, consent: { quote: A6_CONSENT_QUOTE, at: now().toISOString() } });
  if (!("pairing_code" in made)) return { ok: false, error: "launch_seats_full" in made ? "launch seats full" : "rate limited" };
  const base = o.publicBaseUrl.replace(/\/+$/, "");
  try {
    const s = await o.api.createCheckoutSession({
      plan_id: o.args.plan_id, price_id: price.price_id, client_reference_id: checkoutRef(made.pairing_code),
      expires_at: checkoutExpiresAt(now()), locale: o.args.lang, customer_email: email,
      metadata: { plan_id: o.args.plan_id, price_id: price.price_id, xvcache_origin: "server", xvcache_test: "a6", ...(made.reservation_id ? { reservation_id: made.reservation_id } : {}) },
      success_url: `${base}/checkout/done?session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${base}/checkout/cancel`,
    });
    const expires_at = new Date(s.expires_at * 1000).toISOString();
    await o.store.registerServerSession({ session_id: s.id, expires_at, plan_id: o.args.plan_id, trial: false, purpose: "new", pairing_code: made.pairing_code, ...(made.reservation_id ? { reservation_id: made.reservation_id } : {}) });
    return { ok: true, checkout_url: s.url, expires_at, pairing_code: made.pairing_code, session_id: s.id, plan_id: o.args.plan_id, livemode: o.keyLivemode };
  } catch (e) {
    if (made.reservation_id) await o.store.releaseReservationWithoutSession(made.reservation_id);
    return { ok: false, error: `checkout not created: ${e instanceof Error ? e.message : String(e)}` };
  }
}
