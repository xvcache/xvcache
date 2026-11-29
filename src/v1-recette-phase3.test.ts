/**
 * Recette phase 3 de 6dba9af (Mochi, 24/11/2026 14:28–15:20, bac à sable) — correctifs écrits en TDD (tests AVANT le code).
 * Aucun appel Stripe : StripeServerApi est SIMULÉ. Événements : vrais objets du bac à sable des phases 3 et 2 ter
 * (fixtures masquées : test/fixtures/stripe-sandbox-2026-11-24/events-phase3.json).
 *  1. (sérieux, cas 9d) tout argent encaissé puis rejeté → action humaine refund_and_cancel URGENTE + alerte, jamais automatique ;
 *  2. void / stop / finalize / cancel refusés en 429 ou 5xx → nouvelles tentatives à délai croissant, bornées, puis humain urgent ;
 *  3. plus aucune action deactivate / reactivate du Payment Link de lancement ;
 *  4. pages /checkout/done et /checkout/cancel ; CONSENT_REQUIRED en français ; --reissue-key sans e-mail configuré ;
 *     objets Stripe sans métadonnée XVcache (créés hors XVcache) ignorés et journalisés ;
 *  5. (question de Mochi, comportement inchangé) essai de lancement demandé quand c'est complet.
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
import { SubscriptionStore, checkoutRef, type PendingKeyDelivery } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { signStripePayload, STRIPE_WEBHOOK_PATH, retryPreventiveActions } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import { StripeApiError, runStripeSteps, stopTrialInvoiceRequests, type StripeServerApi, type ServerCheckoutParams, type ServerCheckoutSession, type StripeRequest, type TrialSubscriptionParams, type TrialSubscriptionResult } from "./stripe-server-api.js";
import { runOperatorCommand } from "./operator-keys.js";
import type { PriceTable } from "./stripe-price-table.js";
import { PREVENTIVE_RETRY, preventiveRetryDelayMs, CONSENT_REQUIRED_TEXTS, CHECKOUT_RETURN_PAGES } from "./v1-rules.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXDIR = path.join(ROOT, "test", "fixtures", "stripe-sandbox-2026-11-24");
const P3 = JSON.parse(readFileSync(path.join(FIXDIR, "events-phase3.json"), "utf8")).events as Record<string, any>;
// Oracle phase 3 (point 8): the local provenance tag is not part of what Stripe sends.
for (const e of Object.values(P3)) delete e._provenance;
const SECRET = "whsec_local_fake_not_a_secret";
const PRICE_ESS = "price_1UfGnFCz8d2UHOH9Z8NL4LxY";
const PRICE_LAUNCH = "price_1UfGnHCz8d2UHOH9ZH4Lo7Kz";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: PRICE_ESS, lookup_key: "recette-2026-11-24-essentiel-29", amount: 2900, currency: "eur", interval: "month" },
  { plan_id: "launch", price_id: PRICE_LAUNCH, lookup_key: "recette-2026-11-24-lancement-19", amount: 1900, currency: "eur", interval: "month" },
] };

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-v1-p3-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
function real(name: string, patch: (e: any) => void = () => {}): any {
  const e = clone(P3[name]);
  assert.ok(e, `fixture ${name}`);
  e.id = `${e.id}_p${++seq}`;
  e.created = Math.floor(Date.now() / 1000) + seq;
  if (e.type === "checkout.session.completed" && e.data?.object && e.data.object.consent == null) { e.data.object.consent = { promotions: null, terms_of_service: "accepted" }; e.data.object.consent_collection = { payment_method_reuse_agreement: null, promotions: "none", terms_of_service: "required" }; } // lot CGV 29/11 : les sessions exigent l'acceptation des CGV (consent_collection) ; un test peut la retirer via patch
  patch(e);
  return e;
}
const subOf = (name: string): string => { const o = P3[name].data.object; return o.object === "subscription" ? o.id : (o.subscription ?? o.parent?.subscription_details?.subscription); };

type Fail = { status?: number; step?: number; message?: string };
function mockApi() {
  let n = 0;
  const m = {
    calls: [] as { op: string; args: unknown[] }[],
    sessions: [] as { p: ServerCheckoutParams; s: ServerCheckoutSession }[],
    /** Next failures, consumed in order, for the preventive operations. */
    failures: [] as Fail[],
    alwaysFail: undefined as Fail | undefined,
    async createCheckoutSession(p: ServerCheckoutParams) {
      m.calls.push({ op: "createCheckoutSession", args: [p] });
      const s = { id: `cs_test_p3_${++n}_${seq}`, url: `https://checkout.stripe.com/c/pay/cs_test_p3_${n}`, expires_at: p.expires_at };
      m.sessions.push({ p, s });
      return s;
    },
    maybeFail() {
      const f = m.alwaysFail ?? m.failures.shift();
      if (f) throw new StripeApiError(f.message ?? `HTTP ${f.status}`, f.status, f.step ?? 0);
    },
    async stopTrialInvoice(invoice: string, subscription: string, fromStep = 0) { m.calls.push({ op: "stopTrialInvoice", args: [invoice, subscription, fromStep] }); m.maybeFail(); },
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
type Mock = ReturnType<typeof mockApi>;

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}

async function setup(name: string, o: { launchSeatsMax?: number; clock?: { t: number }; keyEmail?: boolean; retryEveryMs?: number } = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const now = o.clock ? () => new Date(o.clock!.t) : undefined;
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), now, {
    launchSeatsMax: o.launchSeatsMax, ...(o.keyEmail === false ? {} : { keyDeliveryTtlMs: 24 * 3600e3 }),
  });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const logs: Record<string, any>[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => {} } as any;
  const m = mockApi();
  const billing = serverCheckoutBilling({ api: m.api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" });
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing, stripeWebhookSecret: SECRET, billingTestMode: true, trialLive: true, billingLog: (l) => logs.push(l),
    stripePriceTable: TABLE, onOperatorAlert: (msg) => alerts.push(msg), keyDelivery, stripeServerApi: m.api, preventiveRetryIntervalMs: o.retryEveryMs ?? 0,
  });
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), base: srv.url.replace(/\/mcp$/, ""), alerts, logs, deliveries, dataDir, m };
}
type X = Awaited<ReturnType<typeof setup>>;
type ToolOut = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => (r as ToolOut).content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string): Promise<Record<string, any>> {
  const c = new Client({ name: "p3", version: "0" });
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
/** checkout.session.completed of a session the (mock) server created, from the REAL phase 3 server session (F0 / TC4 shapes). */
function completed(x: X, i: number, sub: string) {
  const { p, s } = x.m.sessions[i];
  return real("p3_f0_checkout_server_launch", (e) => {
    const o = e.data.object;
    o.id = s.id; o.client_reference_id = p.client_reference_id; o.subscription = sub; o.metadata = { ...p.metadata };
    if (p.trial) { o.amount_subtotal = 0; o.amount_total = 0; o.payment_status = "no_payment_required"; o.payment_method_collection = "if_required"; }
    else { const amt = p.plan_id === "launch" ? 1900 : 2900; o.amount_subtotal = amt; o.amount_total = amt; o.payment_status = "paid"; }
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
/** Real TC4 draft invoice (invoice.created at trial_end), re-addressed to a trial of this store. */
const draftInvoice = (sub: string, inv: string) => real("p3_tc4_invoice_created_draft", (e) => { const o = e.data.object; o.id = inv; o.parent.subscription_details.subscription = sub; });
const actionsOf = async (x: X, sub: string) => (await x.store.operatorActions()).filter((a) => a.subscription === sub);

// ------------------------------------------------------------------------------------------------ 1. argent rejeté
test("1 (cas 9d, vrai événement): 29 € payés sur le lien Essentiel avec la référence d'un lancement → plan_mismatch, aucune clé, MAIS action humaine refund_and_cancel URGENTE + alerte ; rejeu : une seule action ; rien d'automatique", async () => {
  const x = await setup("p3-9d");
  try {
    const f0 = await paidLaunch(x, "sub_p3_f0");
    const keysBefore = (await x.store.listKeys()).length;
    const ev = real("p3_9d_checkout_essentiel_link_launch_ref", (e) => { e.data.object.client_reference_id = f0.ref; });
    const sub9d = ev.data.object.subscription as string;
    const r = await post(x.hook, ev);
    assert.equal(r.status, 200);
    assert.equal(r.json.rejected, true);
    assert.equal(r.json.reason, "plan_mismatch");
    assert.equal((await x.store.listKeys()).length, keysBefore, "no key");
    const acts = await actionsOf(x, sub9d);
    assert.equal(acts.length, 1, JSON.stringify(acts));
    assert.equal(acts[0].kind, "refund_and_cancel");
    assert.equal(acts[0].reason, "payment_rejected");
    assert.equal(acts[0].rejected_reason, "plan_mismatch");
    assert.equal(acts[0].priority, "urgent");
    assert.equal(acts[0].status, "pending", "never executed automatically");
    assert.ok(x.alerts.some((m) => /refund_and_cancel/.test(m) && m.includes(sub9d)), x.alerts.join("\n"));
    await post(x.hook, { ...ev });
    await post(x.hook, real("p3_9d_checkout_essentiel_link_launch_ref", (e) => { e.data.object.client_reference_id = f0.ref; }));
    assert.equal((await actionsOf(x, sub9d)).length, 1, "redelivery / replay: still one action");
    assert.equal((await x.store.launchSeats()).held, 1, "F0 keeps its seat, nothing else changes");
    assert.ok(!x.m.calls.some((c) => /refund/i.test(c.op)));
  } finally { await x.srv.close(); }
});

test("1 généralisé : montant, devise, prix inconnu, offre non vendue, récurrence (abonnement actif) — tout argent encaissé rejeté donne UNE action humaine refund_and_cancel urgente ; un rejet sans argent ou d'un autre environnement n'en crée pas", async () => {
  const x = await setup("p3-1-general");
  try {
    const f0 = await paidLaunch(x, "sub_p3_g0");
    const variants: [string, (o: any) => void][] = [
      ["amount_mismatch", (o) => { o.amount_total = 2500; o.amount_subtotal = 2500; }],
      ["currency_mismatch", (o) => { o.currency = "usd"; }],
      ["unknown_price", (o) => { o.metadata = { ...o.metadata, price_id: "price_unknown_p3", lookup_key: "lookup-inconnu-p3", plan_id: "essentiel" }; }],
    ];
    for (const [reason, patch] of variants) {
      const ev = real("p3_4b_checkout_essentiel_link", (e) => { const o = e.data.object; o.subscription = `sub_p3_${reason}`; o.client_reference_id = null; patch(o); });
      const r = await post(x.hook, ev);
      assert.equal(r.json.rejected, true, `${reason}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.reason, reason);
      const acts = await actionsOf(x, `sub_p3_${reason}`);
      assert.equal(acts.length, 1, reason);
      assert.deepEqual([acts[0].kind, acts[0].priority, acts[0].status, acts[0].rejected_reason], ["refund_and_cancel", "urgent", "pending", reason]);
    }
    // Récurrence changée sur le prix d'un abonnement qui encaisse (active) → humain.
    const yearly = real("p3_f0_sub_created", (e) => { const o = e.data.object; o.id = "sub_p3_g0"; o.items.data[0].price.recurring.interval = "year"; o.items.data[0].plan && (o.items.data[0].plan.interval = "year"); });
    const ry = await post(x.hook, yearly);
    assert.equal(ry.json.reason, "price_terms_mismatch");
    const ya = (await actionsOf(x, "sub_p3_g0")).filter((a) => a.kind === "refund_and_cancel");
    assert.equal(ya.length, 1);
    assert.equal(ya[0].rejected_reason, "price_terms_mismatch");
    // Sans argent (essai à 0 € sur un prix inconnu) : rejet, aucune action de remboursement.
    const zero = real("p3_4b_checkout_essentiel_link", (e) => { const o = e.data.object; o.subscription = "sub_p3_zero"; o.amount_total = 0; o.amount_subtotal = 0; o.payment_status = "no_payment_required"; o.metadata = { ...o.metadata, price_id: "price_unknown_p3" }; });
    const rz = await post(x.hook, zero);
    assert.equal(rz.json.rejected, true);
    assert.equal((await actionsOf(x, "sub_p3_zero")).filter((a) => a.kind === "refund_and_cancel").length, 0);
    // Autre environnement (livemode) : refusé sans action (le serveur ne peut pas agir sur l'autre compte).
    const live = real("p3_4b_checkout_essentiel_link", (e) => { e.livemode = true; e.data.object.livemode = true; e.data.object.subscription = "sub_p3_live"; });
    assert.equal((await post(x.hook, live)).json.reason, "livemode_mismatch");
    assert.equal((await actionsOf(x, "sub_p3_live")).length, 0);
    assert.ok(f0.ref);
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ 2. 429 / 5xx
test("2 (cas TC2) : void refusé en 429 → l'action reste pending, nouvelle tentative à délai croissant reprise À L'ÉTAPE qui a échoué (pas de 2e finalize) ; succès ensuite ; idempotent", async () => {
  const clock = { t: Date.parse("2026-12-08T10:00:00Z") };
  const x = await setup("p3-429", { clock });
  try {
    await trial(x, "sub_p3_tc2");
    x.m.failures.push({ status: 429, step: 2, message: "Test clock advancement underway" });
    await post(x.hook, draftInvoice("sub_p3_tc2", "in_p3_tc2"));
    let a = (await actionsOf(x, "sub_p3_tc2")).find((z) => z.kind === "void_trial_invoice")!;
    assert.equal(a.status, "pending", "429 is not a failure");
    assert.equal(a.attempts, 1);
    assert.equal(a.steps_done, 2, "auto_advance and finalize already done");
    assert.equal(Date.parse(a.next_attempt_at!) - clock.t, preventiveRetryDelayMs(1));
    assert.equal(await retryPreventiveActions({ store: x.store, stripeServerApi: x.m.api }), 0, "not due yet");
    clock.t += preventiveRetryDelayMs(1);
    assert.equal(await retryPreventiveActions({ store: x.store, stripeServerApi: x.m.api }), 1);
    const inv = x.m.calls.filter((c) => c.op === "stopTrialInvoice");
    assert.deepEqual(inv.map((c) => c.args[2]), [0, 2], "the retry starts at the void");
    a = (await actionsOf(x, "sub_p3_tc2")).find((z) => z.kind === "void_trial_invoice")!;
    assert.equal(a.status, "executed");
    clock.t += 3600e3;
    assert.equal(await retryPreventiveActions({ store: x.store, stripeServerApi: x.m.api }), 0, "idempotent");
    await post(x.hook, draftInvoice("sub_p3_tc2", "in_p3_tc2"));
    assert.equal(x.m.calls.filter((c) => c.op === "stopTrialInvoice").length, 2, "redelivered invoice.created: nothing re-run");
  } finally { await x.srv.close(); }
});

test("2 : 5xx répétés → tentatives bornées (délais croissants), puis action humaine URGENTE + alerte ; plus aucun appel ensuite ; jamais 'failed' pour un 429/5xx", async () => {
  const clock = { t: Date.parse("2026-12-08T10:00:00Z") };
  const x = await setup("p3-5xx", { clock });
  try {
    await trial(x, "sub_p3_5xx");
    x.m.alwaysFail = { status: 503, step: 0, message: "Service Unavailable" };
    await post(x.hook, draftInvoice("sub_p3_5xx", "in_p3_5xx"));
    const delays: number[] = [];
    for (let i = 0; i < PREVENTIVE_RETRY.maxAttempts + 2; i++) {
      const a = (await actionsOf(x, "sub_p3_5xx")).find((z) => z.kind === "void_trial_invoice")!;
      assert.notEqual(a.status, "failed");
      if (a.needs_human) break;
      delays.push(Date.parse(a.next_attempt_at!) - clock.t);
      clock.t = Date.parse(a.next_attempt_at!);
      // Same wiring as the server's retry timer (remote.ts): the operator alert channel is passed in.
      await retryPreventiveActions({ store: x.store, stripeServerApi: x.m.api, onOperatorAlert: (msg) => x.alerts.push(msg) });
    }
    const a = (await actionsOf(x, "sub_p3_5xx")).find((z) => z.kind === "void_trial_invoice")!;
    assert.equal(a.needs_human, true);
    assert.equal(a.priority, "urgent");
    assert.equal(a.status, "pending");
    assert.equal(a.attempts, PREVENTIVE_RETRY.maxAttempts);
    assert.equal(x.m.calls.filter((c) => c.op === "stopTrialInvoice").length, PREVENTIVE_RETRY.maxAttempts, "bounded");
    for (let i = 1; i < delays.length; i++) assert.ok(delays[i] > delays[i - 1], `growing delays ${delays}`);
    assert.ok(x.alerts.some((m) => /retries exhausted/i.test(m) && m.includes("sub_p3_5xx")), x.alerts.join("\n"));
    clock.t += 24 * 3600e3;
    await retryPreventiveActions({ store: x.store, stripeServerApi: x.m.api });
    assert.equal(x.m.calls.filter((c) => c.op === "stopTrialInvoice").length, PREVENTIVE_RETRY.maxAttempts, "no call once handed to a human");
  } finally { await x.srv.close(); }
});

test("2 : même traitement pour stop (cancel_at_period_end) et cancel (DELETE) ; une erreur non transitoire (400) va tout de suite à l'humain, en urgent", async () => {
  const clock = { t: Date.parse("2026-12-08T10:00:00Z") };
  const x = await setup("p3-stop", { clock });
  try {
    await trial(x, "sub_p3_stop");
    x.m.failures.push({ status: 500 });
    const card = real("p3_tc4_sub_updated_card", (e) => { const o = e.data.object; o.id = "sub_p3_stop"; o.status = "trialing"; o.default_payment_method = "pm_card_visa"; o.cancel_at_period_end = false; });
    await post(x.hook, card);
    let a = (await actionsOf(x, "sub_p3_stop")).find((z) => z.kind === "stop_trial_charges")!;
    assert.deepEqual([a.status, a.attempts], ["pending", 1]);
    clock.t = Date.parse(a.next_attempt_at!);
    await retryPreventiveActions({ store: x.store, stripeServerApi: x.m.api });
    a = (await actionsOf(x, "sub_p3_stop")).find((z) => z.kind === "stop_trial_charges")!;
    assert.equal(a.status, "executed");
    // Non transitoire.
    await trial(x, "sub_p3_bad");
    x.m.failures.push({ status: 400, message: "No such subscription" });
    await post(x.hook, real("p3_tc4_sub_updated_card", (e) => { const o = e.data.object; o.id = "sub_p3_bad"; o.status = "trialing"; o.default_payment_method = "pm_card_visa"; o.cancel_at_period_end = false; }));
    const b = (await actionsOf(x, "sub_p3_bad")).find((z) => z.kind === "stop_trial_charges")!;
    assert.equal(b.needs_human, true);
    assert.equal(b.priority, "urgent");
    assert.equal(b.attempts, 1);
    assert.ok(x.alerts.some((m) => m.includes("sub_p3_bad") && /human/i.test(m)));
  } finally { await x.srv.close(); }
});

test("2 : runStripeSteps reprend à l'étape demandée et signale l'étape et le statut HTTP d'un échec", async () => {
  const sent: string[] = [];
  const reqs = stopTrialInvoiceRequests("in_x", "sub_x");
  const send = async (r: StripeRequest) => { sent.push(`${r.method} ${r.path}`); if (r.path.endsWith("/void") && sent.length < 4) throw new StripeApiError("rate limited", 429); };
  await assert.rejects(runStripeSteps(send, reqs, 0), (e: unknown) => e instanceof StripeApiError && e.status === 429 && e.step === 2);
  sent.length = 3;
  await runStripeSteps(send, reqs, 2);
  assert.deepEqual(sent.slice(3), ["POST /v1/invoices/in_x/void", "DELETE /v1/subscriptions/sub_x"]);
});

// ------------------------------------------------------------------------------------------------ 3. plus d'action Payment Link
test("3 : plafond atteint puis place libérée → plus aucune action deactivate / reactivate du Payment Link de lancement", async () => {
  const x = await setup("p3-nolink", { launchSeatsMax: 1 });
  try {
    await paidLaunch(x, "sub_p3_last");
    await post(x.hook, real("p3_tc4_sub_deleted", (e) => { const o = e.data.object; o.id = "sub_p3_last"; o.metadata = { plan_id: "launch", xvcache_origin: "server" }; o.items.data[0].price.id = PRICE_LAUNCH; o.items.data[0].price.unit_amount = 1900; }));
    assert.equal((await x.store.launchSeats()).held, 0);
    const kinds = (await x.store.operatorActions()).map((a) => a.kind);
    assert.ok(!kinds.includes("deactivate_launch_payment_link") && !kinds.includes("reactivate_launch_payment_link"), kinds.join(","));
    assert.ok(!x.alerts.some((m) => /payment_link/.test(m)));
  } finally { await x.srv.close(); }
});

test("2 : le serveur relance lui-même les actions préventives dues (minuterie) et alerte sur son canal quand un humain doit prendre la main", async () => {
  const clock = { t: Date.parse("2026-12-08T10:00:00Z") };
  const x = await setup("p3-timer", { clock, retryEveryMs: 15 });
  try {
    await trial(x, "sub_p3_timer");
    x.m.failures.push({ status: 429, step: 2, message: "Test clock advancement underway" });
    await post(x.hook, draftInvoice("sub_p3_timer", "in_p3_timer"));
    clock.t += preventiveRetryDelayMs(1);
    for (let i = 0; i < 100 && x.m.calls.filter((c) => c.op === "stopTrialInvoice").length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    const a = (await actionsOf(x, "sub_p3_timer")).find((z) => z.kind === "void_trial_invoice")!;
    for (let i = 0; i < 100 && (await actionsOf(x, "sub_p3_timer")).find((z) => z.kind === "void_trial_invoice")!.status !== "executed"; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await actionsOf(x, "sub_p3_timer")).find((z) => z.kind === "void_trial_invoice")!.status, "executed", JSON.stringify(a));
    // Then a non-transient refusal on another trial → the timer path is not needed: immediate human hand-off, alerted.
    await trial(x, "sub_p3_timer_b");
    x.m.failures.push({ status: 400, step: 0, message: "invoice is not a draft" });
    await post(x.hook, draftInvoice("sub_p3_timer_b", "in_p3_timer_b"));
    assert.ok(x.alerts.some((m) => /human/i.test(m) && m.includes("sub_p3_timer_b")), x.alerts.join("\n"));
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ 4. points mineurs
test("4 : /checkout/done et /checkout/cancel répondent par une page simple en français (pas de 404, aucune donnée)", async () => {
  const x = await setup("p3-pages");
  try {
    for (const [p, re] of [["/checkout/done", CHECKOUT_RETURN_PAGES.done.fr], ["/checkout/cancel", CHECKOUT_RETURN_PAGES.cancel.fr]] as const) {
      const r = await fetch(x.base + p + "?session_id=cs_test_x");
      assert.equal(r.status, 200, p);
      assert.match(String(r.headers.get("content-type")), /text\/html/);
      const html = await r.text();
      assert.match(html, /<html lang="fr">/);
      assert.ok(html.includes(re.title) && html.includes(re.body), p);
      assert.doesNotMatch(html, /cs_test_x|xvc_|xvp_/);
    }
    assert.match(CHECKOUT_RETURN_PAGES.cancel.fr.body, /Aucun paiement/);
  } finally { await x.srv.close(); }
});

test("4 : CONSENT_REQUIRED a un message en français quand la langue est fr (request_upgrade et request_trial_conversion), en anglais sinon", async () => {
  const x = await setup("p3-consent");
  try {
    const up = await tool(x.srv.url, "request_upgrade", { plan_id: "essentiel", lang: "fr" });
    assert.equal(up.code, "CONSENT_REQUIRED");
    assert.equal(up.message_lang, "fr");
    assert.equal(up.message_localized, CONSENT_REQUIRED_TEXTS.upgrade.fr);
    const upEn = await tool(x.srv.url, "request_upgrade", { plan_id: "essentiel", lang: "en" });
    assert.equal(upEn.message_lang, "en");
    const t = await trial(x, "sub_p3_consent", "launch");
    const c = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel" }, t.key);
    assert.equal(c.code, "CONSENT_REQUIRED");
    assert.equal(c.message_lang, "fr");
    assert.equal(c.message_localized, CONSENT_REQUIRED_TEXTS.essentiel.fr);
    assert.match(c.message_localized, /29 € HT/);
  } finally { await x.srv.close(); }
});

test("4 : --reissue-key sans e-mail configuré → nouvelle clé mise en file avec un avertissement clair (plus d'erreur no_email) ; ancienne clé invalide ; place inchangée ; jamais la clé à l'écran", async () => {
  const x = await setup("p3-reissue");
  try {
    await paidLaunch(x, "sub_p3_reissue");
    const k1 = await reveal(x.store, x.deliveries[x.deliveries.length - 1]);
    const id = (await x.store.listKeys())[0].id;
    // Same data file, but a CLI process WITHOUT the key email settings.
    const cli = new SubscriptionStore(path.join(x.dataDir, "subscriptions.json"));
    const out: string[] = []; const err: string[] = [];
    const code = await runOperatorCommand(["--reissue-key", id], cli, { out: (s) => out.push(s), err: (s) => err.push(s) });
    assert.equal(code, 0, err.join(""));
    const j = JSON.parse(out.join(""));
    assert.equal(j.ok, true);
    assert.equal(j.queued, true);
    assert.match(err.join(""), /XVCACHE_KEY_EMAIL/);
    assert.match(err.join(""), /queued|en file/i);
    assert.doesNotMatch(out.join("") + err.join(""), /xvc_[A-Za-z0-9_-]{8,}/);
    assert.equal(await cli.authenticate(k1), null, "old key invalid at once");
    assert.equal((await cli.listRecoverableDeliveries()).length, 1, "sent when the server with email resumes");
    assert.equal((await cli.launchSeats()).held, 1);
  } finally { await x.srv.close(); }
});

test("4 (témoin réel) : abonnement, facture et fin d'essai créés HORS XVcache sur le même compte → ignorés et journalisés : aucune action, aucun appel Stripe (même avec l'exécuteur branché)", async () => {
  const x = await setup("p3-foreign");
  try {
    for (const n of ["p3_temoin_sub_created", "p3_temoin_trial_will_end", "p3_temoin_invoice_created_draft", "p3_temoin_invoice_paid_0"]) {
      const r = await post(x.hook, real(n));
      assert.equal(r.status, 200, n);
      assert.equal(r.json.ignored, "not_xvcache", `${n}: ${JSON.stringify(r.json)}`);
    }
    const foreignCheckout = real("p3_4b_checkout_essentiel_link", (e) => { const o = e.data.object; o.metadata = { other_app: "x" }; o.client_reference_id = null; o.subscription = "sub_other_app"; });
    assert.equal((await post(x.hook, foreignCheckout)).json.ignored, "not_xvcache");
    assert.equal((await x.store.operatorActions()).length, 0);
    assert.equal(x.m.calls.filter((c) => c.op !== "createCheckoutSession").length, 0);
    assert.ok(x.logs.some((l) => l.ignored === "not_xvcache" && l.type === "invoice.created"));
    // A subscription the store already knows is never ignored, even if Stripe sends it without metadata.
    await trial(x, "sub_p3_known");
    const bare = real("p3_tc4_sub_updated_card", (e) => { const o = e.data.object; o.id = "sub_p3_known"; o.metadata = {}; o.status = "trialing"; o.default_payment_method = "pm_card_visa"; o.cancel_at_period_end = false; });
    const r = await post(x.hook, bare);
    assert.notEqual(r.json.ignored, "not_xvcache");
    assert.ok((await actionsOf(x, "sub_p3_known")).some((a) => a.kind === "stop_trial_charges"));
  } finally { await x.srv.close(); }
});

test("4 (P2T réel) : un essai sans carte (end_behavior cancel) qui finit sans prélèvement ne crée aucune action ; ses actions ouvertes se ferment", async () => {
  const x = await setup("p3-p2t");
  try {
    const P2T = (n: string) => real(n);
    const sub = subOf("p2t_trial_cancel_sub_created");
    assert.equal(P3.p2t_trial_cancel_sub_created.data.object.trial_settings.end_behavior.missing_payment_method, "cancel");
    await post(x.hook, P2T("p2t_trial_cancel_sub_created"));
    await post(x.hook, P2T("p2t_trial_cancel_trial_will_end"));
    await post(x.hook, P2T("p2t_trial_cancel_sub_deleted"));
    assert.equal((await actionsOf(x, sub)).filter((a) => a.status === "pending").length, 0);
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ 5. question de Mochi (inchangé)
test("5 — RÉVISÉ par Julien 24/11 15h54 : request_upgrade(launch, trial=true) quand c'est complet → essai accepté (aucune place réservée) avec l'avertissement « tarif de lancement non garanti » ; l'essai Essentiel reste possible", async () => {
  const x = await setup("p3-q5", { launchSeatsMax: 1 });
  try {
    await paidLaunch(x, "sub_p3_q5");
    const before = x.m.sessions.length;
    const r = await upgrade(x.srv.url, "launch", { trial: true, email: "essai@example.invalid" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.notEqual(r.code, "LAUNCH_SEATS_FULL");
    assert.equal(r.launch_seats_full_now, true);
    assert.match(String(r.launch_price_notice_localized), /n'est pas garanti/);
    assert.equal(x.m.sessions.length, before, "Julien 16h23: a trial is created by the API, no Checkout Session");
    assert.equal((await x.store.launchSeats()).held, 1, "the trial holds no seat");
    const e = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(e.ok, true);
    assert.equal(x.m.calls.filter((c) => c.op === "createTrialSubscription").length, 2);
  } finally { await x.srv.close(); }
});

test("fixtures phase 3 : masquées (aucun e-mail réel, aucune URL, aucun secret), toutes en livemode=false", () => {
  const raw = readFileSync(path.join(FIXDIR, "events-phase3.json"), "utf8");
  assert.doesNotMatch(raw, /(sk|rk)_(test|live)_[A-Za-z0-9]{6,}|whsec_[A-Za-z0-9]{6,}|xvc_[A-Za-z0-9]{8,}/);
  for (const m of raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []) assert.equal(m, "client@exemple.invalid");
  assert.doesNotMatch(raw, /https?:\/\/(?!masked\.invalid\/)/);
  for (const [k, e] of Object.entries(P3)) assert.equal(e.livemode, false, k);
  assert.ok(checkoutRef("xvp_x").startsWith("xvr_"));
});
