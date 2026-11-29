/**
 * Julien 24/11/2026 16h08 (t242u) — annulation automatique de l'essai à J+14, et 16h09 (t243u) — conversion option A.
 * Écrit en TDD (tests AVANT le code). Aucun appel Stripe : StripeServerApi est SIMULÉ ; événements = vrais objets du bac
 * à sable (fixtures masquées), complétions de checkout SYNTHÉTIQUES (voir _provenance).
 *  A1. mécanisme : cancel_at_period_end=true posé juste après la création de l'essai (Checkout ne permet pas de le régler
 *      à la création : subscription_data n'a ni cancel_at ni cancel_at_period_end), reprise durable ;
 *  A2. garde : tout essai sans annulation programmée → alerte + action humaine ;
 *  A3. Julien 16h09 : texte mot pour mot + « M'abonner maintenant » + prix affiché, sinon AUCUNE session de paiement.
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
import { SubscriptionStore, checkoutRef, type PendingKeyDelivery, type OperatorAction } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH, guardStripeServerApi, guardStripeBillingActions, XvcacheMarkError, type StripeBillingActions } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { StripeApiError, runStripeSteps, RESTRICTED_KEY_PERMISSIONS, type StripeServerApi, type ServerCheckoutParams, type ServerCheckoutSession, type StripeRequest, type TrialSubscriptionParams, type TrialSubscriptionResult } from "./stripe-server-api.js";
import { runOperatorCommand } from "./operator-keys.js";
import { keyEmailStartupDiagnostic } from "./key-delivery.js";
import type { PriceTable } from "./stripe-price-table.js";
import { TRIAL_AUTO_CANCEL, TRIAL_CONVERSION_NOTICE_TEXTS, SUBSCRIBE_NOW_LABELS, TRIAL_CANCEL_CONFIRM_MS } from "./v1-rules.js";
import { stopTrialChargesRequest, checkoutSessionRequest, RESTRICTED_KEY_ENDPOINTS } from "./stripe-server-api.js";
import { reconcileBillingOnStartup } from "./stripe-webhook.js";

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
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-essai-annul-")); });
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
function mockApi() {
  let n = 0;
  const m = {
    calls: [] as { op: string; args: unknown[] }[],
    sessions: [] as { p: ServerCheckoutParams; s: ServerCheckoutSession }[],
    failures: [] as Fail[],
    /** stopTrialInvoice: report these steps as done, then never answer (the process "dies" in the middle of the chain). */
    hangAfterSteps: undefined as number | undefined,
    async createCheckoutSession(p: ServerCheckoutParams) {
      m.calls.push({ op: "createCheckoutSession", args: [p] });
      const s = { id: `cs_test_o3_${++n}_${seq}`, url: `https://checkout.stripe.com/c/pay/cs_test_o3_${n}`, expires_at: p.expires_at };
      m.sessions.push({ p, s });
      return s;
    },
    maybeFail() {
      const f = m.failures.shift();
      if (f) throw new StripeApiError(f.message ?? `HTTP ${f.status}`, f.status, f.step ?? 0);
    },
    async stopTrialInvoice(invoice: string, subscription: string, fromStep = 0, onStepDone?: (done: number) => Promise<void> | void) {
      m.calls.push({ op: "stopTrialInvoice", args: [invoice, subscription, fromStep] });
      if (m.hangAfterSteps !== undefined) {
        for (let i = fromStep; i < m.hangAfterSteps; i++) await onStepDone?.(i + 1);
        return new Promise<void>(() => { /* never settles: crash between finalize and void */ });
      }
      m.maybeFail();
      for (let i = fromStep; i < 4; i++) await onStepDone?.(i + 1);
    },
    async createTrialSubscription(p: TrialSubscriptionParams): Promise<TrialSubscriptionResult> {
      m.calls.push({ op: "createTrialSubscription", args: [p] });
      return { customer: `cus_mock_${p.idempotency_key.slice(-6)}`, subscription: (m as { nextSub?: string }).nextSub || `sub_mock_${p.idempotency_key.slice(-6)}`, status: "trialing", cancel_at_period_end: true, trial_end: Math.floor(Date.now() / 1000) + 14 * 86400 };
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

async function setup(name: string, o: { clock?: { t: number }; launchSeatsMax?: number; noApi?: boolean } = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const now = o.clock ? () => new Date(o.clock!.t) : undefined;
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), now, { launchSeatsMax: o.launchSeatsMax, keyDeliveryTtlMs: 24 * 3600e3 });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const logs: Record<string, any>[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => 0 } as any;
  const m = mockApi();
  const billing = serverCheckoutBilling({ api: m.api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" });
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing, stripeWebhookSecret: SECRET, billingTestMode: true, trialLive: true, billingLog: (l) => logs.push(l),
    stripePriceTable: TABLE, onOperatorAlert: (msg) => alerts.push(msg), keyDelivery, ...(o.noApi ? {} : { stripeServerApi: m.api }), preventiveRetryIntervalMs: 0,
  });
  const startup = await srv.startup;
  return { store, srv, startup, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), base: srv.url.replace(/\/mcp$/, ""), alerts, logs, deliveries, dataDir, m };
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
/**
 * A trial created through a Checkout Session BEFORE Julien 16h23 (data of an older version: since then trials are created by
 * the API with their cancellation scheduled at once). Server session registered as the old code did; completion SYNTHETIC.
 */
async function trial(x: X, sub: string, plan_id = "essentiel") {
  const pc = await x.store.createPairingIfAvailable({ plan_id, lang: "fr", consent: { quote: "Oui, je souscris", at: new Date().toISOString() }, trial: true });
  assert.ok("pairing_code" in pc, JSON.stringify(pc));
  const price_id = plan_id === "launch" ? PRICE_LAUNCH : PRICE_ESS;
  const s = { id: `cs_test_legacy_${++seq}_${Date.now()}`, url: "https://checkout.stripe.com/c/pay/cs_test_legacy", expires_at: Math.floor(Date.now() / 1000) + 1800 };
  const p = { plan_id, price_id, client_reference_id: checkoutRef(pc.pairing_code), expires_at: s.expires_at, trial: true,
    metadata: { plan_id, price_id, xvcache_origin: "server" }, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" } as ServerCheckoutParams;
  await x.store.registerServerSession({ session_id: s.id, expires_at: new Date(s.expires_at * 1000).toISOString(), plan_id, trial: true, purpose: "trial", pairing_code: pc.pairing_code });
  x.m.sessions.push({ p, s });
  assert.equal((await post(x.hook, completed(x, x.m.sessions.length - 1, sub))).json.ok, true);
  return { key: await reveal(x.store, x.deliveries[x.deliveries.length - 1]) };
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

/** Real TC4 customer.subscription.created (trialing, XVcache mark), re-addressed. */
const trialSub = (sub: string, patch: (o: any) => void = () => {}, type?: string) => real("p3_tc4_sub_created_trial", (e) => {
  const o = e.data.object; o.id = sub; if (type) e.type = type; patch(o);
});
const armActions = async (store: SubscriptionStore, sub: string) =>
  (await actionsOf(store, sub)).filter((a) => a.kind === "stop_trial_charges" && a.reason === "trial_cancel_not_scheduled");
const guardActions = async (store: SubscriptionStore, sub: string) =>
  (await actionsOf(store, sub)).filter((a) => a.kind === "trial_guard_violation" && a.reason === "trial_cancel_not_scheduled");
const stopCalls = (x: X, sub: string) => x.m.calls.filter((c) => c.op === "stopTrialCharges" && c.args[0] === sub).length;

// ------------------------------------------------------------------------------------------------ A1. mécanisme
test("A1 : mécanisme choisi = cancel_at_period_end=true sur l'abonnement d'essai, posé juste après sa création (Checkout ne le permet pas à la création) ; requête exacte, sans prorata ni facture ; permission rk_ couverte", () => {
  assert.equal(TRIAL_AUTO_CANCEL.mechanism, "cancel_at_period_end");
  assert.equal(TRIAL_AUTO_CANCEL.when, "right_after_trial_creation");
  assert.equal(TRIAL_AUTO_CANCEL.checkout_can_set_it_at_creation, false);
  // The request: ONLY cancel_at_period_end (no cancel_at timestamp → no proration; no invoice_now; no proration_behavior).
  assert.deepEqual(stopTrialChargesRequest("sub_x"), { method: "POST", path: "/v1/subscriptions/sub_x", form: { cancel_at_period_end: "true" } });
  // The trial Checkout Session itself is unchanged (subscription_data has neither cancel_at nor cancel_at_period_end).
  const f = checkoutSessionRequest({ price_id: PRICE_ESS, plan_id: "essentiel", client_reference_id: "xvr_x", expires_at: 1, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c", metadata: { xvcache_origin: "server" }, trial: true } as ServerCheckoutParams).form;
  assert.equal(Object.keys(f).some((k) => /cancel_at/.test(k)), false);
  assert.equal(f["subscription_data[trial_settings][end_behavior][missing_payment_method]"], "cancel");
  const ep = RESTRICTED_KEY_ENDPOINTS.find((e) => e.method === "POST" && e.path === "/v1/subscriptions/:id")!;
  assert.equal(ep.permission, "Subscriptions: Write");
  assert.match(ep.why, /trial created by Checkout before 16h23/); // post-recette f20104a: API trials are born scheduled
  assert.equal(RESTRICTED_KEY_PERMISSIONS.Subscriptions, "Write");
  assert.equal(RESTRICTED_KEY_PERMISSIONS.Customers, "Write", "Julien 16h23: trials are created by the API (customer first)");
  assert.ok(TRIAL_CANCEL_CONFIRM_MS > 0 && TRIAL_CANCEL_CONFIRM_MS <= 2 * 3600e3);
});

test("A1 : dès le checkout d'essai, le serveur programme l'annulation (1 appel) ; rejeu, subscription.created en retard → aucun 2e appel ; confirmation Stripe (cancel_at_period_end=true) enregistrée ; carte ajoutée ensuite → rien de plus", async () => {
  const x = await setup("a1");
  const sub = "sub_a1_trial";
  try {
    await trial(x, sub);
    await until(async () => (await armActions(x.store, sub)).some((a) => a.status === "executed"), "arm executed");
    assert.equal(stopCalls(x, sub), 1);
    assert.equal(await x.store.trialCancelScheduled(sub), false, "not confirmed by Stripe yet");
    // customer.subscription.created arrives after (still cancel_at_period_end=false): no second call, no guard.
    await post(x.hook, trialSub(sub));
    // Stripe confirms the scheduled cancellation.
    await post(x.hook, trialSub(sub, (o) => { o.cancel_at_period_end = true; o.cancel_at = o.trial_end; }, "customer.subscription.updated"));
    assert.equal(await x.store.trialCancelScheduled(sub), true);
    // A card added afterwards: already scheduled → no new action.
    await post(x.hook, trialSub(sub, (o) => { o.cancel_at_period_end = true; o.cancel_at = o.trial_end; o.default_payment_method = "pm_card_visa_masked"; }, "customer.subscription.updated"));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(stopCalls(x, sub), 1);
    assert.equal((await armActions(x.store, sub)).length, 1);
    assert.equal((await guardActions(x.store, sub)).length, 0);
    assert.equal((await actionsOf(x.store, sub)).filter((a) => a.reason === "trial_card_added").length, 0);
  } finally { await x.srv.close(); }
});

test("A1 : cancel_at égal à la fin d'essai compte comme programmé ; cancel_at après la fin d'essai NON (Stripe facturerait la période suivante)", async () => {
  const x = await setup("a1b");
  try {
    await trial(x, "sub_a1b_eq");
    await post(x.hook, trialSub("sub_a1b_eq", (o) => { o.cancel_at = o.trial_end; }, "customer.subscription.updated"));
    assert.equal(await x.store.trialCancelScheduled("sub_a1b_eq"), true);
    await trial(x, "sub_a1b_late");
    await post(x.hook, trialSub("sub_a1b_late", (o) => { o.cancel_at = o.trial_end + 30 * 86400; }, "customer.subscription.updated"));
    assert.equal(await x.store.trialCancelScheduled("sub_a1b_late"), false);
  } finally { await x.srv.close(); }
});

test("A1 : 429 sur la programmation puis serveur arrêté → au redémarrage la programmation est rejouée (durable) et exécutée", async () => {
  const clock = { t: Date.now() };
  const a = await setup("a1c", { clock });
  const sub = "sub_a1c";
  try {
    a.m.failures.push({ status: 429 });
    await trial(a, sub);
    await until(async () => (await armActions(a.store, sub)).some((x) => (x.attempts ?? 0) >= 1), "first attempt");
    assert.equal((await armActions(a.store, sub))[0].status, "pending");
  } finally { await a.srv.close(); }
  clock.t += 10 * 60e3;
  const b = await setup("a1c", { clock });
  try {
    assert.ok(b.startup.retried >= 1);
    assert.equal((await armActions(b.store, sub))[0].status, "executed");
    assert.equal(stopCalls(b, sub), 1);
  } finally { await b.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ A2. garde
test("A2 : sans exécuteur Stripe (pas de clé rk_), tout essai sans annulation programmée → alerte + action à faire à la main", async () => {
  const x = await setup("a2a", { noApi: true });
  const sub = "sub_a2a";
  try {
    await trial(x, sub);
    const arm = await armActions(x.store, sub);
    assert.equal(arm.length, 1);
    assert.equal(arm[0].status, "pending");
    assert.ok(x.alerts.some((m) => m.includes("trial_cancel_not_scheduled") && m.includes(sub) && m.includes("to do by hand")), x.alerts.join("\n"));
  } finally { await x.srv.close(); }
});

test("A2 : programmation exécutée mais jamais confirmée par Stripe après le délai → au démarrage (et au balayage) action humaine URGENTE + alerte, une seule fois ; un essai confirmé n'en a pas", async () => {
  const clock = { t: Date.now() };
  const a = await setup("a2b", { clock });
  try {
    await trial(a, "sub_a2b_unconfirmed");
    await trial(a, "sub_a2b_ok");
    await post(a.hook, trialSub("sub_a2b_ok", (o) => { o.cancel_at_period_end = true; o.cancel_at = o.trial_end; }, "customer.subscription.updated"));
    await until(async () => (await armActions(a.store, "sub_a2b_unconfirmed")).some((x) => x.status === "executed"), "arm");
    // Before the delay: nothing to flag.
    assert.equal((await a.store.trialCancelGuardSweep()).length, 0);
  } finally { await a.srv.close(); }
  clock.t += TRIAL_CANCEL_CONFIRM_MS + 60e3;
  const b = await setup("a2b", { clock });
  try {
    const g = await guardActions(b.store, "sub_a2b_unconfirmed");
    assert.equal(g.length, 1);
    assert.equal(g[0].priority, "urgent");
    assert.ok(b.alerts.some((m) => m.includes("sub_a2b_unconfirmed") && /no scheduled cancellation/i.test(m)), b.alerts.join("\n"));
    assert.equal((await guardActions(b.store, "sub_a2b_ok")).length, 0);
    assert.equal((await b.store.trialCancelGuardSweep()).length, 0, "idempotent");
  } finally { await b.srv.close(); }
  const c = await setup("a2b", { clock });
  try { assert.equal((await guardActions(c.store, "sub_a2b_unconfirmed")).length, 1, "still one after another restart"); } finally { await c.srv.close(); }
});

test("A2 : annulation retirée après confirmation (ex. « Ne pas annuler » dans le Dashboard) → action humaine URGENTE + alerte ; un événement plus ancien rejoué hors ordre ne déclenche rien", async () => {
  const x = await setup("a2c");
  const sub = "sub_a2c";
  try {
    await trial(x, sub);
    const conf = trialSub(sub, (o) => { o.cancel_at_period_end = true; o.cancel_at = o.trial_end; }, "customer.subscription.updated");
    const older = trialSub(sub, () => {}, "customer.subscription.created");
    older.created = conf.created - 100;
    await post(x.hook, conf);
    await post(x.hook, older);
    assert.equal((await guardActions(x.store, sub)).length, 0, "stale event ignored");
    await post(x.hook, trialSub(sub, (o) => { o.cancel_at_period_end = false; o.cancel_at = null; }, "customer.subscription.updated"));
    const g = await guardActions(x.store, sub);
    assert.equal(g.length, 1);
    assert.equal(g[0].priority, "urgent");
    assert.equal(await x.store.trialCancelScheduled(sub), false);
    assert.ok(x.alerts.some((m) => m.includes("trial_guard_violation") && m.includes(sub)), x.alerts.join("\n"));
  } finally { await x.srv.close(); }
});

test("A2 : la conversion reste un NOUVEL abonnement payant (pas de trial, pas d'annulation programmée dessus) ; l'essai est annulé à part", async () => {
  const x = await setup("a2d");
  try {
    const t = await trial(x, "sub_a2d_trial");
    const r = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui", subscribe_now_confirmed: true, price_shown_eur_excl_vat: 29 }, t.key);
    assert.equal(r.ok, true, JSON.stringify(r));
    const i = x.m.sessions.length - 1;
    assert.equal(x.m.sessions[i].p.trial, undefined);
    await post(x.hook, completed(x, i, "sub_a2d_paid"));
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(stopCalls(x, "sub_a2d_paid"), 0, "never schedule a cancellation on the paid subscription");
    assert.equal((await armActions(x.store, "sub_a2d_paid")).length, 0);
    assert.ok(x.m.calls.some((c) => c.op === "cancelTrialSubscription" && c.args[0] === "sub_a2d_trial"));
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ A3. Julien 16h09
test("A3 (Julien 16h09) : sans confirmation explicite « M'abonner maintenant » avec le prix affiché, AUCUNE session de paiement ni réservation ; texte mot pour mot (fr) et version anglaise", async () => {
  assert.equal(TRIAL_CONVERSION_NOTICE_TEXTS.fr, "En vous abonnant maintenant, votre essai se termine et la facturation commence immédiatement. Vous pouvez aussi attendre la fin de vos 14 jours.");
  assert.equal(TRIAL_CONVERSION_NOTICE_TEXTS.en, "By subscribing now, your trial ends and billing starts immediately. You can also wait until the end of your 14 days.");
  assert.equal(SUBSCRIBE_NOW_LABELS.fr, "M’abonner maintenant");
  const x = await setup("a3", { launchSeatsMax: 2 });
  try {
    const t = await trial(x, "sub_a3_trial", "launch");
    const before = x.m.sessions.length;
    const seats0 = await x.store.launchSeats();
    // 1. No confirmation at all.
    const r1 = await tool(x.srv.url, "request_trial_conversion", {}, t.key);
    assert.equal(r1.code, "SUBSCRIBE_NOW_CONFIRMATION_REQUIRED", JSON.stringify(r1));
    assert.equal(r1.conversion_notice_localized, TRIAL_CONVERSION_NOTICE_TEXTS.fr);
    assert.equal(r1.confirm_label_localized, "M’abonner maintenant");
    assert.equal(r1.price_eur_excl_vat, 19);
    assert.equal(r1.price_text_localized, "19 € HT/mois");
    assert.equal(r1.plan_id, "launch");
    assert.equal(r1.message_lang, "fr");
    assert.match(String(r1.next_action), /word for word/i);
    // 2. Confirmed but no price / a wrong price → still no session.
    assert.equal((await tool(x.srv.url, "request_trial_conversion", { subscribe_now_confirmed: true }, t.key)).code, "SUBSCRIBE_NOW_CONFIRMATION_REQUIRED");
    assert.equal((await tool(x.srv.url, "request_trial_conversion", { subscribe_now_confirmed: true, price_shown_eur_excl_vat: 29 }, t.key)).code, "SUBSCRIBE_NOW_CONFIRMATION_REQUIRED");
    assert.equal((await tool(x.srv.url, "request_trial_conversion", { subscribe_now_confirmed: false, price_shown_eur_excl_vat: 19 }, t.key)).code, "SUBSCRIBE_NOW_CONFIRMATION_REQUIRED");
    assert.equal(x.m.sessions.length, before, "no payment session without the confirmation");
    assert.deepEqual(await x.store.launchSeats(), seats0, "no reservation without the confirmation");
    // 3. Confirmed with the price shown → the payment session (seat taken only at the first successful payment).
    const ok = await tool(x.srv.url, "request_trial_conversion", { subscribe_now_confirmed: true, price_shown_eur_excl_vat: 19 }, t.key);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(x.m.sessions.length, before + 1);
    assert.equal((await x.store.launchSeats()).held, 0, "no seat before payment");
    // Essentiel (29 €): consent quote AND the subscribe-now confirmation at 29.
    const t2 = await trial(x, "sub_a3_trial2", "essentiel");
    const before2 = x.m.sessions.length;
    const e1 = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui, 29 € HT par mois" }, t2.key);
    assert.equal(e1.code, "SUBSCRIBE_NOW_CONFIRMATION_REQUIRED");
    assert.equal(e1.price_text_localized, "29 € HT/mois");
    assert.equal(x.m.sessions.length, before2, "no payment session without « M’abonner maintenant » at 29 €");
    const e2 = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui, 29 € HT par mois", subscribe_now_confirmed: true, price_shown_eur_excl_vat: 29 }, t2.key);
    assert.equal(e2.ok, true, JSON.stringify(e2));
    // English trial: English notice.
    const t3 = await (async () => {
      const r = await upgrade(x.srv.url, "essentiel", { trial: true, lang: "en", email: "essai@example.invalid" });
      assert.equal(r.ok, true, JSON.stringify(r));
      return { key: await reveal(x.store, x.deliveries[x.deliveries.length - 1]), r };
    })();
    const en = await tool(x.srv.url, "request_trial_conversion", {}, t3.key);
    assert.equal(en.conversion_notice_localized, TRIAL_CONVERSION_NOTICE_TEXTS.en);
    assert.equal(en.confirm_label_localized, SUBSCRIBE_NOW_LABELS.en);
    assert.equal(en.price_text_localized, "€29 excl. VAT/month");
  } finally { await x.srv.close(); }
});

test("A3 (Julien 16h09) : le texte est donné AVANT le paiement dans la description de l'outil, et le prix confirmé à 19 € devient 29 € si la dernière place part entre-temps → nouvelle confirmation, pas de session", async () => {
  const x = await setup("a3b", { launchSeatsMax: 1 });
  try {
    const c = new Client({ name: "a3b", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(x.srv.url)));
    const tools = (await c.listTools()).tools;
    await c.close();
    const d = tools.find((t) => t.name === "request_trial_conversion")!.description ?? "";
    assert.match(d, /subscribe_now_confirmed/);
    assert.match(d, /billing starts immediately/);
    const t = await trial(x, "sub_a3b_trial", "launch");
    const r1 = await tool(x.srv.url, "request_trial_conversion", {}, t.key);
    assert.equal(r1.price_eur_excl_vat, 19);
    await paidLaunch(x, "sub_a3b_last"); // the last seat goes
    const before = x.m.sessions.length;
    const r2 = await tool(x.srv.url, "request_trial_conversion", { subscribe_now_confirmed: true, price_shown_eur_excl_vat: 19 }, t.key);
    assert.equal(r2.code, "LAUNCH_SEATS_FULL");
    assert.equal(x.m.sessions.length, before);
  } finally { await x.srv.close(); }
});
