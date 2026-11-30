/**
 * Clé Stripe restreinte (Julien 24/11/2026 17h27) — configuration et exécuteur HTTP.
 * - La clé vient UNIQUEMENT d'une variable d'environnement (champ masqué de l'hébergeur) : XVCACHE_STRIPE_RESTRICTED_KEY
 *   (ou l'alias STRIPE_RESTRICTED_KEY). Jamais dans le code, git, les notes, Obsidian ni une conversation.
 * - Dès qu'une clé restreinte est configurée (ou XVCACHE_STRIPE_KEY_MODE=restricted), le produit n'utilise JAMAIS une clé
 *   complète (sk_…) : ni en secours, ni après une erreur. Une configuration ambiguë (deux clés restreintes différentes, une clé
 *   complète présente à côté, une sk_ dans la variable restreinte, mode restreint sans clé) est refusée au démarrage.
 * - V1 / bac à sable : seules les clés de test (rk_test_) sont acceptées ; une rk_live_ est refusée (décision à prendre
 *   avec Julien avant la production).
 * - Aucun message, journal ou erreur ne contient la clé (redactStripeSecrets).
 */
import {
  StripeApiError, StripePermissionError, checkoutSessionRequest, trialCustomerRequest, trialSubscriptionRequest, stopTrialInvoiceRequests,
  stopTrialChargesRequest, cancelTrialSubscriptionRequest, runStripeSteps, normalizeStripePath, type StripeRequest, type StripeServerApi,
} from "./stripe-server-api.js";

export const STRIPE_RESTRICTED_KEY_ENVS: readonly string[] = Object.freeze(["XVCACHE_STRIPE_RESTRICTED_KEY", "STRIPE_RESTRICTED_KEY"]);
export const STRIPE_KEY_MODE_ENV = "XVCACHE_STRIPE_KEY_MODE";
/**
 * Test A6 (Julien 30/11/2026 16h36 : « Vrai achat à 19 €, remboursé juste après ») : une clé restreinte LIVE (rk_live_) n'est
 * acceptée que si cette variable vaut exactement "1". Sans elle, rk_live_ reste refusée comme avant. Elle n'ouvre pas la vente :
 * payment_live (plans.json) et TRIAL_LIVE restent à false, request_upgrade public répond toujours fermé (billing non branché).
 */
export const STRIPE_ALLOW_LIVE_KEY_ENV = "XVCACHE_STRIPE_ALLOW_LIVE_KEY";
const FULL_KEY = /^\s*sk_(test|live)_/;
const RESTRICTED_TEST = /^rk_test_[A-Za-z0-9]+$/;
const RESTRICTED_LIVE = /^rk_live_[A-Za-z0-9]+$/;

/** Masks every Stripe key-shaped value (secret, restricted, publishable; even partly starred by Stripe itself). */
export function redactStripeSecrets(s: string): string {
  // Stripe echoes a key as 'rk_test_...WXYZ' or 'rk_test_***WXYZ' in its 403 messages: the visible tail is masked too.
  return s.replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9*.]*[A-Za-z0-9*]/g, "$1_$2_***").replace(/\bwhsec_[A-Za-z0-9]+/g, "whsec_***");
}

export type StripeKeyResolution =
  | { ok: true; mode: "none" }
  | { ok: true; mode: "restricted"; key: string; source: string; livemode: boolean }
  | { ok: false; mode: "restricted"; error: "STRIPE_KEY_CONFIG_REFUSED"; reasons: string[]; diagnostic: string };

export function resolveStripeKey(env: Record<string, string | undefined>): StripeKeyResolution {
  const set = STRIPE_RESTRICTED_KEY_ENVS.filter((n) => (env[n] ?? "").trim());
  const modeRestricted = (env[STRIPE_KEY_MODE_ENV] ?? "").trim().toLowerCase() === "restricted";
  const liveAllowed = (env[STRIPE_ALLOW_LIVE_KEY_ENV] ?? "").trim() === "1";
  if (!set.length && !modeRestricted) return { ok: true, mode: "none" };
  const reasons: string[] = [];
  const values = [...new Set(set.map((n) => env[n]!.trim()))];
  if (!set.length) reasons.push(`missing: ${STRIPE_KEY_MODE_ENV}=restricted but no ${STRIPE_RESTRICTED_KEY_ENVS.join(" / ")}`);
  if (values.length > 1) reasons.push(`ambiguous: ${set.join(" and ")} hold two different keys`);
  for (const n of set) {
    const v = env[n]!.trim();
    if (FULL_KEY.test(v)) reasons.push(`not_restricted: ${n} holds a full secret key (sk_…), refused`);
    else if (RESTRICTED_LIVE.test(v)) { if (!liveAllowed) reasons.push(`live_key_refused: ${n} holds a live restricted key; only rk_test_ is allowed unless ${STRIPE_ALLOW_LIVE_KEY_ENV}=1`); }
    else if (!RESTRICTED_TEST.test(v)) reasons.push(`not_restricted: ${n} is not a restricted key (rk_test_… or rk_live_…)`);
  }
  for (const [n, v] of Object.entries(env)) {
    if (typeof v === "string" && FULL_KEY.test(v) && !STRIPE_RESTRICTED_KEY_ENVS.includes(n)) reasons.push(`full_key_present:${n} (a full secret key must not be in the environment of a restricted-key server; remove it)`);
  }
  if (reasons.length) {
    return { ok: false, mode: "restricted", error: "STRIPE_KEY_CONFIG_REFUSED", reasons,
      diagnostic: redactStripeSecrets(`Stripe key configuration REFUSED (restricted mode): ${reasons.join("; ")}. The key itself is never shown.`) };
  }
  return { ok: true, mode: "restricted", key: values[0], source: set[0], livemode: RESTRICTED_LIVE.test(values[0]) };
}

/** Startup check (xvcache-remote): exit code 2 on a refused configuration; lines never contain the key. */
export function stripeKeyStartupCheck(env: Record<string, string | undefined>): { exit_code: number | null; lines: string[] } {
  const r = resolveStripeKey(env);
  if (!r.ok) return { exit_code: 2, lines: [`xvcache-remote: ${r.diagnostic}`, `xvcache-remote: fix the environment (only ${STRIPE_RESTRICTED_KEY_ENVS[0]}=rk_test_…, no sk_ anywhere), then restart. Refusing to start.`] };
  if (r.mode === "none") return { exit_code: null, lines: [] };
  return { exit_code: null, lines: [`xvcache-remote: Stripe restricted key accepted (${r.livemode ? "rk_live" : "rk_test"}, from ${r.source}); no full secret key will ever be used.`] };
}

/**
 * HTTP executor of StripeServerApi bound to ONE restricted key. There is no other key in scope: an error never switches key.
 * 403 → StripePermissionError (STRIPE_PERMISSION_DENIED, never retried). Error texts are redacted.
 */
export function stripeHttpServerApi(cfg: { key: string; live?: boolean }, o: { fetch?: typeof fetch; baseUrl?: string } = {}): StripeServerApi {
  const live = cfg.live === true;
  if (RESTRICTED_LIVE.test(cfg.key) && !live) throw new Error("live restricted keys are refused unless explicitly allowed (test A6 only)");
  if (live ? !RESTRICTED_LIVE.test(cfg.key) : !RESTRICTED_TEST.test(cfg.key)) throw new Error(`a restricted key (${live ? "rk_live_" : "rk_test_"}…) is required; full secret keys are refused`);
  const key = cfg.key;
  const doFetch = o.fetch ?? fetch;
  const base = (o.baseUrl ?? "https://api.stripe.com").replace(/\/+$/, "");
  const send = async (req: StripeRequest): Promise<Record<string, any>> => {
    const body = new URLSearchParams(req.form).toString();
    let r: Response;
    try {
      r = await doFetch(base + req.path, { method: req.method, body: body || undefined,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded", ...(req.idempotency_key ? { "Idempotency-Key": req.idempotency_key } : {}) } });
    } catch {
      throw new StripeApiError(`Stripe ${req.method} ${normalizeStripePath(req.path)} → network error`, undefined);
    }
    const j = (await r.json().catch(() => ({}))) as Record<string, any>;
    if (r.status === 403) throw new StripePermissionError(req.method, req.path, typeof j.error?.code === "string" ? j.error.code : undefined);
    if (!r.ok) {
      const code = typeof j.error?.code === "string" ? j.error.code : undefined;
      throw new StripeApiError(redactStripeSecrets(`Stripe ${req.method} ${normalizeStripePath(req.path)} → ${r.status}${code ? ` ${code}` : ""}`), r.status, 0, code);
    }
    if (typeof j.livemode === "boolean" && j.livemode !== live) throw new StripeApiError(`Stripe ${req.method} ${normalizeStripePath(req.path)} → livemode response refused (${live ? "live" : "test"} key expected)`, 400, 0, "livemode_refused");
    return j;
  };
  return {
    async createCheckoutSession(p) { const s = await send(checkoutSessionRequest(p)); return { id: s.id, url: s.url, expires_at: s.expires_at }; },
    async createTrialSubscription(p) {
      // Correctifs rk_test: a known customer of this person is reused (no second customer).
      const c = p.customer ? { id: p.customer } : await send(trialCustomerRequest(p));
      let s: Record<string, any>;
      try { s = await send(trialSubscriptionRequest(p, c.id)); } catch (e) {
        // Step 1 failed AFTER the customer exists: keep the error TYPE (a 403 stays STRIPE_PERMISSION_DENIED) and report the customer.
        const w = e instanceof StripePermissionError ? new StripePermissionError(e.method, e.path, e.stripeCode, 1)
          : e instanceof StripeApiError ? new StripeApiError(e.message, e.status, 1, e.code) : undefined;
        if (!w) throw e;
        w.customer = c.id;
        throw w;
      }
      return { customer: c.id, subscription: s.id, status: s.status, cancel_at_period_end: s.cancel_at_period_end === true,
        ...(typeof s.trial_end === "number" ? { trial_end: s.trial_end } : {}), ...(typeof s.created === "number" ? { created: s.created } : {}) };
    },
    async stopTrialInvoice(invoice, subscription, fromStep = 0, onStepDone) { await runStripeSteps(async (q) => { await send(q); }, stopTrialInvoiceRequests(invoice, subscription), fromStep, onStepDone); },
    async stopTrialCharges(subscription) { await send(stopTrialChargesRequest(subscription)); },
    async cancelTrialSubscription(subscription) { await send(cancelTrialSubscriptionRequest(subscription)); },
  };
}
