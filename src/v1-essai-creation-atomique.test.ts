/**
 * Julien 24/11/2026 16h23 (t244u) — « La coupure dans les premières secondes reste un défaut bloquant. L'annulation à J+14
 * doit être programmée dès la création de l'essai côté Stripe, ou par un mécanisme équivalent sans intervalle non protégé. »
 * Écrit en TDD (tests AVANT le code). Aucun appel Stripe : StripeServerApi est SIMULÉ (faux Stripe avec Idempotency-Key).
 *  C1. requêtes exactes (spec OpenAPI Stripe 2026-11-18) : POST /v1/customers puis POST /v1/subscriptions avec
 *      cancel_at_period_end=true DÈS LA CRÉATION, trial_period_days=14, missing_payment_method=cancel, Idempotency-Key ;
 *  C2. l'essai n'utilise plus Checkout ; clé envoyée par e-mail ; annulation programmée dès le premier instant ;
 *  C3. jamais d'abonnement sans annulation programmée : échec → rien ; réponse anormale → annulé + humain ;
 *  C4. reprise durable : arrêt avant la réponse → rejeu avec la même Idempotency-Key, sans doublon ;
 *  C5. garde et « Ne pas annuler » conservés.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, type PendingKeyDelivery, type OperatorAction } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH, guardStripeServerApi, guardStripeBillingActions, XvcacheMarkError, type StripeBillingActions } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { StripeApiError, runStripeSteps, RESTRICTED_KEY_PERMISSIONS, type StripeServerApi, type ServerCheckoutParams, type ServerCheckoutSession, type StripeRequest } from "./stripe-server-api.js";
import { runOperatorCommand } from "./operator-keys.js";
import { keyEmailStartupDiagnostic } from "./key-delivery.js";
import type { PriceTable } from "./stripe-price-table.js";
import { TRIAL_CREATION, TRIAL_CANCEL_CONFIRM_MS, TRIAL_CREATION_REPLAY_MAX_MS, TRIAL_STARTED_TEXTS, EMAIL_REQUIRED_TEXTS } from "./v1-rules.js";
import { trialCustomerRequest, trialSubscriptionRequest, RESTRICTED_KEY_ENDPOINTS, type TrialSubscriptionParams, type TrialSubscriptionResult } from "./stripe-server-api.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXDIR = path.join(ROOT, "test", "fixtures", "stripe-sandbox-2026-11-24");
const P3 = JSON.parse(readFileSync(path.join(FIXDIR, "events-phase3.json"), "utf8")).events as Record<string, any>;
const P2 = JSON.parse(readFileSync(path.join(FIXDIR, "events.json"), "utf8")).events as Record<string, any>;
const SECRET = "whsec_local_fake_not_a_secret";
const PRICE_ESS = "price_1UfGnFCz8d2UHOH9Z8NL4LxY";
const PRICE_LAUNCH = "price_1UfGnHCz8d2UHOH9ZH4Lo7Kz";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: PRICE_ESS, lookup_key: "recette-2026-11-24-essentiel-29", amount: 2900, currency: "eur", interval: "month" },
  { plan_id: "launch", price_id: PRICE_LAUNCH, lookup_key: "recette-2026-11-24-lancement-19", amount: 1900, currency: "eur", interval: "month" },
] };

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-essai-atom-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
/** A REAL sandbox event, re-addressed; the provenance tag of the fixture is not part of what Stripe sends. */
function real(name: string, patch: (e: any) => void = () => {}): any {
  const e = clone(P3[name]);
  assert.ok(e, `fixture ${name}`);
  delete e._provenance;
  e.id = `${e.id}_o${++seq}`;
  e.created = Math.floor(Date.now() / 1000) + seq;
  if (e.type === "checkout.session.completed" && e.data?.object && e.data.object.consent == null) { e.data.object.consent = { promotions: null, terms_of_service: "accepted" }; e.data.object.consent_collection = { payment_method_reuse_agreement: null, promotions: "none", terms_of_service: "required" }; } // lot CGV 29/11 : les sessions exigent l'acceptation des CGV (consent_collection) ; un test peut la retirer via patch
  patch(e);
  return e;
}

type Fail = { status?: number; step?: number; message?: string };
/** Fake Stripe state shared across "restarts": objects created per Idempotency-Key (Stripe keeps keys at least 24 h). */
type FakeStripe = { customers: Map<string, string>; subscriptions: Map<string, TrialSubscriptionResult>; requests: { key: string; params: TrialSubscriptionParams }[] };
const fakeStripe = (): FakeStripe => ({ customers: new Map(), subscriptions: new Map(), requests: [] });
function mockApi(stripe: FakeStripe = fakeStripe()) {
  let n = 0;
  const m = {
    stripe,
    calls: [] as { op: string; args: unknown[] }[],
    sessions: [] as { p: ServerCheckoutParams; s: ServerCheckoutSession }[],
    failures: [] as Fail[],
    /** Next subscription id Stripe would give. */
    nextSub: "",
    /** Stripe ignores cancel_at_period_end (must never happen): the server must refuse such a trial. */
    returnUnscheduled: false,
    /** Stripe creates the objects, then the response is lost (process stopped / network cut before the answer). */
    loseResponse: false,
    /** Never answers (the process "dies" while waiting). */
    hang: false,
    async createCheckoutSession(p: ServerCheckoutParams) {
      m.calls.push({ op: "createCheckoutSession", args: [p] });
      const s = { id: `cs_test_c_${++n}_${seq}`, url: `https://checkout.stripe.com/c/pay/cs_test_c_${n}`, expires_at: p.expires_at };
      m.sessions.push({ p, s });
      return s;
    },
    maybeFail() {
      const f = m.failures.shift();
      if (f) throw new StripeApiError(f.message ?? `HTTP ${f.status}`, f.status, f.step ?? 0);
    },
    async createTrialSubscription(p: TrialSubscriptionParams): Promise<TrialSubscriptionResult> {
      m.calls.push({ op: "createTrialSubscription", args: [p] });
      stripe.requests.push({ key: p.idempotency_key, params: p });
      m.maybeFail();
      if (m.hang) return new Promise<TrialSubscriptionResult>(() => {});
      const ck = trialCustomerRequest(p).idempotency_key!;
      if (!stripe.customers.has(ck)) stripe.customers.set(ck, `cus_test_${stripe.customers.size + 1}_${seq}`);
      const customer = stripe.customers.get(ck)!;
      const sk = trialSubscriptionRequest(p, customer).idempotency_key!;
      if (!stripe.subscriptions.has(sk)) {
        const form = trialSubscriptionRequest(p, customer).form;
        stripe.subscriptions.set(sk, { customer, subscription: m.nextSub || `sub_test_${stripe.subscriptions.size + 1}_${seq}`, status: "trialing",
          cancel_at_period_end: m.returnUnscheduled ? false : form.cancel_at_period_end === "true", trial_end: Math.floor(Date.now() / 1000) + 14 * 86400 });
      }
      if (m.loseResponse) throw new StripeApiError("socket hang up", undefined, 0);
      return { ...stripe.subscriptions.get(sk)! };
    },
    async stopTrialInvoice(invoice: string, subscription: string, fromStep = 0, onStepDone?: (done: number) => Promise<void> | void) {
      m.calls.push({ op: "stopTrialInvoice", args: [invoice, subscription, fromStep] });
      m.maybeFail();
      for (let i = fromStep; i < 4; i++) await onStepDone?.(i + 1);
    },
    async stopTrialCharges(subscription: string) { m.calls.push({ op: "stopTrialCharges", args: [subscription] }); m.maybeFail(); },
    async cancelTrialSubscription(subscription: string) { m.calls.push({ op: "cancelTrialSubscription", args: [subscription] }); m.maybeFail(); },
  };
  const api: StripeServerApi = m;
  return Object.assign(m, { api });
}

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}

async function setup(name: string, o: { clock?: { t: number }; launchSeatsMax?: number; noApi?: boolean; stripe?: FakeStripe } = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const now = o.clock ? () => new Date(o.clock!.t) : undefined;
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), now, { launchSeatsMax: o.launchSeatsMax, keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const logs: Record<string, any>[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => 0 } as any;
  const m = mockApi(o.stripe);
  const billing = serverCheckoutBilling({ api: m.api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" });
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing, stripeWebhookSecret: SECRET, billingTestMode: true, trialLive: true, billingLog: (l) => logs.push(l),
    stripePriceTable: TABLE, onOperatorAlert: (msg) => alerts.push(msg), keyDelivery, ...(o.noApi ? {} : { stripeServerApi: m.api }), preventiveRetryIntervalMs: 0,
  });
  const startup = await srv.startup;
  return { billing, store, srv, startup, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), base: srv.url.replace(/\/mcp$/, ""), alerts, logs, deliveries, dataDir, m };
}
type X = Awaited<ReturnType<typeof setup>>;
type ToolOut = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => (r as ToolOut).content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string): Promise<Record<string, any>> {
  const c = new Client({ name: "o3", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  try { return JSON.parse(text(await c.callTool({ name, arguments: args })) || "{}"); } finally { await c.close(); }
}
const upgrade = (url: string, plan_id: string, extra: Record<string, unknown> = {}) =>
  tool(url, "request_upgrade", { plan_id, human_confirmed: true, consent_quote: "Oui, je souscris", lang: "fr", ...extra });
async function reveal(store: SubscriptionStore, d: PendingKeyDelivery): Promise<string> {
  const r = await store.revealDeliveredKey(d.token, { acceptTrialTerms: true, organisation: "Test Organisation" });
  assert.ok(r.ok, JSON.stringify(r));
  return r.api_key;
}
/** SYNTHETIC completion (test only): the real F0 server-session event, re-addressed to a session the mock created. */
function completed(x: X, i: number, sub: string, patch: (o: any) => void = () => {}) {
  const { p, s } = x.m.sessions[i];
  return real("p3_f0_checkout_server_launch", (e) => {
    const o = e.data.object;
    o.id = s.id; o.client_reference_id = p.client_reference_id; o.subscription = sub; o.metadata = { ...p.metadata };
    if (p.trial) { o.amount_subtotal = 0; o.amount_total = 0; o.payment_status = "no_payment_required"; o.payment_method_collection = "if_required"; }
    else { const amt = p.plan_id === "launch" ? 1900 : 2900; o.amount_subtotal = amt; o.amount_total = amt; o.payment_status = "paid"; }
    patch(o);
  });
}
async function paidLaunch(x: X, sub: string) {
  const r = await upgrade(x.srv.url, "launch");
  assert.equal(r.ok, true, JSON.stringify(r));
  const i = x.m.sessions.length - 1;
  assert.equal((await post(x.hook, completed(x, i, sub))).json.ok, true);
  return { pairing: r.pairing_code as string, ref: x.m.sessions[i].p.client_reference_id };
}
/** Julien 16h23: a trial is created by the API (no Checkout); the key link goes to the email given to request_upgrade. */
async function trial(x: X, sub: string, plan_id = "essentiel", extra: Record<string, unknown> = {}) {
  x.m.nextSub = sub;
  const r = await upgrade(x.srv.url, plan_id, { trial: true, email: "essai@example.invalid", ...extra });
  assert.equal(r.ok, true, JSON.stringify(r));
  return { key: await reveal(x.store, x.deliveries[x.deliveries.length - 1]), r };
}
const draftInvoice = (sub: string, inv: string) => real("p3_tc4_invoice_created_draft", (e) => { const o = e.data.object; o.id = inv; o.parent.subscription_details.subscription = sub; });
/** Real P2T invoice.paid of a trial charged by Stripe at the end of the trial (no consent), re-addressed. */
const chargedInvoice = (sub: string, inv: string, amount = 2900) => real("p2t_trial_charged_invoice_paid_1900", (e) => {
  const o = e.data.object; o.id = inv; o.parent.subscription_details.subscription = sub; o.parent.subscription_details.metadata = { plan_id: "essentiel", xvcache_origin: "server" };
  o.amount_paid = amount; o.amount_due = amount; o.total = amount; o.subtotal = amount;
});
/** Real TC4 customer.subscription.updated (trial → active at trial end), re-addressed. */
const subUpdated = (sub: string, patch: (o: any) => void) => real("p3_tc4_sub_updated_card", (e) => { const o = e.data.object; o.id = sub; patch(o); });
const actionsOf = async (store: SubscriptionStore, sub: string) => (await store.operatorActions()).filter((a) => a.subscription === sub);
const until = async (cond: () => Promise<boolean> | boolean, what: string) => {
  for (let i = 0; i < 300; i++) { if (await cond()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`timeout: ${what}`);
};
async function cli(dataDir: string, argv: string[]) {
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"));
  const out: string[] = []; const err: string[] = [];
  const code = await runOperatorCommand(argv, store, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join(""), err: err.join("") };
}


const subEvent = (sub: string, patch: (o: any) => void = () => {}, type?: string) => real("p3_tc4_sub_created_trial", (e) => {
  const o = e.data.object; o.id = sub; o.cancel_at_period_end = true; o.cancel_at = o.trial_end; if (type) e.type = type; patch(o);
});
const P: TrialSubscriptionParams = { plan_id: "essentiel", price_id: PRICE_ESS, email: "essai@example.invalid", idempotency_key: "xvc_trial_0123456789abcdef01234567",
  trial_ref: "xvr_abc", lang: "fr" };

// ------------------------------------------------------------------------------------------------ C1. requêtes
test("C1 : requêtes exactes — client puis abonnement d'essai avec cancel_at_period_end=true DÈS LA CRÉATION, 14 jours, sans carte, Idempotency-Key distinctes et stables ; aucune Checkout Session", () => {
  assert.deepEqual(TRIAL_CREATION, { mechanism: "api_subscription_created_with_cancel_at_period_end", checkout: false, payment_behavior: "error_if_incomplete" });
  const c = trialCustomerRequest(P);
  assert.equal(c.method, "POST");
  assert.equal(c.path, "/v1/customers");
  assert.deepEqual(c.form, { email: "essai@example.invalid", "metadata[xvcache_origin]": "server", "metadata[plan_id]": "essentiel", "metadata[trial_ref]": "xvr_abc", "preferred_locales[0]": "fr" });
  assert.equal(c.idempotency_key, "xvc_trial_0123456789abcdef01234567-customer");
  const s = trialSubscriptionRequest(P, "cus_1");
  assert.equal(s.path, "/v1/subscriptions");
  assert.deepEqual(s.form, {
    customer: "cus_1", "items[0][price]": PRICE_ESS, "items[0][quantity]": "1",
    trial_period_days: "14", cancel_at_period_end: "true",
    "trial_settings[end_behavior][missing_payment_method]": "cancel",
    payment_behavior: "error_if_incomplete", collection_method: "charge_automatically",
    "metadata[xvcache_origin]": "server", "metadata[plan_id]": "essentiel", "metadata[price_id]": PRICE_ESS, "metadata[trial_ref]": "xvr_abc",
  });
  assert.equal(s.idempotency_key, "xvc_trial_0123456789abcdef01234567-subscription");
  assert.equal(Object.keys(s.form).some((k) => /^cancel_at$|default_payment_method|default_source/.test(k)), false);
  // Test clock (sandbox recette only): on the customer, never on the subscription.
  assert.equal(trialCustomerRequest({ ...P, test_clock: "clock_123" }).form.test_clock, "clock_123");
  assert.equal(trialCustomerRequest({ ...P, test_clock: "not_a_clock" }).form.test_clock, undefined);
  // Every request is in the restricted-key list, with its reason.
  for (const r of [c, s]) {
    const ep = RESTRICTED_KEY_ENDPOINTS.find((e) => e.method === r.method && e.path === r.path);
    assert.ok(ep && ep.why.length > 20, r.path);
  }
  assert.equal(RESTRICTED_KEY_ENDPOINTS.find((e) => e.path === "/v1/customers")!.permission, "Customers: Write");
  assert.equal(RESTRICTED_KEY_ENDPOINTS.find((e) => e.method === "POST" && e.path === "/v1/subscriptions")!.permission, "Subscriptions: Write");
  assert.equal(RESTRICTED_KEY_PERMISSIONS.Customers, "Write");
  assert.equal(RESTRICTED_KEY_PERMISSIONS.Refunds, "None");
});

// ------------------------------------------------------------------------------------------------ C2. parcours
test("C2 : request_upgrade(trial) crée l'essai par l'API (aucune page de paiement), l'annulation est programmée dès la création, la clé part par e-mail ; sans e-mail → EMAIL_REQUIRED et rien n'est créé", async () => {
  const x = await setup("c2");
  try {
    const none = await upgrade(x.srv.url, "essentiel", { trial: true });
    assert.equal(none.code, "EMAIL_REQUIRED", JSON.stringify(none));
    assert.equal(none.message_localized, EMAIL_REQUIRED_TEXTS.fr);
    assert.equal(x.m.calls.length, 0, "no Stripe call without an email");
    const t = await trial(x, "sub_c2");
    assert.equal(t.r.checkout_url, null);
    assert.equal(t.r.trial, true);
    assert.equal(t.r.key_delivery, "email_sent");
    assert.match(String(t.r.masked_email), /\*/);
    assert.equal(t.r.trial_started_localized, TRIAL_STARTED_TEXTS.fr.replace("{email}", String(t.r.masked_email)));
    assert.doesNotMatch(String(t.r.next_action), /checkout_url|payment page/i);
    assert.match(String(t.r.next_action), /email/i);
    assert.equal(JSON.stringify(t.r).includes("xvc_"), false, "never the key nor the idempotency key in the answer");
    assert.equal(x.m.calls.filter((c) => c.op === "createCheckoutSession").length, 0, "no Checkout for a trial");
    assert.equal(x.m.calls.filter((c) => c.op === "createTrialSubscription").length, 1);
    assert.equal((await x.store.authenticate(t.key))!.status, "trialing");
    // Scheduled from the very first instant (creation response), no follow-up call, no guard.
    assert.equal(await x.store.trialCancelScheduled("sub_c2"), true);
    assert.equal(x.m.calls.filter((c) => c.op === "stopTrialCharges").length, 0);
    assert.equal((await x.store.operatorActions()).length, 0, JSON.stringify(await x.store.operatorActions()));
    assert.equal(await x.store.xvcacheMarked("sub_c2"), true);
    // The Stripe events then arrive (also possibly BEFORE the HTTP answer): nothing more to do.
    await post(x.hook, subEvent("sub_c2"));
    await post(x.hook, subEvent("sub_c2", () => {}, "customer.subscription.updated"));
    assert.equal((await x.store.operatorActions()).length, 0);
    assert.equal((await x.store.trialCancelGuardSweep()).length, 0);
  } finally { await x.srv.close(); }
});

test("C2 : l'événement customer.subscription.created peut arriver AVANT la réponse HTTP : même résultat (une clé, annulation programmée, aucune action)", async () => {
  const x = await setup("c2b");
  try {
    await post(x.hook, subEvent("sub_c2b"));
    const t = await trial(x, "sub_c2b");
    assert.equal((await x.store.authenticate(t.key))!.status, "trialing");
    assert.equal(await x.store.trialCancelScheduled("sub_c2b"), true);
    assert.equal((await x.store.operatorActions()).length, 0);
    assert.equal(x.deliveries.length, 1);
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ C3. jamais sans annulation
test("C3 : si l'appel échoue (4xx), RIEN n'est créé : ni clé, ni essai, ni action ; la réponse le dit", async () => {
  const x = await setup("c3a");
  try {
    x.m.failures.push({ status: 400, message: "invalid request" });
    x.m.nextSub = "sub_c3a";
    const r = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(r.code, "BILLING_UNAVAILABLE");
    assert.equal(r.retryable, false);
    assert.match(String(r.next_action), /nothing was created/i);
    assert.equal(x.deliveries.length, 0);
    assert.equal(x.m.stripe.subscriptions.size, 0);
    assert.equal(await x.store.trialCancelScheduled("sub_c3a"), false);
    assert.equal((await x.store.trialCreations()).filter((c) => c.state === "failed").length, 1);
  } finally { await x.srv.close(); }
});

test("C3 : réponse de Stripe SANS annulation programmée (ne doit jamais arriver) → aucune clé, l'essai est annulé aussitôt (DELETE) et un humain est alerté", async () => {
  const x = await setup("c3b");
  try {
    x.m.returnUnscheduled = true;
    x.m.nextSub = "sub_c3b";
    const r = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(r.code, "BILLING_UNAVAILABLE");
    assert.equal(x.deliveries.length, 0);
    await until(() => x.m.calls.some((c) => c.op === "cancelTrialSubscription" && c.args[0] === "sub_c3b"), "cancelled at once");
    const acts = await actionsOf(x.store, "sub_c3b");
    assert.ok(acts.some((a) => a.kind === "cancel_trial_subscription" && a.reason === "trial_cancel_not_scheduled" && a.priority === "urgent"), JSON.stringify(acts));
    assert.ok(x.alerts.some((m) => m.includes("sub_c3b") && m.includes("trial_cancel_not_scheduled")), x.alerts.join("\n"));
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ C4. reprise durable
test("C4 : l'intention (Idempotency-Key) est sur disque AVANT l'appel Stripe", async () => {
  const x = await setup("c4a");
  try {
    x.m.hang = true;
    void upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" }).catch(() => {});
    await until(() => x.m.calls.some((c) => c.op === "createTrialSubscription"), "call sent");
    const raw = JSON.parse(await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8"));
    const recs = Object.values(raw.trial_creations ?? {}) as any[];
    assert.equal(recs.length, 1);
    assert.equal(recs[0].state, "pending");
    assert.equal(recs[0].idempotency_key, (x.m.calls[0].args[0] as TrialSubscriptionParams).idempotency_key);
  } finally { x.m.hang = false; await x.srv.close(); }
});

test("C4 : serveur arrêté AVANT d'avoir reçu la réponse (Stripe a créé l'essai) → au redémarrage, rejeu avec la MÊME Idempotency-Key : même client, même abonnement, aucun doublon ; la clé part alors", async () => {
  const stripe = fakeStripe();
  const clock = { t: Date.now() };
  const a = await setup("c4b", { stripe, clock });
  try {
    a.m.loseResponse = true;
    a.m.nextSub = "sub_c4b";
    const r = await upgrade(a.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(r.code, "TRIAL_PENDING", JSON.stringify(r));
    assert.equal(r.retryable, true);
    assert.equal(a.deliveries.length, 0);
    assert.equal(stripe.subscriptions.size, 1, "Stripe did create it");
  } finally { await a.srv.close(); }
  clock.t += 5 * 60e3;
  const b = await setup("c4b", { stripe, clock });
  try {
    assert.equal(b.startup.trial_creations_resumed, 1);
    assert.equal(stripe.customers.size, 1, "no second customer");
    assert.equal(stripe.subscriptions.size, 1, "no second subscription");
    const keys = new Set(stripe.requests.map((q) => q.key));
    assert.equal(keys.size, 1, "same Idempotency-Key replayed");
    assert.equal(b.deliveries.length, 1);
    const key = await reveal(b.store, b.deliveries[0]);
    assert.equal((await b.store.authenticate(key))!.status, "trialing");
    assert.equal(await b.store.trialCancelScheduled("sub_c4b"), true);
    // Another restart: nothing replayed.
  } finally { await b.srv.close(); }
  const c = await setup("c4b", { stripe, clock });
  try {
    assert.equal(c.startup.trial_creations_resumed, 0);
    assert.equal(stripe.requests.length, 2);
  } finally { await c.srv.close(); }
});

test("C4 : erreur réseau ou 5xx → l'essai reste en attente et est rejoué (même clé) ; au-delà de la fenêtre d'idempotence, plus de rejeu automatique : action humaine URGENTE + alerte", async () => {
  const stripe = fakeStripe();
  const clock = { t: Date.now() };
  const a = await setup("c4c", { stripe, clock });
  try {
    a.m.failures.push({ status: 503 });
    const r = await upgrade(a.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(r.code, "TRIAL_PENDING");
    assert.equal(stripe.subscriptions.size, 0);
  } finally { await a.srv.close(); }
  clock.t += TRIAL_CREATION_REPLAY_MAX_MS + 60e3;
  const b = await setup("c4c", { stripe, clock });
  try {
    assert.equal(b.startup.trial_creations_resumed, 0);
    assert.equal(stripe.requests.length, 1, "never replayed after the idempotency window");
    const acts = await b.store.operatorActions();
    assert.ok(acts.some((x) => x.kind === "trial_guard_violation" && x.reason === "trial_creation_unconfirmed" && x.priority === "urgent"), JSON.stringify(acts));
    assert.ok(b.alerts.some((m) => /trial_creation_unconfirmed/.test(m)), b.alerts.join("\n"));
    assert.equal((await b.store.trialCreations())[0].state, "unconfirmed");
  } finally { await b.srv.close(); }
});

test("C4 : l'intention en attente est rejouée (minuterie) avec la même Idempotency-Key, sans doublon", async () => {
  const x = await setup("c4d");
  try {
    x.m.loseResponse = true;
    const r1 = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(r1.code, "TRIAL_PENDING");
    x.m.loseResponse = false;
    const again = await x.billing.resumeTrialCreations();
    assert.deepEqual(again.outcomes.map((o) => o.state), ["created"]);
    if (again.outcomes[0].state === "created" && again.outcomes[0].delivery) x.deliveries.push(again.outcomes[0].delivery);
    assert.equal(new Set(x.m.stripe.requests.map((q) => q.key)).size, 1);
    assert.equal(x.m.stripe.subscriptions.size, 1);
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ C5. garde conservée
test("C5 : « Ne pas annuler » sur un essai créé par l'API → action humaine URGENTE + alerte ; balayage : rien pour un essai programmé dès la création", async () => {
  const clock = { t: Date.now() };
  const x = await setup("c5", { clock });
  try {
    await trial(x, "sub_c5");
    clock.t += TRIAL_CANCEL_CONFIRM_MS + 60e3;
    assert.equal((await x.store.trialCancelGuardSweep()).length, 0);
    await post(x.hook, subEvent("sub_c5", (o) => { o.cancel_at_period_end = false; o.cancel_at = null; }, "customer.subscription.updated"));
    const g = (await actionsOf(x.store, "sub_c5")).filter((a) => a.kind === "trial_guard_violation" && a.reason === "trial_cancel_not_scheduled");
    assert.equal(g.length, 1);
    assert.equal(g[0].priority, "urgent");
    assert.ok(x.alerts.some((m) => m.includes("trial_guard_violation") && m.includes("sub_c5")));
  } finally { await x.srv.close(); }
});
