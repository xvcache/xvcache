/**
 * Lot post-recette f20104a (Oracle, confirmation de Julien 17h18 rapportée par Mochi). Écrit en TDD (tests AVANT le code).
 * Aucun appel Stripe : StripeServerApi SIMULÉ ; erreurs Stripe recopiées du journal de recette (P4G-stripe-appels.jsonl).
 *  P1. l'état local « essai » converge vers « annulé » (deleted / canceled), même hors ordre et après un rejeu tardif ;
 *      jamais de réactivation, jamais d'écrasement de l'abonnement payé ; contrôle local de trial_end ; PDF 90 jours.
 *  P2. 400 « abonnement déjà annulé » sur l'arrêt / l'annulation → action close « déjà résolue », sans alerte.
 *  P3. LAUNCH_SEATS_FULL et « vente pas encore ouverte » en fr / en.
 *  P4. reprise après 429 / 5xx sur POST /v1/subscriptions (nouveau chemin), même Idempotency-Key.
 *  P5. matrice de la clé restreinte : chaque endpoint, son droit et le code qui l'utilise.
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
import { startFakeTsa, type FakeTsa } from "./test-tsa.js";
import { CERTIGNA_QUALIFIED_POLICY_OID, type TsaProvider } from "./tsa.js";
import { createHash } from "node:crypto";
import { SubscriptionStore, type PendingKeyDelivery, type OperatorAction } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH, guardStripeServerApi, guardStripeBillingActions, XvcacheMarkError, type StripeBillingActions } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { StripeApiError, runStripeSteps, RESTRICTED_KEY_PERMISSIONS, type StripeServerApi, type ServerCheckoutParams, type ServerCheckoutSession, type StripeRequest } from "./stripe-server-api.js";
import { runOperatorCommand } from "./operator-keys.js";
import { keyEmailStartupDiagnostic } from "./key-delivery.js";
import type { PriceTable } from "./stripe-price-table.js";
import { TRIAL_CREATION_REPLAY_MAX_MS, TRIAL_PDF_ACCESS_DAYS, SEATS_FULL_TEXTS, SALES_NOT_OPEN_TEXTS, TRIAL_NOT_CREATED_TEXTS, PAYMENT_PAGE_UNAVAILABLE_TEXTS } from "./v1-rules.js";
import { stripeSaysAlreadyCanceled } from "./stripe-server-api.js";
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
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-post-recette-")); });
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

type Fail = { status?: number; step?: number; message?: string; code?: string };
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
      if (f) throw new StripeApiError(f.message ?? `HTTP ${f.status}`, f.status, f.step ?? 0, f.code);
    },
    async createTrialSubscription(p: TrialSubscriptionParams): Promise<TrialSubscriptionResult> {
      m.calls.push({ op: "createTrialSubscription", args: [p] });
      stripe.requests.push({ key: p.idempotency_key, params: p });
      if (m.failures[0]?.step !== 1) m.maybeFail();
      if (m.hang) return new Promise<TrialSubscriptionResult>(() => {});
      const ck = trialCustomerRequest(p).idempotency_key!;
      if (!stripe.customers.has(ck)) stripe.customers.set(ck, `cus_test_${stripe.customers.size + 1}_${seq}`);
      const customer = stripe.customers.get(ck)!;
      // A failure on the 2nd request (POST /v1/subscriptions): the customer exists, the subscription does not.
      if (m.failures[0]?.step === 1) m.maybeFail();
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

async function setup(name: string, o: { clock?: { t: number }; launchSeatsMax?: number; noApi?: boolean; stripe?: FakeStripe; tsa?: FakeTsa; noBilling?: boolean } = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const now = o.clock ? () => new Date(o.clock!.t) : undefined;
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), now, { launchSeatsMax: o.launchSeatsMax, keyDeliveryTtlMs: 24 * 3600e3 });
  const tsa: TsaProvider | null = o.tsa ? { id: "certigna", label: "Certigna (test)", url: o.tsa.url, qualified: true, qualifiedBasis: "test", caFile: o.tsa.caFile,
    qualifiedTrust: { name: "Certigna (simulated)", policyOids: [CERTIGNA_QUALIFIED_POLICY_OID], caFile: o.tsa.caFile } } : null;
  const witness = new HostedWitness({ dataDir, tsa, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const logs: Record<string, any>[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => 0 } as any;
  const m = mockApi(o.stripe);
  const billing = serverCheckoutBilling({ api: m.api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" });
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, ...(o.noBilling ? {} : { billing }), ...(now ? { now } : {}), stripeWebhookSecret: SECRET, billingTestMode: true, trialLive: true, billingLog: (l) => logs.push(l),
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


/** What the server did with an event (from its billing log; the HTTP answer only says ok). */
const appliedOf = (x: X, id: string) => String(x.logs.filter((l) => l.event === id).map((l) => l.applied).pop());
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const DAY = 86400e3;
const customerOf = (x: X, sub: string) => [...x.m.stripe.subscriptions.values()].find((s) => s.subscription === sub)!.customer;
const trialEndOf = (x: X, sub: string) => [...x.m.stripe.subscriptions.values()].find((s) => s.subscription === sub)!.trial_end!;
/** A real customer.subscription.deleted (TC4), re-addressed; `created` = when Stripe cancelled it. */
const deleted = (sub: string, created: number) => {
  const e = real("p3_tc4_sub_deleted", (ev) => { const o = ev.data.object; o.id = sub; o.status = "canceled"; o.ended_at = created; o.canceled_at = created; });
  e.created = created;
  return e;
};
const trialingUpdate = (sub: string, created: number) => {
  const e = subEvent(sub, (o) => { o.status = "trialing"; }, "customer.subscription.updated");
  e.created = created;
  return e;
};
const cardAttached = (customer: string) => ({ id: "evt_pr_pm_" + (++seq), object: "event", type: "payment_method.attached", livemode: false, created: Math.floor(Date.now() / 1000),
  data: { object: { id: "pm_pr_" + seq, object: "payment_method", customer, type: "card" } } });
/** Real 400 of the recette (P4G-stripe-appels.jsonl, C1/C1b/C2/C1bis/C3client): the card events arrived after Stripe cancelled the trial. */
const CANCELED_400: Fail = { status: 400, code: "invalid_canceled_subscription_fields", message: "Stripe POST /v1/subscriptions/sub_x → 400 invalid_canceled_subscription_fields" };

// ------------------------------------------------------------------------------------------------ P1. convergence
test("P1 (C1bis) : rejeu tardif APRÈS l'annulation par Stripe → customer.subscription.deleted n'est plus « périmé » : l'état local passe à annulé", async () => {
  const stripe = fakeStripe();
  const clock = { t: Date.now() };
  const a = await setup("p1-c1bis", { stripe, clock });
  try {
    a.m.loseResponse = true; a.m.nextSub = "sub_p1_c1bis";
    assert.equal((await upgrade(a.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" })).code, "TRIAL_PENDING");
  } finally { await a.srv.close(); }
  const canceledAt = Math.floor(clock.t / 1000) + 20; // Stripe cancelled it (test clock) BEFORE the server came back
  clock.t += 60e3;
  const b = await setup("p1-c1bis", { stripe, clock });
  try {
    assert.equal(b.startup.trial_creations_resumed, 1);
    const key = await reveal(b.store, b.deliveries[0]);
    const ev = deleted("sub_p1_c1bis", canceledAt);
    const r = await post(b.hook, ev);
    assert.equal(r.json.ok, true);
    assert.doesNotMatch(appliedOf(b, ev.id), /stale_ignored/);
    assert.match(appliedOf(b, ev.id), /^status:canceled/);
    assert.equal((await b.store.authenticate(key))!.status, "canceled");
    assert.equal((await tool(b.srv.url, "certify_hash", { items: [{ sha256: sha("apres") }] }, key)).code, "TRIAL_EXPIRED");
  } finally { await b.srv.close(); }
});

test("P1 : deleted reçu AVANT la réponse de création (rejeu ensuite) → la clé naît annulée, jamais « essai »", async () => {
  const stripe = fakeStripe();
  const clock = { t: Date.now() };
  const a = await setup("p1-before", { stripe, clock });
  try {
    a.m.loseResponse = true; a.m.nextSub = "sub_p1_before";
    assert.equal((await upgrade(a.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" })).code, "TRIAL_PENDING");
    assert.equal((await post(a.hook, deleted("sub_p1_before", Math.floor(clock.t / 1000) + 5))).json.ok, true);
  } finally { await a.srv.close(); }
  clock.t += 60e3;
  const b = await setup("p1-before", { stripe, clock });
  try {
    assert.equal(b.startup.trial_creations_resumed, 1);
    const key = await reveal(b.store, b.deliveries[0]);
    const rec = (await b.store.authenticate(key))!;
    assert.equal(rec.status, "canceled");
    assert.ok(rec.ended_at);
  } finally { await b.srv.close(); }
});

test("P1 : hors ordre — un « trialing » en retard (plus ancien ou plus récent) ne réactive jamais un essai annulé", async () => {
  const x = await setup("p1-order");
  try {
    const t = await trial(x, "sub_p1_order");
    const now = Math.floor(Date.now() / 1000);
    const ev = deleted("sub_p1_order", now + 10);
    await post(x.hook, ev);
    assert.match(appliedOf(x, ev.id), /^status:canceled/);
    await post(x.hook, trialingUpdate("sub_p1_order", now + 5));
    assert.equal((await x.store.authenticate(t.key))!.status, "canceled");
    await post(x.hook, trialingUpdate("sub_p1_order", now + 500));
    assert.equal((await x.store.authenticate(t.key))!.status, "canceled", "canceled is final");
  } finally { await x.srv.close(); }
});

test("P1 : conversion — l'annulation de l'ancien essai (même très en retard) n'écrase jamais le nouvel abonnement payé", async () => {
  const x = await setup("p1-conv");
  try {
    const t = await trial(x, "sub_p1_conv");
    const r = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui, 29 € HT par mois", subscribe_now_confirmed: true, price_shown_eur_excl_vat: 29 }, t.key);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal((await post(x.hook, completed(x, x.m.sessions.length - 1, "sub_p1_paid"))).json.ok, true);
    assert.equal((await x.store.authenticate(t.key))!.status, "active");
    const now = Math.floor(Date.now() / 1000);
    await post(x.hook, deleted("sub_p1_conv", now + 3600));
    await post(x.hook, trialingUpdate("sub_p1_conv", now + 7200));
    const rec = (await x.store.authenticate(t.key))!;
    assert.deepEqual([rec.status, rec.stripe_subscription, rec.plan_id], ["active", "sub_p1_paid", "essentiel"]);
    assert.equal(rec.ended_at, undefined);
  } finally { await x.srv.close(); }
});

test("P1 : échéance dépassée SANS deleted reçu → contrôle local de trial_end : plus de nouvelle certification ; compteurs inchangés ; PDF des preuves existantes 90 jours ; deleted tardif ou trialing en retard sans effet", async () => {
  const fake = await startFakeTsa({ policy: CERTIGNA_QUALIFIED_POLICY_OID });
  const clock = { t: Date.now() };
  const x = await setup("p1-local-end", { clock, tsa: fake });
  try {
    const t = await trial(x, "sub_p1_end");
    const cert = await tool(x.srv.url, "certify_hash", { items: [{ sha256: sha("avant"), label: "Avant" }] }, t.key);
    assert.equal(cert.ok, true, JSON.stringify(cert));
    const proofId = cert.results[0].proof_id as string;
    const before = (await x.store.authenticate(t.key))!;
    const counters = before.total_certified;
    assert.equal(counters, 1);
    const trialEnd = trialEndOf(x, "sub_p1_end") * 1000;
    clock.t = trialEnd - 60e3;
    assert.equal((await x.store.authenticate(t.key))!.status, "trialing", "still a trial just before its end");
    clock.t = trialEnd + 60e3; // the deadline is passed; Stripe's deleted is not here (relay cut)
    const blocked = await tool(x.srv.url, "certify_hash", { items: [{ sha256: sha("apres"), label: "Après" }] }, t.key);
    assert.equal(blocked.code, "TRIAL_EXPIRED", JSON.stringify(blocked));
    assert.equal((await tool(x.srv.url, "certify_document", { sha256: sha("apres2") }, t.key)).code, "TRIAL_EXPIRED");
    const rec = (await x.store.authenticate(t.key))!;
    assert.equal(rec.status, "canceled");
    assert.equal(rec.ended_at, new Date(trialEnd).toISOString(), "the trial ended at trial_end, not when it was noticed");
    assert.equal(rec.total_certified, counters, "no new proof counted");
    assert.ok(rec.used <= before.used, "nothing consumed after the end (the monthly counter may only roll over to 0)");
    const s = await tool(x.srv.url, "get_subscription", {}, t.key);
    assert.equal(s.status, "canceled");
    assert.equal(s.pdf_access_until, new Date(trialEnd + TRIAL_PDF_ACCESS_DAYS * DAY).toISOString());
    assert.equal((await tool(x.srv.url, "get_report_pdf", { proof_id: proofId }, t.key)).ok, true);
    // Late events: Stripe's deleted (after the deadline) and an old "trialing" change nothing.
    await post(x.hook, trialingUpdate("sub_p1_end", Math.floor(trialEnd / 1000) - 3600));
    await post(x.hook, deleted("sub_p1_end", Math.floor(trialEnd / 1000) + 7200));
    const after = (await x.store.authenticate(t.key))!;
    assert.deepEqual([after.status, after.ended_at], ["canceled", new Date(trialEnd).toISOString()]);
    clock.t = trialEnd + (TRIAL_PDF_ACCESS_DAYS - 1) * DAY;
    assert.equal((await tool(x.srv.url, "get_report_pdf", { proof_id: proofId }, t.key)).ok, true, "PDF at 89 days");
    assert.equal((await tool(x.srv.url, "certify_hash", { items: [{ sha256: sha("j89") }] }, t.key)).code, "TRIAL_EXPIRED");
    clock.t = trialEnd + (TRIAL_PDF_ACCESS_DAYS + 1) * DAY;
    assert.equal((await tool(x.srv.url, "get_report_pdf", { proof_id: proofId }, t.key)).code, "ACCESS_ENDED", "PDF window over at 91 days");
    const end = (await x.store.authenticate(t.key))!;
    assert.ok(end.used <= before.used);
    assert.equal(end.total_certified, counters);
    assert.equal((await x.store.launchSeats()).held, 0, "a trial never holds a seat");
  } finally { await x.srv.close(); await fake.close(); }
});

// ------------------------------------------------------------------------------------------------ P2. 400 « déjà annulé »
test("P2 : carte ajoutée APRÈS l'annulation par Stripe → 400 invalid_canceled_subscription_fields → action close « déjà résolue », AUCUNE alerte « un humain doit » ; l'essai converge vers annulé", async () => {
  const x = await setup("p2-400");
  try {
    const t = await trial(x, "sub_p2_400");
    x.m.failures.push(CANCELED_400);
    const r = await post(x.hook, cardAttached(customerOf(x, "sub_p2_400")));
    assert.equal(r.json.ok, true);
    await until(async () => (await actionsOf(x.store, "sub_p2_400")).some((a) => a.status === "executed"), "action closed");
    const a = (await actionsOf(x.store, "sub_p2_400")).find((z) => z.kind === "stop_trial_charges")!;
    assert.deepEqual([a.status, a.closed_by, a.needs_human ?? false], ["executed", "stripe_already_canceled", false]);
    assert.ok(!x.alerts.some((m) => /a human must|URGENT operator action stop_trial_charges subscription=/.test(m)), x.alerts.join("\n"));
    assert.equal((await x.store.authenticate(t.key))!.status, "canceled");
  } finally { await x.srv.close(); }
});

test("P2 : même 400 sur l'annulation (DELETE) d'un essai déjà annulé → close sans alerte ; un AUTRE 4xx garde l'alerte URGENTE ; un essai prélevé garde l'alerte", async () => {
  assert.equal(stripeSaysAlreadyCanceled(new StripeApiError("x", 400, 0, "invalid_canceled_subscription_fields")), true);
  assert.equal(stripeSaysAlreadyCanceled(new StripeApiError("Stripe POST /v1/subscriptions/sub_1 → 400 invalid_canceled_subscription_fields", 400, 0)), true, "code carried in the message by the recette executor");
  assert.equal(stripeSaysAlreadyCanceled(new StripeApiError("x", 400, 0, "parameter_invalid_empty")), false);
  assert.equal(stripeSaysAlreadyCanceled(new StripeApiError("x", 404, 0, "resource_missing")), false, "unknown object: a human checks");
  assert.equal(stripeSaysAlreadyCanceled(new StripeApiError("x", 500, 0, "invalid_canceled_subscription_fields")), false);
  const x = await setup("p2-delete");
  try {
    // Conversion → the old trial is DELETEd; Stripe had already cancelled it.
    const t = await trial(x, "sub_p2_del");
    await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui, 29 € HT par mois", subscribe_now_confirmed: true, price_shown_eur_excl_vat: 29 }, t.key);
    x.m.failures.push({ ...CANCELED_400, message: "Stripe DELETE /v1/subscriptions/sub_p2_del → 400 invalid_canceled_subscription_fields" });
    await post(x.hook, completed(x, x.m.sessions.length - 1, "sub_p2_paid"));
    await until(async () => (await actionsOf(x.store, "sub_p2_del")).some((a) => a.kind === "cancel_trial_subscription" && a.status === "executed"), "closed");
    assert.equal((await actionsOf(x.store, "sub_p2_del")).find((a) => a.kind === "cancel_trial_subscription")!.closed_by, "stripe_already_canceled");
    assert.ok(!x.alerts.some((m) => /a human must/.test(m)), x.alerts.join("\n"));
    assert.equal((await x.store.authenticate(t.key))!.status, "active", "the paid subscription is untouched");
    // Another 4xx: the urgent alert stays.
    const t2 = await trial(x, "sub_p2_other");
    x.m.failures.push({ status: 400, code: "parameter_invalid_empty", message: "Stripe POST /v1/subscriptions/sub_p2_other → 400 parameter_invalid_empty" });
    await post(x.hook, cardAttached(customerOf(x, "sub_p2_other")));
    await until(() => x.alerts.some((m) => /a human must/.test(m) && m.includes("sub_p2_other")), "urgent alert kept");
    assert.equal((await actionsOf(x.store, "sub_p2_other")).find((a) => a.kind === "stop_trial_charges")!.needs_human, true);
    assert.equal((await x.store.authenticate(t2.key))!.status, "trialing");
  } finally { await x.srv.close(); }
});

test("P2 : « déjà annulé » mais l'essai a été PRÉLEVÉ → l'alerte URGENTE reste (argent en jeu)", async () => {
  const x = await setup("p2-charged");
  try {
    await trial(x, "sub_p2_chg");
    const inv = chargedInvoice("sub_p2_chg", "in_p2_chg");
    assert.equal((await post(x.hook, inv)).json.ok, true);
    x.m.failures.push(CANCELED_400);
    await post(x.hook, cardAttached(customerOf(x, "sub_p2_chg")));
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!(await actionsOf(x.store, "sub_p2_chg")).some((a) => a.closed_by === "stripe_already_canceled"));
    assert.ok((await actionsOf(x.store, "sub_p2_chg")).some((a) => a.kind === "refund_and_cancel" && a.status === "pending"));
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ P3. textes fr / en
test("P3 : LAUNCH_SEATS_FULL et « vente pas encore ouverte » répondent dans la langue du client (fr / en), message_en conservé", async () => {
  for (const k of ["upgrade", "conversion", "paid_full"] as const) { assert.ok(SEATS_FULL_TEXTS[k].fr && SEATS_FULL_TEXTS[k].en, k); }
  const x = await setup("p3-full", { launchSeatsMax: 1 });
  try {
    await paidLaunch(x, "sub_p3_full");
    const fr = await upgrade(x.srv.url, "launch");
    assert.equal(fr.code, "LAUNCH_SEATS_FULL");
    assert.deepEqual([fr.message_localized, fr.message_lang, fr.message_en], [SEATS_FULL_TEXTS.upgrade.fr.replace("{max}", "1"), "fr", SEATS_FULL_TEXTS.upgrade.en.replace("{max}", "1")]);
    const en = await upgrade(x.srv.url, "launch", { lang: "en" });
    assert.deepEqual([en.message_localized, en.message_lang], [SEATS_FULL_TEXTS.upgrade.en.replace("{max}", "1"), "en"]);
    // Conversion of a launch trial when full (client fr).
    const t = await trial(x, "sub_p3_conv", "launch");
    const c = await tool(x.srv.url, "request_trial_conversion", { choice: "launch", subscribe_now_confirmed: true, price_shown_eur_excl_vat: 19 }, t.key);
    assert.equal(c.code, "LAUNCH_SEATS_FULL");
    assert.deepEqual([c.message_localized, c.message_lang], [SEATS_FULL_TEXTS.conversion.fr.replace("{max}", "1"), "fr"]);
  } finally { await x.srv.close(); }
  const y = await setup("p3-closed", { noBilling: true });
  try {
    const fr = await upgrade(y.srv.url, "essentiel");
    assert.equal(fr.code, "BILLING_UNAVAILABLE");
    assert.deepEqual([fr.message_localized, fr.message_lang, fr.message_en], [SALES_NOT_OPEN_TEXTS.fr, "fr", SALES_NOT_OPEN_TEXTS.en]);
    const trialFr = await upgrade(y.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.deepEqual([trialFr.code, trialFr.message_localized], ["BILLING_UNAVAILABLE", SALES_NOT_OPEN_TEXTS.fr], "R3: trial without any key, client fr");
    const en = await upgrade(y.srv.url, "essentiel", { lang: "en" });
    assert.deepEqual([en.message_localized, en.message_lang], [SALES_NOT_OPEN_TEXTS.en, "en"]);
  } finally { await y.srv.close(); }
  const z = await setup("p3-trial-failed");
  try {
    z.m.failures.push({ status: 400, code: "parameter_invalid_empty", message: "bad" });
    const r = await upgrade(z.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.deepEqual([r.code, r.message_localized, r.message_lang], ["BILLING_UNAVAILABLE", TRIAL_NOT_CREATED_TEXTS.fr, "fr"]);
    assert.ok(PAYMENT_PAGE_UNAVAILABLE_TEXTS.fr && PAYMENT_PAGE_UNAVAILABLE_TEXTS.en);
  } finally { await z.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ P4. reprise (TC2 / TC7)
test("P4 (TC7 sur le nouveau chemin) : 429 sur POST /v1/subscriptions (le client existe déjà) → en attente ; rejeu par la minuterie avec la MÊME Idempotency-Key : un seul client, un seul abonnement, annulation programmée, clé envoyée", async () => {
  const x = await setup("p4-429");
  try {
    x.m.nextSub = "sub_p4_429";
    x.m.failures.push({ status: 429, step: 1, message: "Stripe POST /v1/subscriptions → 429 rate_limit" });
    const r = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(r.code, "TRIAL_PENDING", JSON.stringify(r));
    assert.equal(x.m.stripe.customers.size, 1, "the customer was created before the 429");
    assert.equal(x.m.stripe.subscriptions.size, 0);
    const c0 = (await x.store.trialCreations())[0];
    assert.deepEqual([c0.state, c0.attempts], ["pending", 1]);
    assert.match(String(c0.last_error), /429/);
    const again = await x.billing.resumeTrialCreations();
    assert.deepEqual(again.outcomes.map((o) => o.state), ["created"]);
    assert.equal(x.m.stripe.customers.size, 1, "same customer (same Idempotency-Key)");
    assert.equal(x.m.stripe.subscriptions.size, 1);
    assert.equal(new Set(x.m.stripe.requests.map((q) => q.key)).size, 1);
    assert.equal(x.m.stripe.requests.length, 2);
    assert.equal(await x.store.trialCancelScheduled("sub_p4_429"), true);
  } finally { await x.srv.close(); }
});

test("P4 (TC2 sur le nouveau chemin) : 503 sur POST /v1/subscriptions puis arrêt du serveur → reprise au redémarrage, même clé, aucun doublon ; puis 3 × 5xx de suite restent en attente (jamais « échec » sur une erreur passagère)", async () => {
  const stripe = fakeStripe();
  const clock = { t: Date.now() };
  const a = await setup("p4-503", { stripe, clock });
  try {
    a.m.nextSub = "sub_p4_503";
    a.m.failures.push({ status: 503, step: 1 });
    assert.equal((await upgrade(a.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" })).code, "TRIAL_PENDING");
    a.m.failures.push({ status: 502, step: 1 }, { status: 500, step: 1 });
    await a.billing.resumeTrialCreations();
    await a.billing.resumeTrialCreations();
    const c = (await a.store.trialCreations())[0];
    assert.deepEqual([c.state, c.attempts], ["pending", 3]);
  } finally { await a.srv.close(); }
  clock.t += 10 * 60e3;
  const b = await setup("p4-503", { stripe, clock });
  try {
    assert.equal(b.startup.trial_creations_resumed, 1);
    assert.deepEqual([stripe.customers.size, stripe.subscriptions.size], [1, 1]);
    assert.equal(new Set(stripe.requests.map((q) => q.key)).size, 1);
    assert.equal(b.deliveries.length, 1);
  } finally { await b.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ P5. matrice de la clé
test("P5 : matrice de la clé restreinte — chaque endpoint encore utilisé a son droit et le code qui l'utilise ; aucune lecture ; Invoices Write justifié", async () => {
  const doc = await fs.readFile(path.join(ROOT, "docs", "STRIPE-V1-PRODUCTION.md"), "utf8");
  const m = doc.slice(doc.indexOf("### 2 undecies"));
  assert.ok(m.length > 100, "section 2 undecies (matrice)");
  for (const e of RESTRICTED_KEY_ENDPOINTS) {
    assert.ok(e.used_by.length > 0, `${e.method} ${e.path} used_by`);
    assert.ok(m.includes(`\`${e.method} ${e.path}\``), `matrix lists ${e.method} ${e.path}`);
    for (const u of e.used_by) {
      const [file, fn] = u.split("#");
      const src = await fs.readFile(path.join(ROOT, file), "utf8");
      assert.ok(src.includes(fn), `${u} exists`);
      assert.ok(m.includes(u), `matrix names ${u}`);
    }
    assert.match(e.permission, /: Write$/);
  }
  assert.deepEqual(Object.entries(RESTRICTED_KEY_PERMISSIONS).filter(([, v]) => v === "Read"), [], "no Read permission needed");
  assert.match(m, /aucune lecture n.est nécessaire/i);
  assert.match(m, /Invoices: Write/);
  assert.match(m, /void_trial_invoice/);
});
