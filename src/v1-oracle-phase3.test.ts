/**
 * Relecture de l'Oracle sur la recette phase 3 (message b840c55b, 24/11/2026 15h38) — écrit en TDD (tests AVANT le code).
 * Aucun appel Stripe : StripeServerApi est SIMULÉ ; événements = vrais objets du bac à sable (fixtures masquées).
 *  1. refund_and_cancel durable (disque, redémarrage), dédupliqué, visible (--billing-actions + alerte au démarrage) ;
 *  2. aucune mutation Stripe sur un objet dont la marque XVcache n'est pas vérifiée (garde central) ;
 *  3. arrêt de facture d'essai durable : panne au moment critique, redémarrage, réconciliation, événements en retard ;
 *     carte sur le client ET sur l'abonnement ; indisponibilité pendant tout le délai (≈ 60 min) ;
 *  4. /checkout/done montre l'état réel connu du serveur (en attente / payé / essai / échoué / refusé), jamais « succès » par défaut ;
 *  6. e-mail non configuré : diagnostic au démarrage ;
 *  8. fixtures : provenance réelle / synthétique étiquetée.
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
import { CHECKOUT_DONE_PAGES, LAUNCH_TRIAL_NOTICE_TEXTS } from "./v1-rules.js";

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
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-oracle-p3-")); });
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

async function setup(name: string, o: { clock?: { t: number }; launchSeatsMax?: number } = {}) {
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
    stripePriceTable: TABLE, onOperatorAlert: (msg) => alerts.push(msg), keyDelivery, stripeServerApi: m.api, preventiveRetryIntervalMs: 0,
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

// ------------------------------------------------------------------------------------------------ 1. durable
test("O1 : refund_and_cancel est DURABLE (fichier, relu après redémarrage), dédupliqué (rejeu, nouvel id d'événement, autre raison), visible (--billing-actions + alerte de reprise au démarrage)", async () => {
  const a = await setup("o1");
  let sub9d = "";
  const ev = real("p3_9d_checkout_essentiel_link_launch_ref");
  try {
    const f0 = await paidLaunch(a, "sub_o1_f0");
    ev.data.object.client_reference_id = f0.ref;
    sub9d = ev.data.object.subscription;
    assert.equal((await post(a.hook, ev)).json.reason, "plan_mismatch");
    // Written to disk before the webhook answered (atomic rename of the store file).
    const raw = JSON.parse(await fs.readFile(path.join(a.dataDir, "subscriptions.json"), "utf8"));
    assert.equal(raw.operator_actions.filter((x: OperatorAction) => x.subscription === sub9d && x.kind === "refund_and_cancel").length, 1);
  } finally { await a.srv.close(); }
  // Operator CLI on the same data file (no server running).
  const list = await cli(a.dataDir, ["--billing-actions"]);
  assert.equal(list.code, 0);
  const listed = (JSON.parse(list.out) as OperatorAction[]).filter((x) => x.subscription === sub9d);
  assert.deepEqual(listed.map((x) => [x.kind, x.priority, x.status, x.rejected_reason]), [["refund_and_cancel", "urgent", "pending", "plan_mismatch"]]);
  // Restart: the open urgent action is announced again (operator alert), read back from disk.
  const b = await setup("o1");
  try {
    assert.ok(b.alerts.some((m) => /startup/i.test(m) && m.includes(listed[0].id) && /refund_and_cancel/.test(m) && m.includes(sub9d)), b.alerts.join("\n"));
    assert.ok(b.startup.open_actions >= 1);
    // Stripe redelivers the same event, then the same session under a new event id, then the invoice is paid: still ONE action.
    assert.equal((await post(b.hook, ev)).json.duplicate, true);
    await post(b.hook, real("p3_9d_checkout_essentiel_link_launch_ref", (e) => { e.data.object.client_reference_id = ev.data.object.client_reference_id; }));
    await post(b.hook, real("p3_9d_invoice_paid_2900"));
    assert.equal((await actionsOf(b.store, sub9d)).filter((x) => x.kind === "refund_and_cancel").length, 1);
    assert.equal((await actionsOf(b.store, sub9d)).filter((x) => x.kind === "refund_and_cancel" && x.status === "pending").length, 1, "never executed");
  } finally { await b.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ 2. garde de marque
test("O2 (unitaire) : garde central — aucune mutation Stripe (void, stop, cancel, refund, switch, lien) sur un abonnement sans marque XVcache vérifiée ; passe pour un abonnement marqué", async () => {
  const dataDir = path.join(tmp, "o2-unit");
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"));
  const m = mockApi();
  const g = guardStripeServerApi(m.api, store);
  const base = { id: "act_x", at: "", kind: "stop_trial_charges", reason: "trial_card_added", priority: "urgent", owner: "o", due_before: "", status: "pending" } as unknown as OperatorAction;
  await assert.rejects(g.stopTrialInvoice("in_unmarked", "sub_unmarked", 0), (e) => e instanceof XvcacheMarkError);
  await assert.rejects(g.stopTrialCharges("sub_unmarked"), XvcacheMarkError);
  await assert.rejects(g.cancelTrialSubscription("sub_unmarked"), XvcacheMarkError);
  assert.equal(m.calls.length, 0, "nothing reached Stripe");
  const inner: string[] = [];
  const acts: StripeBillingActions = {
    async stopFutureCharges() { inner.push("stop"); }, async refundAndCancel() { inner.push("refund"); }, async endTrialWithoutCharge() { inner.push("end"); },
    async switchToEssentielWithConsent() { inner.push("switch"); }, async setLaunchPaymentLinkActive() { inner.push("link"); },
  };
  const ga = guardStripeBillingActions(acts, store);
  for (const f of [() => ga.stopFutureCharges({ ...base, subscription: "sub_unmarked" }), () => ga.refundAndCancel({ ...base, subscription: "sub_unmarked" }),
    () => ga.endTrialWithoutCharge({ ...base, subscription: "sub_unmarked" }), () => ga.switchToEssentielWithConsent({ ...base, subscription: "sub_unmarked" }),
    () => ga.setLaunchPaymentLinkActive({ ...base }, false)]) {
    await assert.rejects(f(), XvcacheMarkError);
  }
  assert.deepEqual(inner, []);
  // Marked by a signed webhook event carrying XVcache metadata → allowed.
  await store.applyBillingEvent({ id: "evt_mark_1", created: 1, kind: "subscription_status", subscription: "sub_marked", status: "trialing", xvcache_mark: true });
  await g.stopTrialCharges("sub_marked");
  await ga.refundAndCancel({ ...base, subscription: "sub_marked" });
  assert.deepEqual([m.calls.map((c) => c.op), inner], [["stopTrialCharges"], ["refund"]]);
  assert.equal(await store.xvcacheMarked("sub_marked"), true);
  assert.equal(await store.xvcacheMarked("sub_unmarked"), false);
});

test("O2 (réel, écart 9 de Mochi) : un abonnement connu du serveur mais SANS marque vérifiée (données d'une version antérieure, témoin) → la facture d'essai n'est PAS touchée : action humaine URGENTE + alerte « marque non vérifiée », aucun appel Stripe", async () => {
  const a = await setup("o2-real");
  try { await trial(a, "sub_o2_legacy"); } finally { await a.srv.close(); }
  // Simulate a store written before the marks existed.
  const file = path.join(a.dataDir, "subscriptions.json");
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  delete raw.xvcache_marks;
  await fs.writeFile(file, JSON.stringify(raw));
  const b = await setup("o2-real");
  try {
    // Real témoin draft invoice (metadata {recette, temoin}: no XVcache mark), re-addressed to that subscription.
    const inv = real("p3_temoin_invoice_created_draft", (e) => { e.data.object.id = "in_o2"; e.data.object.parent.subscription_details.subscription = "sub_o2_legacy"; });
    const r = await post(b.hook, inv);
    assert.equal(r.status, 200);
    assert.equal(b.m.calls.filter((c) => c.op !== "createCheckoutSession").length, 0, "no Stripe mutation");
    const v = (await actionsOf(b.store, "sub_o2_legacy")).find((x) => x.kind === "void_trial_invoice")!;
    assert.ok(v, "the human still has to look at it");
    assert.deepEqual([v.status, v.priority, v.needs_human, v.attempts], ["pending", "urgent", true, 1]);
    assert.ok(b.alerts.some((m) => /mark/i.test(m) && /not verified/i.test(m) && m.includes("sub_o2_legacy")), b.alerts.join("\n"));
  } finally { await b.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ 3. durabilité de l'arrêt
test("O3a : panne ENTRE finalize et void (processus mort) → la progression est sur disque ; au redémarrage, la réconciliation reprend au void (pas de 2e finalize) et finit la chaîne", async () => {
  const a = await setup("o3a");
  await trial(a, "sub_o3a");
  a.m.hangAfterSteps = 2;
  const pending = post(a.hook, draftInvoice("sub_o3a", "in_o3a")).catch(() => null);
  await until(async () => ((await actionsOf(a.store, "sub_o3a")).find((x) => x.kind === "void_trial_invoice")?.steps_done ?? 0) >= 2, "steps persisted");
  await a.srv.close();
  await pending;
  const b = await setup("o3a");
  try {
    assert.ok(b.startup.retried >= 1, JSON.stringify(b.startup));
    const calls = b.m.calls.filter((c) => c.op === "stopTrialInvoice");
    assert.deepEqual(calls.map((c) => c.args), [["in_o3a", "sub_o3a", 2]], "resumes at the void");
    const v = (await actionsOf(b.store, "sub_o3a")).find((x) => x.kind === "void_trial_invoice")!;
    assert.equal(v.status, "executed");
    // Stripe delivers invoice.created again later: nothing is re-run.
    await post(b.hook, draftInvoice("sub_o3a", "in_o3a"));
    assert.equal(b.m.calls.filter((c) => c.op === "stopTrialInvoice").length, 1);
  } finally { await b.srv.close(); }
});

test("O3b : panne AVANT invoice.created ; au redémarrage Stripe relivre en retard (facture encore brouillon) — carte sur l'ABONNEMENT (default_payment_method) et carte sur le CLIENT : arrêt exécuté, dans les deux ordres", async () => {
  const a = await setup("o3b");
  try { await trial(a, "sub_o3b_sub"); await trial(a, "sub_o3b_cus"); await trial(a, "sub_o3b_rev"); } finally { await a.srv.close(); }
  const b = await setup("o3b");
  try {
    // Card on the subscription: subscription.updated (late) then invoice.created (late).
    await post(b.hook, subUpdated("sub_o3b_sub", (o) => { o.status = "trialing"; o.default_payment_method = "pm_card_visa"; o.cancel_at_period_end = false; }));
    await post(b.hook, draftInvoice("sub_o3b_sub", "in_o3b_sub"));
    // Card on the customer only (subscription default_payment_method null): only invoice.created can catch it.
    await post(b.hook, subUpdated("sub_o3b_cus", (o) => { o.status = "trialing"; o.default_payment_method = null; o.cancel_at_period_end = false; }));
    await post(b.hook, draftInvoice("sub_o3b_cus", "in_o3b_cus"));
    // Reverse order (Stripe does not guarantee the order).
    await post(b.hook, draftInvoice("sub_o3b_rev", "in_o3b_rev"));
    await post(b.hook, subUpdated("sub_o3b_rev", (o) => { o.status = "trialing"; o.default_payment_method = "pm_card_visa"; o.cancel_at_period_end = false; }));
    for (const s of ["sub_o3b_sub", "sub_o3b_cus", "sub_o3b_rev"]) {
      const v = (await actionsOf(b.store, s)).find((x) => x.kind === "void_trial_invoice");
      assert.equal(v?.status, "executed", s);
    }
    assert.ok((await actionsOf(b.store, "sub_o3b_sub")).some((x) => x.kind === "stop_trial_charges" && x.status === "executed"));
    assert.equal(b.m.calls.filter((c) => c.op === "stopTrialInvoice").length, 3);
  } finally { await b.srv.close(); }
});

test("O3f : carte ajoutée sur le CLIENT (payment_method.attached / customer.updated) → stop_trial_charges dès la réception, sans attendre invoice.created ; relivrée en retard après un redémarrage : idem ; une carte d'un client inconnu est ignorée", async () => {
  const a = await setup("o3f");
  try { await trial(a, "sub_o3f"); } finally { await a.srv.close(); }
  const b = await setup("o3f");
  try {
    const customer = (await b.store.operatorActions(), JSON.parse(await fs.readFile(path.join(b.dataDir, "subscriptions.json"), "utf8")).stripe_subs.sub_o3f.customer) as string;
    assert.ok(customer);
    const pm = { id: "evt_o3f_pm_" + (++seq), object: "event", type: "payment_method.attached", livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { id: "pm_o3f", object: "payment_method", customer, type: "card" } } };
    const r = await post(b.hook, pm);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const s = (await actionsOf(b.store, "sub_o3f")).find((x) => x.kind === "stop_trial_charges");
    assert.equal(s?.status, "executed", JSON.stringify(await actionsOf(b.store, "sub_o3f")));
    assert.deepEqual(b.m.calls.filter((c) => c.op === "stopTrialCharges").map((c) => c.args[0]), ["sub_o3f"]);
    const cu = { id: "evt_o3f_cu_" + (++seq), object: "event", type: "customer.updated", livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { id: customer, object: "customer", invoice_settings: { default_payment_method: "pm_o3f" } } } };
    await post(b.hook, cu);
    assert.equal(b.m.calls.filter((c) => c.op === "stopTrialCharges").length, 1, "idempotent");
    const other = { ...pm, id: "evt_o3f_other_" + (++seq), data: { object: { id: "pm_x", object: "payment_method", customer: "cus_unknown_o3f", type: "card" } } };
    assert.equal((await post(b.hook, other)).status, 200);
    assert.equal(b.m.calls.filter((c) => c.op === "stopTrialCharges").length, 1);
  } finally { await b.srv.close(); }
});

test("O3c : serveur indisponible PENDANT TOUT le délai (≈ 60 min) → Stripe a finalisé et prélevé ; à la reprise : pas de conversion (accès d'essai terminé, aucune place), UNE action humaine refund_and_cancel URGENTE + alerte ; le void tardif refusé passe à un humain ; quel que soit l'ordre des événements", async () => {
  for (const order of ["created_first", "paid_first"] as const) {
    const name = `o3c-${order}`;
    const a = await setup(name, { launchSeatsMax: 5 });
    const sub = `sub_o3c_${order}`;
    let key = "";
    try { key = (await trial(a, sub, "launch")).key; } finally { await a.srv.close(); }
    const b = await setup(name, { launchSeatsMax: 5 });
    try {
      b.m.failures.push({ status: 400, step: 0, message: "This invoice is already paid" });
      const created = draftInvoice(sub, `in_${sub}`);
      const paid = chargedInvoice(sub, `in_${sub}`, 1900);
      paid.data.object.parent.subscription_details.metadata = { plan_id: "launch", xvcache_origin: "server" };
      const active = subUpdated(sub, (o) => { o.status = "active"; o.items.data[0].price = clone(P3.p3_f0_sub_created.data.object.items.data[0].price); o.items.data[0].plan && (o.items.data[0].plan = clone(P3.p3_f0_sub_created.data.object.items.data[0].plan)); });
      const evs = order === "created_first" ? [created, paid, active] : [active, paid, created];
      for (const e of evs) assert.equal((await post(b.hook, e)).status, 200);
      const acts = await actionsOf(b.store, sub);
      const refunds = acts.filter((x) => x.kind === "refund_and_cancel");
      assert.equal(refunds.length, 1, JSON.stringify(acts));
      assert.deepEqual([refunds[0].priority, refunds[0].status, refunds[0].reason], ["urgent", "pending", "trial_charged_without_conversion"]);
      const v = acts.find((x) => x.kind === "void_trial_invoice");
      if (v) assert.ok(v.status === "executed" || v.needs_human === true, JSON.stringify(v));
      assert.ok(b.alerts.some((m) => /refund_and_cancel/.test(m) && m.includes(sub)), b.alerts.join("\n"));
      const rec = await b.store.authenticate(key);
      assert.ok(rec, "the key still exists (existing proofs stay reachable)");
      assert.notEqual(rec!.status, "active", "no automatic conversion without consent");
      assert.notEqual(rec!.status, "trialing");
      assert.equal((await b.store.launchSeats()).held, 0, "never a launch seat");
      // Late redeliveries after the restart: idempotent.
      for (const e of evs) await post(b.hook, e);
      assert.equal((await actionsOf(b.store, sub)).filter((x) => x.kind === "refund_and_cancel").length, 1);
    } finally { await b.srv.close(); }
  }
});

test("O3d : réconciliation au démarrage — une action préventive en attente de nouvelle tentative (429 avant l'arrêt) est relancée au démarrage ; une action dont l'échéance est passée est signalée « overdue »", async () => {
  const clock = { t: Date.parse("2026-12-08T10:00:00Z") };
  const a = await setup("o3d", { clock });
  try {
    await trial(a, "sub_o3d");
    a.m.failures.push({ status: 429, step: 2, message: "Test clock advancement underway" });
    await post(a.hook, draftInvoice("sub_o3d", "in_o3d"));
  } finally { await a.srv.close(); }
  clock.t += 2 * 3600e3; // server down for 2 hours
  const b = await setup("o3d", { clock });
  try {
    assert.deepEqual(b.m.calls.filter((c) => c.op === "stopTrialInvoice").map((c) => c.args[2]), [2]);
    assert.ok(b.alerts.some((m) => /overdue/i.test(m) && m.includes("sub_o3d")), b.alerts.join("\n"));
  } finally { await b.srv.close(); }
});

test("O3e : la progression d'une chaîne d'arrêt est enregistrée étape par étape (runStripeSteps → onStepDone)", async () => {
  const seen: number[] = [];
  const sent: string[] = [];
  const reqs: StripeRequest[] = [0, 1, 2, 3].map((i) => ({ method: "POST", path: `/v1/x/${i}`, form: {} }));
  await runStripeSteps(async (r) => { sent.push(r.path); }, reqs, 1, async (n) => { seen.push(n); });
  assert.deepEqual([sent, seen], [["/v1/x/1", "/v1/x/2", "/v1/x/3"], [2, 3, 4]]);
});

// ------------------------------------------------------------------------------------------------ 4. /checkout/done
test("O4 : /checkout/done affiche l'état RÉEL connu du serveur (webhooks reçus) : en attente → payé ; essai ; échoué (expiré) ; refusé ; inconnu — jamais « succès » sur un simple retour, aucune donnée sensible, aucune lecture Stripe", async () => {
  const x = await setup("o4", { launchSeatsMax: 1 });
  try {
    const page = async (sid?: string) => {
      const r = await fetch(`${x.base}/checkout/done${sid ? `?session_id=${encodeURIComponent(sid)}` : ""}`);
      assert.equal(r.status, 200);
      assert.match(String(r.headers.get("content-type")), /text\/html/);
      const html = await r.text();
      assert.match(html, /<html lang="fr">/);
      assert.doesNotMatch(html.replaceAll("contact@xvcache.com", "").replace(/[A-Za-z0-9]\*\*\*@[a-z.]+/g, ""), /cs_test_|xvc_|xvp_|xvr_|@|sub_|cus_/, "nothing sensitive (only the public contact address and the masked payer address)");
      return html;
    };
    const has = (html: string, k: keyof typeof CHECKOUT_DONE_PAGES) => html.includes(CHECKOUT_DONE_PAGES[k].fr.title) && html.includes(CHECKOUT_DONE_PAGES[k].fr.body);
    // success_url carries the session id placeholder (Stripe substitutes it).
    const r = await upgrade(x.srv.url, "launch");
    assert.equal(r.ok, true);
    const s0 = x.m.sessions[0];
    assert.match(s0.p.success_url, /\/checkout\/done\?session_id=\{CHECKOUT_SESSION_ID\}$/);
    // Plain return, nothing received yet → pending (auto-refresh), never "paid".
    let html = await page(s0.s.id);
    assert.ok(has(html, "pending"), html);
    assert.ok(!has(html, "paid"));
    assert.match(html, /http-equiv="refresh"/);
    await post(x.hook, completed(x, 0, "sub_o4_paid"));
    html = await page(s0.s.id);
    assert.ok(has(html, "paid"), html);
    assert.doesNotMatch(html, /http-equiv="refresh"/);
    // Trial
    // A trial Checkout Session of an older version (before Julien 16h23): its return page still says « essai ».
    await trial(x, "sub_o4_trial");
    assert.ok(has(await page(x.m.sessions[1].s.id), "trial"));
    // Failed: session expired before payment.
    await upgrade(x.srv.url, "essentiel");
    await post(x.hook, real("p3_f1_expired_server_launch", (e) => { e.data.object.id = x.m.sessions[2].s.id; e.data.object.client_reference_id = x.m.sessions[2].p.client_reference_id; e.data.object.metadata = { ...x.m.sessions[2].p.metadata }; }));
    assert.ok(has(await page(x.m.sessions[2].s.id), "failed"));
    // Refused: money taken but the price check refused it (plan mismatch on a server session) → no key, refund by a human.
    await upgrade(x.srv.url, "essentiel");
    await post(x.hook, completed(x, 3, "sub_o4_refused", (o) => { o.metadata = { ...o.metadata, plan_id: "launch" }; }));
    assert.ok(has(await page(x.m.sessions[3].s.id), "refused"));
    // Unknown session id, or none at all → neutral page, not a success.
    for (const sid of ["cs_test_unknown_o4", undefined]) {
      const h = await page(sid);
      assert.ok(has(h, "unknown"), h);
      assert.ok(!has(h, "paid"));
    }
    assert.equal(x.m.calls.filter((c) => c.op !== "createCheckoutSession" && c.op !== "stopTrialCharges").length, 0, "no Stripe read (the only other call is the J+14 cancellation scheduled on the trial)");
    assert.equal(RESTRICTED_KEY_PERMISSIONS["Checkout Sessions"], "Write", "unchanged: no Checkout Session read added");
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ 5. Julien 15h54
test("O5 (Julien 15h54) : l'essai de 14 jours est autorisé même quand les 50 places sont prises ; il ne réserve AUCUNE place ; un texte clair (fr/en) dit dès l'inscription que le tarif de lancement n'est pas garanti ; à la conversion : 19 € si une place est libre, sinon 29 € avec accord explicite, sans accord aucun prélèvement", async () => {
  const x = await setup("o5", { launchSeatsMax: 1 });
  try {
    // Not full yet: the notice is already given at sign-up, and the trial holds no seat.
    const t0 = await upgrade(x.srv.url, "launch", { trial: true, email: "essai@example.invalid" });
    assert.equal(t0.ok, true, JSON.stringify(t0));
    assert.equal(t0.launch_price_notice_localized, LAUNCH_TRIAL_NOTICE_TEXTS.fr);
    assert.equal(t0.launch_price_guaranteed, false);
    assert.equal((await x.store.launchSeats()).held, 0);
    assert.equal(x.m.sessions.length, 0, "Julien 16h23: no Checkout for a trial (created by the API, no reservation)");
    await paidLaunch(x, "sub_o5_last"); // the only seat is now taken
    const before = x.m.sessions.length;
    const t = await upgrade(x.srv.url, "launch", { trial: true, email: "essai@example.invalid" });
    assert.equal(t.ok, true, `LAUNCH_SEATS_FULL no longer blocks a trial: ${JSON.stringify(t)}`);
    assert.notEqual(t.code, "LAUNCH_SEATS_FULL");
    assert.equal(t.trial, true);
    assert.equal(t.launch_seats_full_now, true);
    assert.equal(t.launch_price_notice_localized, LAUNCH_TRIAL_NOTICE_TEXTS.fr);
    assert.match(String(t.next_action), /not guaranteed/i);
    assert.equal(x.m.sessions.length, before, "no Checkout Session for a trial");
    const created = x.m.calls.filter((c) => c.op === "createTrialSubscription").map((c) => c.args[0] as TrialSubscriptionParams);
    assert.deepEqual(created.map((p) => p.plan_id), ["launch", "launch"]);
    const key = await reveal(x.store, x.deliveries[x.deliveries.length - 1]);
    const tEn = await upgrade(x.srv.url, "launch", { trial: true, lang: "en", email: "essai@example.invalid" });
    assert.equal(tEn.launch_price_notice_localized, LAUNCH_TRIAL_NOTICE_TEXTS.en);
    // Trial started: key in trial, still ONE seat held.
    assert.equal((await x.store.authenticate(key))!.status, "trialing");
    assert.equal((await x.store.launchSeats()).held, 1);
    // Conversion while full: 19 € impossible; 29 € only with explicit consent; nothing created without it.
    const sessionsBefore = x.m.sessions.length;
    const full = await tool(x.srv.url, "request_trial_conversion", { choice: "launch" }, key);
    assert.equal(full.code, "LAUNCH_SEATS_FULL");
    const noConsent = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel" }, key);
    assert.equal(noConsent.code, "CONSENT_REQUIRED");
    assert.equal(x.m.sessions.length, sessionsBefore, "no payment page without consent");
    const ok = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui, 29 € HT par mois", subscribe_now_confirmed: true, price_shown_eur_excl_vat: 29 }, key);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(x.m.sessions[x.m.sessions.length - 1].p.plan_id, "essentiel");
    // Essentiel trial: no launch notice.
    const ess = await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" });
    assert.equal(ess.ok, true);
    assert.equal(ess.launch_price_notice_localized, undefined);
  } finally { await x.srv.close(); }
});

// ------------------------------------------------------------------------------------------------ 6. e-mail
test("O6 : e-mail de clé non configuré → diagnostic clair au démarrage (variables manquantes, liens en file, clés sans lien, procédure) ; configuré → une ligne", async () => {
  const x = await setup("o6");
  try { await paidLaunch(x, "sub_o6"); } finally { await x.srv.close(); }
  const store = new SubscriptionStore(path.join(x.dataDir, "subscriptions.json"));
  const off = await keyEmailStartupDiagnostic(store, { configured: false, requested: true, missing: ["CLOUDFLARE_EMAIL_API_TOKEN"] });
  assert.equal(off.ok, false);
  const t = off.lines.join("\n");
  assert.match(t, /XVCACHE_KEY_EMAIL/);
  assert.match(t, /CLOUDFLARE_EMAIL_API_TOKEN/);
  assert.match(t, /1 .*queued/i);
  assert.match(t, /--reissue-key/);
  assert.match(t, /docs\/STRIPE-V1-PRODUCTION\.md/);
  assert.doesNotMatch(t, /xvc_|@/);
  const on = await keyEmailStartupDiagnostic(store, { configured: true, requested: true, missing: [] });
  assert.equal(on.ok, true);
  assert.equal(on.lines.length, 1);
});

// ------------------------------------------------------------------------------------------------ 8. provenance
test("O8 : chaque événement des fixtures porte sa provenance (parcours Checkout réel / abonnement API sur horloge / témoin) et le mode de complétion (réelle / synthétique / sans objet)", () => {
  const PARCOURS = new Set(["checkout_reel_lien", "checkout_reel_session_serveur", "abonnement_api_horloge", "session_serveur_horloge", "temoin_hors_xvcache"]);
  const COMPLETION = new Set(["reelle", "synthetique", "sans_objet"]);
  for (const [file, evs] of [["events.json", P2], ["events-phase3.json", P3]] as const) {
    for (const [k, e] of Object.entries(evs)) {
      const p = e._provenance;
      assert.ok(p && PARCOURS.has(p.parcours) && COMPLETION.has(p.completion), `${file} ${k}: ${JSON.stringify(p)}`);
      if (e.type === "checkout.session.completed") assert.equal(p.completion, "reelle", `${k}: the fixtures hold only real completions`);
    }
  }
  assert.equal(P3.p3_tc4_invoice_created_draft._provenance.completion, "synthetique");
  assert.equal(P3.p3_f0_checkout_server_launch._provenance.parcours, "checkout_reel_session_serveur");
});
