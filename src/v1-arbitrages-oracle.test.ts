/**
 * Arbitrages A–G de Julien (24/11/2026 14h02, relayés par Mochi) sur la réponse de l'Oracle (message 4ae28c4d) + points 1–4
 * de la recette phase 2 ter — tests écrits AVANT le code.
 * Aucun appel Stripe : StripeServerApi est SIMULÉ (aucune clé, ni live ni test). Événements : vrais objets du bac à sable
 * (fixtures masquées), ré-adressés aux sessions simulées ; checkout.session.expired / async_payment_failed sont DÉRIVÉS
 * du vrai objet session (type et champs documentés par Stripe).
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
import { signStripePayload, paymentLinkBilling, STRIPE_WEBHOOK_PATH, HANDLED_EVENTS } from "./stripe-webhook.js";
import { serverCheckoutBilling } from "./server-checkout.js";
import {
  checkoutSessionRequest, stopTrialInvoiceRequests, stopTrialChargesRequest, cancelTrialSubscriptionRequest, trialCustomerRequest, trialSubscriptionRequest,
  RESTRICTED_KEY_ENDPOINTS, RESTRICTED_KEY_PERMISSIONS, restrictedKeyAccepted, STRIPE_RESTRICTED_KEY_ENV,
  type StripeServerApi, type ServerCheckoutParams, type ServerCheckoutSession,
  type TrialSubscriptionParams, type TrialSubscriptionResult,
} from "./stripe-server-api.js";
import type { PriceTable } from "./stripe-price-table.js";
import {
  LAUNCH_SEAT_HOLD_DURING_CHECKOUT, LAUNCH_SEAT_HOLD_ON_TRIAL_CONVERSION, LAUNCH_CHECKOUT, SERVER_CHECKOUT_REQUIRED, TRIAL_WILL_END_POLICY,
  BILLING_ACTIONS_AUTOMATIC, KEY_REVOCATION_FREES_SEAT, TRIAL_PDF_ACCESS_DAYS, AI_CLIENT_WITHOUT_AUTH_TEXTS,
} from "./v1-rules.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = JSON.parse(readFileSync(path.join(ROOT, "test", "fixtures", "stripe-sandbox-2026-11-24", "events.json"), "utf8")).events as Record<string, any>;
// Oracle phase 3 (point 8): the local provenance tag is not part of what Stripe sends.
for (const e of Object.values(FIX)) delete e._provenance;
const SECRET = "whsec_local_fake_not_a_secret";
// Sandbox price ids given by Julien (14h02) — CONFIGURATION (price table), never hard-coded in src/.
const PRICE_ESS = "price_1UfGnFCz8d2UHOH9Z8NL4LxY";
const PRICE_LAUNCH = "price_1UfGnHCz8d2UHOH9ZH4Lo7Kz";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: PRICE_ESS, lookup_key: "recette-2026-11-24-essentiel-29", amount: 2900, currency: "eur", interval: "month" },
  { plan_id: "launch", price_id: PRICE_LAUNCH, lookup_key: "recette-2026-11-24-lancement-19", amount: 1900, currency: "eur", interval: "month" },
] };
const KEY_RE = /xvc_[A-Za-z0-9_-]{20,}/;

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-v1-oracle-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
function real(name: string, patch: (e: any) => void = () => {}): any {
  const e = clone(FIX[name]);
  assert.ok(e, `fixture ${name}`);
  e.id = `${e.id}_o${++seq}`;
  e.created = Math.floor(Date.now() / 1000) + seq;
  const o = e.data.object;
  if (o.object === "subscription" && o.trial_settings?.end_behavior) o.trial_settings.end_behavior.missing_payment_method = "cancel";
  if (e.type === "checkout.session.completed" && e.data?.object && e.data.object.consent == null) { e.data.object.consent = { promotions: null, terms_of_service: "accepted" }; e.data.object.consent_collection = { payment_method_reuse_agreement: null, promotions: "none", terms_of_service: "required" }; } // lot CGV 29/11 : les sessions exigent l'acceptation des CGV (consent_collection) ; un test peut la retirer via patch
  patch(e);
  return e;
}
const withSub = (name: string, sub: string, patch: (o: any, e: any) => void = () => {}) => real(name, (e) => {
  const o = e.data.object;
  if (o.object === "subscription") o.id = sub;
  else if (o.parent?.subscription_details) o.parent.subscription_details.subscription = sub;
  patch(o, e);
});

/** Mocked StripeServerApi: records every call; sessions get ids cs_test_srv_N. */
function mockApi() {
  let n = 0;
  const m = {
    fail: false,
    calls: [] as { op: string; args: unknown[] }[],
    sessions: [] as { p: ServerCheckoutParams; s: ServerCheckoutSession }[],
    async createCheckoutSession(p: ServerCheckoutParams) {
      m.calls.push({ op: "createCheckoutSession", args: [p] });
      if (m.fail) throw new Error("Stripe unreachable (mock)");
      await new Promise((r) => setTimeout(r, 5));
      const s = { id: `cs_test_srv_${++n}_${seq}`, url: `https://checkout.stripe.com/c/pay/cs_test_srv_${n}`, expires_at: p.expires_at };
      m.sessions.push({ p, s });
      return s;
    },
    async stopTrialInvoice(invoice: string, subscription: string) { m.calls.push({ op: "stopTrialInvoice", args: [invoice, subscription] }); },
    async createTrialSubscription(p: TrialSubscriptionParams): Promise<TrialSubscriptionResult> {
      m.calls.push({ op: "createTrialSubscription", args: [p] });
      return { customer: `cus_mock_${p.idempotency_key.slice(-6)}`, subscription: (m as { nextSub?: string }).nextSub || `sub_mock_${p.idempotency_key.slice(-6)}`, status: "trialing", cancel_at_period_end: true, trial_end: Math.floor(Date.now() / 1000) + 14 * 86400 };
    },
    async stopTrialCharges(subscription: string) { m.calls.push({ op: "stopTrialCharges", args: [subscription] }); },
    async cancelTrialSubscription(subscription: string) { m.calls.push({ op: "cancelTrialSubscription", args: [subscription] }); },
  };
  const api: StripeServerApi = m;
  return Object.assign(m, { api });
}
type Mock = ReturnType<typeof mockApi>;

/** checkout.session.completed for a session the (mock) server created, from the real session shapes. */
function completed(m: Mock, i: number, sub: string, o: { customer?: string } = {}) {
  const { p, s } = m.sessions[i];
  return real(p.trial ? "trial_nocard_checkout" : "trial_card_checkout", (e) => {
    const x = e.data.object;
    x.id = s.id; x.client_reference_id = p.client_reference_id; x.subscription = sub; x.metadata = { ...p.metadata };
    x.customer = o.customer ?? p.customer ?? x.customer;
    if (p.trial) { x.amount_subtotal = 0; x.amount_total = 0; x.payment_method_collection = "if_required"; }
    else { const amt = p.plan_id === "launch" ? 1900 : 2900; x.amount_subtotal = amt; x.amount_total = amt; x.payment_status = "paid"; x.invoice = `in_fixture_${seq}`; }
  });
}
/** Derived from the real session object: Stripe sends checkout.session.expired when expires_at passed without payment. */
function expired(m: Mock, i: number, type = "checkout.session.expired") {
  const { p, s } = m.sessions[i];
  return real("trial_card_checkout", (e) => {
    e.type = type; const x = e.data.object;
    x.id = s.id; x.client_reference_id = p.client_reference_id; x.subscription = null; x.metadata = { ...p.metadata };
    x.status = type === "checkout.session.expired" ? "expired" : "complete"; x.payment_status = "unpaid"; x.amount_total = 1900;
  });
}
function invoiceCreatedDraft(sub: string, inv = `in_draft_${seq}`) {
  return withSub("trial_card_invoice_paid_1900", sub, (o, e) => { e.type = "invoice.created"; o.id = inv; o.status = "draft"; o.amount_paid = 0; o.amount_due = 1900; o.billing_reason = "subscription_cycle"; });
}

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}

type SetupOpts = { launchSeatsMax?: number; api?: Mock | null; now?: () => Date; trialRatePerHour?: number };
async function setup(name: string, o: SetupOpts = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), o.now, {
    launchSeatsMax: o.launchSeatsMax, keyDeliveryTtlMs: 24 * 3600e3, ...(o.trialRatePerHour ? { trialSessionsPerHour: o.trialRatePerHour } : {}),
  });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const alerts: string[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = { deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => {} } as any;
  const m = o.api === undefined ? mockApi() : o.api;
  const billing = m ? serverCheckoutBilling({ api: m.api, store, priceTable: TABLE, publicBaseUrl: "https://mcp.example.invalid" }) : paymentLinkBilling("https://buy.stripe.com/test_localfake");
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing, stripeWebhookSecret: SECRET, billingTestMode: true, trialLive: true,
    stripePriceTable: TABLE, onOperatorAlert: (msg) => alerts.push(msg), keyDelivery, ...(m ? { stripeServerApi: m.api } : {}),
  });
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), alerts, deliveries, dataDir, m: m as Mock };
}
type ToolOut = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => (r as ToolOut).content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string): Promise<Record<string, any>> {
  const c = new Client({ name: "oracle", version: "0" });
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
/**
 * A trial created through a Checkout Session BEFORE Julien 16h23 (data of an older version: since then trials are created by
 * the API with their cancellation scheduled at once). Server session registered as the old code did; completion SYNTHETIC.
 */
/** Registers a trial Checkout Session as the code before Julien 16h23 did (older data). */
async function legacyTrialSession(x: Awaited<ReturnType<typeof setup>>, plan_id = "launch") {
  const pc = await x.store.createPairingIfAvailable({ plan_id, lang: "fr", consent: { quote: "Oui, je souscris", at: new Date().toISOString() }, trial: true });
  assert.ok("pairing_code" in pc, JSON.stringify(pc));
  const price_id = plan_id === "launch" ? PRICE_LAUNCH : PRICE_ESS;
  const s = { id: `cs_test_legacy_${x.m.sessions.length}_${Date.now()}`, url: "https://checkout.stripe.com/c/pay/cs_test_legacy", expires_at: Math.floor(Date.now() / 1000) + 1800 };
  const p = { plan_id, price_id, client_reference_id: checkoutRef(pc.pairing_code), expires_at: s.expires_at, trial: true,
    metadata: { plan_id, price_id, xvcache_origin: "server" }, success_url: "https://a.invalid/s", cancel_url: "https://a.invalid/c" } as ServerCheckoutParams;
  await x.store.registerServerSession({ session_id: s.id, expires_at: new Date(s.expires_at * 1000).toISOString(), plan_id, trial: true, purpose: "trial", pairing_code: pc.pairing_code });
  x.m.sessions.push({ p, s });
  return { pairing_code: pc.pairing_code };
}
async function startTrial(x: Awaited<ReturnType<typeof setup>>, sub: string, plan_id = "launch") {
  const pc = await legacyTrialSession(x, plan_id);
  assert.equal((await post(x.hook, completed(x.m, x.m.sessions.length - 1, sub))).json.ok, true);
  return { pairing: pc.pairing_code, key: await reveal(x.store, x.deliveries[x.deliveries.length - 1]), customer: FIX.trial_nocard_checkout.data.object.customer as string };
}

// ============================================================ (a) réservation courte et atomique + session serveur
test("(a) server Checkout Session: card only, expires in 30 min (Stripe min), tied to the pairing, price from the table; reservation counted at once", async () => {
  assert.equal(LAUNCH_SEAT_HOLD_DURING_CHECKOUT, true);
  assert.equal(LAUNCH_CHECKOUT.expiresMinutes, 30);
  const x = await setup("a-session", { launchSeatsMax: 2 });
  try {
    const t0 = Math.floor(Date.now() / 1000);
    const r = await upgrade(x.srv.url, "launch");
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.checkout_url, /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_srv_/);
    const { p } = x.m.sessions[0];
    assert.equal(p.price_id, PRICE_LAUNCH);
    assert.ok(p.expires_at >= t0 + 30 * 60 && p.expires_at <= t0 + 31 * 60, "30 minutes");
    assert.ok(p.metadata.reservation_id);
    const form = checkoutSessionRequest(p).form;
    assert.equal(form["allowed_payment_method_types[0]"], "card");
    assert.equal(form["allowed_payment_method_types[1]"], undefined);
    assert.equal(form["payment_method_types[0]"], undefined);
    assert.equal(form.mode, "subscription");
    assert.equal(form["subscription_data[metadata][reservation_id]"], p.metadata.reservation_id);
    assert.deepEqual(await x.store.launchSeats(), { max: 2, held: 0, reserved: 1, available: 1, overflow: 0 });
    assert.doesNotMatch(JSON.stringify(x.m.calls), KEY_RE);
  } finally { await x.srv.close(); }
});

test("(a) concurrency on the LAST seat: 10 simultaneous request_upgrade → exactly ONE server session, 9 LAUNCH_SEATS_FULL", async () => {
  const x = await setup("a-race", { launchSeatsMax: 1 });
  try {
    const rs = await Promise.all(Array.from({ length: 10 }, () => upgrade(x.srv.url, "launch")));
    assert.equal(rs.filter((r) => r.ok === true).length, 1, JSON.stringify(rs.map((r) => r.code ?? "ok")));
    assert.equal(rs.filter((r) => r.code === "LAUNCH_SEATS_FULL").length, 9);
    assert.equal(x.m.sessions.length, 1);
  } finally { await x.srv.close(); }
});

test("(a) never released blindly: past expires_at the seat stays reserved until Stripe confirms checkout.session.expired; replay and late events are idempotent", async () => {
  let now = Date.now();
  const x = await setup("a-expiry", { launchSeatsMax: 1, now: () => new Date(now) });
  try {
    assert.equal((await upgrade(x.srv.url, "launch")).ok, true);
    now += 3 * 3600e3; // 3 h later, no Stripe event yet
    assert.equal((await upgrade(x.srv.url, "launch")).code, "LAUNCH_SEATS_FULL", "not released at expiry time");
    const ev = expired(x.m, 0);
    assert.equal((await post(x.hook, ev)).json.ok, true);
    assert.equal((await x.store.launchSeats()).available, 1, "released on the confirmed terminal state");
    assert.equal((await post(x.hook, ev)).json.duplicate, true, "same event replayed");
    const again = await upgrade(x.srv.url, "launch");
    assert.equal(again.ok, true, "seat offered again");
    // A late duplicate expired event (new id) for the OLD session does not release the NEW reservation.
    await post(x.hook, expired(x.m, 0));
    assert.equal((await x.store.launchSeats()).reserved, 1);
  } finally { await x.srv.close(); }
});

test("(a) completion turns the reservation into the seat (no double count); a delayed 'expired' after completion is ignored; a duplicated completion takes no 2nd seat", async () => {
  const x = await setup("a-complete", { launchSeatsMax: 2 });
  try {
    const r = await upgrade(x.srv.url, "launch");
    assert.equal((await post(x.hook, completed(x.m, 0, "sub_a_1"))).json.ok, true);
    assert.deepEqual(await x.store.launchSeats(), { max: 2, held: 1, reserved: 0, available: 1, overflow: 0 });
    assert.equal(x.deliveries.length, 1);
    await post(x.hook, completed(x.m, 0, "sub_a_1")); // Stripe re-sends with a new event id
    await post(x.hook, expired(x.m, 0)); // delayed / out of order
    assert.deepEqual(await x.store.launchSeats(), { max: 2, held: 1, reserved: 0, available: 1, overflow: 0 });
    assert.equal(x.deliveries.length, 1, "one key only");
    const s = await tool(x.srv.url, "get_subscription", { pairing_code: r.pairing_code });
    assert.equal(s.status, "active");
    assert.equal(s.api_key ?? null, null);
  } finally { await x.srv.close(); }
});

test("(a) abandon / failure: async_payment_failed releases; session creation failure releases (no session exists); a completion arriving after the release takes the seat only if one is free, else human refund_and_cancel", async () => {
  const x = await setup("a-fail", { launchSeatsMax: 1 });
  try {
    await upgrade(x.srv.url, "launch");
    assert.equal((await post(x.hook, expired(x.m, 0, "checkout.session.async_payment_failed"))).json.ok, true);
    assert.equal((await x.store.launchSeats()).available, 1);
    x.m.fail = true;
    const down = await upgrade(x.srv.url, "launch");
    assert.equal(down.code, "BILLING_UNAVAILABLE");
    assert.equal((await x.store.launchSeats()).available, 1, "no session → reservation released");
    x.m.fail = false;
    assert.equal((await upgrade(x.srv.url, "launch")).ok, true); // session #2 (index 1) holds the last seat
    // Session #0 (released) completes late: no seat left → no key, URGENT human refund_and_cancel, never automatic.
    const late = await post(x.hook, completed(x.m, 0, "sub_late"));
    assert.equal(late.json.rejected, true, JSON.stringify(late.json));
    const acts = (await x.store.operatorActions()).filter((a) => a.subscription === "sub_late");
    assert.equal(acts.length, 1);
    assert.equal(acts[0].kind, "refund_and_cancel");
    assert.equal(acts[0].status, "pending");
    assert.equal(x.m.calls.filter((c) => c.op !== "createCheckoutSession").length, 0, "no automatic refund");
  } finally { await x.srv.close(); }
});

// ============================================================ (b) contournements neutralisés
test("(b)(point 3) historic Payment Link / unknown reference: no key; money → human refund_and_cancel (never automatic); trial → cancelled before any charge", async () => {
  assert.equal(SERVER_CHECKOUT_REQUIRED, true);
  assert.equal(BILLING_ACTIONS_AUTOMATIC, false);
  const x = await setup("b-bypass", { launchSeatsMax: 3 });
  try {
    const paid = await post(x.hook, real("trial_card_checkout", (e) => { const o = e.data.object; o.client_reference_id = "xvr_unknown_ref"; o.subscription = "sub_bypass_paid"; o.amount_subtotal = 1900; o.amount_total = 1900; }));
    assert.equal(paid.json.rejected, true, JSON.stringify(paid.json));
    assert.equal(paid.json.reason, "not_server_session");
    const trial = await post(x.hook, real("trial_nocard_checkout", (e) => { const o = e.data.object; o.client_reference_id = null; o.subscription = "sub_bypass_trial"; }));
    assert.equal(trial.json.reason, "not_server_session");
    assert.equal(x.deliveries.length, 0, "no key on an unknown checkout");
    const acts = await x.store.operatorActions();
    const refund = acts.find((a) => a.subscription === "sub_bypass_paid")!;
    assert.equal(refund.kind, "refund_and_cancel");
    assert.equal(refund.status, "pending");
    const cancel = acts.find((a) => a.subscription === "sub_bypass_trial")!;
    assert.equal(cancel.kind, "cancel_trial_subscription");
    assert.equal(cancel.status, "executed", "preventive: no money moved");
    assert.deepEqual(x.m.calls.filter((c) => c.op !== "createCheckoutSession").map((c) => c.op), ["cancelTrialSubscription"]);
    assert.ok(x.alerts.some((a) => /refund_and_cancel/.test(a)));
    assert.equal((await x.store.launchSeats()).held, 0);
  } finally { await x.srv.close(); }
});

test("(b) launch is never sold through a reusable public link: with a Payment Link billing, request_upgrade(launch) is refused", async () => {
  const x = await setup("b-no-link", { api: null });
  try {
    const r = await upgrade(x.srv.url, "launch");
    assert.equal(r.code, "BILLING_UNAVAILABLE", JSON.stringify(r));
  } finally { await x.srv.close(); }
});

test("(b) J-3 is information only; the real click (request_trial_conversion) checks + reserves like (a) through a server session tied to the trial's customer; the old trial is cancelled without charge", async () => {
  assert.equal(TRIAL_WILL_END_POLICY, "information_only");
  assert.equal(LAUNCH_SEAT_HOLD_ON_TRIAL_CONVERSION, false);
  const x = await setup("b-conversion", { launchSeatsMax: 1 });
  try {
    const t = await startTrial(x, "sub_trial_b1");
    assert.equal((await x.store.launchSeats()).reserved, 0, "a trial reserves nothing");
    const j3 = await post(x.hook, withSub("trial_card_sub_created", "sub_trial_b1", (o, e) => { e.type = "customer.subscription.trial_will_end"; o.status = "trialing"; o.trial_end = Math.floor(Date.now() / 1000) + 3 * 86400; }));
    assert.equal(j3.json.ok, true);
    assert.equal((await x.store.operatorActions()).filter((z) => z.reason !== "trial_cancel_not_scheduled").length, 0, "J-3: no action (the J+14 cancellation scheduled at creation is not a J-3 action)");
    assert.equal((await x.store.launchSeats()).reserved, 0, "J-3: no reservation");
    const c = await tool(x.srv.url, "request_trial_conversion", { subscribe_now_confirmed: true, price_shown_eur_excl_vat: 19 }, t.key);
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.match(c.checkout_url, /cs_test_srv_/);
    assert.equal(c.payment_method_url ?? null, null, "no fixed portal");
    const i = x.m.sessions.length - 1;
    assert.equal(x.m.sessions[i].p.customer, t.customer, "tied to the trial's customer");
    assert.equal(x.m.sessions[i].p.price_id, PRICE_LAUNCH);
    assert.equal(x.m.sessions[i].p.trial ?? false, false);
    assert.equal((await x.store.launchSeats()).reserved, 1);
    assert.equal((await post(x.hook, completed(x.m, i, "sub_paid_b1"))).json.ok, true);
    assert.deepEqual(await x.store.launchSeats(), { max: 1, held: 1, reserved: 0, available: 0, overflow: 0 });
    assert.ok(x.m.calls.some((k) => k.op === "cancelTrialSubscription" && k.args[0] === "sub_trial_b1"), "old trial cancelled, no invoice");
    const s = await tool(x.srv.url, "get_subscription", {}, t.key);
    assert.equal(s.status, "active", "same key, now paid");
    assert.equal(x.deliveries.length, 1, "no new key");
  } finally { await x.srv.close(); }
});

test("(b) conversion when full: LAUNCH_SEATS_FULL, Essentiel €29 only with explicit consent (server session on the Essentiel price); no answer → nothing created, the trial ends without charge", async () => {
  const x = await setup("b-full", { launchSeatsMax: 1 });
  try {
    const t = await startTrial(x, "sub_trial_b2");
    await upgrade(x.srv.url, "launch"); // someone else reserves the last seat
    const full = await tool(x.srv.url, "request_trial_conversion", {}, t.key);
    assert.equal(full.code, "LAUNCH_SEATS_FULL");
    assert.match(String(full.next_action), /€29/);
    assert.match(String(full.next_action), /no charge/i);
    const n = x.m.sessions.length;
    assert.equal((await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel" }, t.key)).code, "CONSENT_REQUIRED");
    assert.equal(x.m.sessions.length, n, "nothing created without consent");
    const yes = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui, 29 € HT par mois", subscribe_now_confirmed: true, price_shown_eur_excl_vat: 29 }, t.key);
    assert.equal(yes.ok, true, JSON.stringify(yes));
    assert.equal(x.m.sessions[n].p.price_id, PRICE_ESS);
    assert.equal(x.m.sessions[n].p.metadata.consent_essentiel, "1");
    assert.equal((await x.store.launchSeats()).reserved, 1, "Essentiel takes no launch seat");
  } finally { await x.srv.close(); }
});

// ============================================================ (c) clé restreinte : conception seulement
test("(c) restricted key design: every request the server could send is in the documented list; minimal permissions; no refund; only rk_ keys accepted; no key anywhere in src/", async () => {
  assert.equal(STRIPE_RESTRICTED_KEY_ENV, "XVCACHE_STRIPE_RESTRICTED_KEY");
  const p: ServerCheckoutParams = { plan_id: "launch", price_id: "price_x", client_reference_id: "xvr_x", expires_at: 1, metadata: { a: "b" }, success_url: "https://s", cancel_url: "https://c" };
  const tp = { plan_id: "essentiel", price_id: "price_x", email: "a@b.invalid", idempotency_key: "k", trial_ref: "xvr_x", lang: "fr" };
  const reqs = [checkoutSessionRequest(p), checkoutSessionRequest({ ...p, trial: true }), ...stopTrialInvoiceRequests("in_1", "sub_1"), stopTrialChargesRequest("sub_1"), cancelTrialSubscriptionRequest("sub_1"),
    trialCustomerRequest(tp), trialSubscriptionRequest(tp, "cus_1")];
  const norm = (s: string) => s.replace(/\/(in|sub)_1(?=\/|$)/, "/:id");
  for (const r of reqs) assert.ok(RESTRICTED_KEY_ENDPOINTS.some((e) => e.method === r.method && e.path === norm(r.path)), `${r.method} ${r.path}`);
  // Julien 16h23: + POST /v1/customers and POST /v1/subscriptions (trial created by the API with its cancellation).
  assert.equal(RESTRICTED_KEY_ENDPOINTS.length, 8);
  assert.ok(!RESTRICTED_KEY_ENDPOINTS.some((e) => /refund|payment_links|billing_portal|prices/.test(e.path)));
  assert.deepEqual(RESTRICTED_KEY_ENDPOINTS.filter((e) => /customers/.test(e.path)).map((e) => `${e.method} ${e.path}`), ["POST /v1/customers"]);
  assert.deepEqual(Object.entries(RESTRICTED_KEY_PERMISSIONS).filter(([, v]) => v !== "None").map(([k]) => k).sort(), ["Checkout Sessions", "Customers", "Invoices", "Subscriptions"]);
  assert.deepEqual(restrictedKeyAccepted("sk_test_abcdef"), { ok: false, reason: "not_restricted" });
  assert.deepEqual(restrictedKeyAccepted(undefined), { ok: false, reason: "missing" });
  assert.equal(restrictedKeyAccepted("rk_test_FAKEFAKE").ok, true);
  for (const f of await fs.readdir(path.join(ROOT, "src"))) {
    if (f.endsWith(".test.ts")) continue;
    const src = await fs.readFile(path.join(ROOT, "src", f), "utf8");
    assert.doesNotMatch(src, /\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/, `no Stripe key in ${f}`);
    assert.doesNotMatch(src, /price_1UfGn/, `sandbox price ids are configuration, not code (${f})`);
  }
});

// ============================================================ (d) parcours Essentiel distinct + prix vérifiés
test("(d) Essentiel €29 has its own path and price (from the table); amount / currency / interval of the Stripe price are checked server-side", async () => {
  const x = await setup("d-prices", { launchSeatsMax: 1 });
  try {
    const r = await upgrade(x.srv.url, "essentiel");
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(x.m.sessions[0].p.price_id, PRICE_ESS);
    assert.equal(x.m.sessions[0].p.metadata.reservation_id, undefined, "no launch seat involved");
    assert.equal((await x.store.launchSeats()).reserved, 0);
    // A Stripe price whose terms drifted (yearly, or another amount) is refused and changes nothing.
    for (const [label, patch] of [["interval", (o: any) => { o.items.data[0].price.recurring.interval = "year"; }], ["amount", (o: any) => { o.items.data[0].price.unit_amount = 2500; }]] as const) {
      const bad = await post(x.hook, withSub("h4_sub_created", `sub_terms_${label}`, (o) => { o.items.data[0].price.id = PRICE_ESS; o.items.data[0].price.unit_amount ??= 2900; if (label === "interval") o.items.data[0].price.unit_amount = 2900; patch(o); }));
      assert.equal(bad.json.rejected, true, label + " " + JSON.stringify(bad.json));
      assert.equal(bad.json.reason, "price_terms_mismatch");
    }
    assert.ok(x.alerts.some((a) => /price_terms_mismatch/.test(a)));
  } finally { await x.srv.close(); }
});

// ============================================================ (e) essai sans carte : aucun débit automatique
test("(e) normal path: the trial session collects NO card and ends by cancellation; the trial ends without any invoice and its open actions close by themselves (point 4)", async () => {
  const x = await setup("e-normal");
  try {
    const t = await startTrial(x, "sub_trial_e1");
    const f = checkoutSessionRequest(x.m.sessions[0].p).form;
    assert.equal(f.payment_method_collection, "if_required");
    assert.equal(f["subscription_data[trial_period_days]"], "14");
    assert.equal(f["subscription_data[trial_settings][end_behavior][missing_payment_method]"], "cancel");
    assert.ok(t.key);
    // Stripe cancels at the end (no payment method).
    const end = await post(x.hook, withSub("l1_sub_deleted", "sub_trial_e1"));
    assert.equal(end.json.ok, true);
    const s = await tool(x.srv.url, "get_subscription", {}, t.key);
    assert.equal(s.status, "canceled");
    assert.equal((await x.store.operatorActions()).filter((a) => a.status === "pending").length, 0);
  } finally { await x.srv.close(); }
});

test("(e) direct access (card added through a portal): stop renewal at once, then the draft J+14 invoice is stopped (auto_advance off, void, cancel) via the mocked API + alert; without API → URGENT human action; if money still arrives → human refund_and_cancel, no seat", async () => {
  const x = await setup("e-portal", { launchSeatsMax: 3 });
  try {
    await startTrial(x, "sub_trial_e2");
    await post(x.hook, withSub("trial_card_sub_created", "sub_trial_e2", (o, e) => { e.type = "customer.subscription.updated"; o.status = "trialing"; o.default_payment_method = "pm_fixture_portal"; }));
    assert.ok(x.m.calls.some((c) => c.op === "stopTrialCharges" && c.args[0] === "sub_trial_e2"));
    const inv = await post(x.hook, invoiceCreatedDraft("sub_trial_e2", "in_draft_e2"));
    assert.equal(inv.json.ok, true);
    assert.ok(x.m.calls.some((c) => c.op === "stopTrialInvoice" && c.args[0] === "in_draft_e2" && c.args[1] === "sub_trial_e2"));
    assert.ok(x.alerts.some((a) => /void_trial_invoice/.test(a)));
    const paid = await post(x.hook, withSub("trial_card_invoice_paid_1900", "sub_trial_e2"));
    assert.equal(paid.json.ok, true);
    assert.equal((await x.store.launchSeats()).held, 0, "an unconsented charge never takes a seat");
    const refund = (await x.store.operatorActions()).find((a) => a.subscription === "sub_trial_e2" && a.kind === "refund_and_cancel");
    assert.ok(refund && refund.status === "pending" && refund.priority === "urgent");
  } finally { await x.srv.close(); }
});

test("(e) without any StripeServerApi, the draft invoice of a trial becomes an URGENT human action due within 1 h, with an alert", async () => {
  const x = await setup("e-human", { api: null });
  try {
    await post(x.hook, withSub("trial_card_sub_created", "sub_trial_h"));
    await post(x.hook, invoiceCreatedDraft("sub_trial_h", "in_draft_h"));
    const a = (await x.store.operatorActions()).find((z) => z.kind === "void_trial_invoice")!;
    assert.ok(a, "action queued");
    assert.equal(a.priority, "urgent");
    assert.equal(a.status, "pending");
    assert.ok(Date.parse(a.due_before) - Date.now() <= 3600e3 + 5000);
    assert.ok(x.alerts.some((m) => /void_trial_invoice/.test(m)));
  } finally { await x.srv.close(); }
});

// ============================================================ (f) clé : e-mail seulement, jamais dans une URL
test("(f) api_key stays null; a key in a URL is refused (400 KEY_IN_URL, not used); clear message for AI clients without Authorization header", async () => {
  const x = await setup("f-key");
  try {
    const t = await startTrial(x, "sub_trial_f");
    const s = await tool(x.srv.url, "get_subscription", { pairing_code: t.pairing });
    assert.equal(s.api_key, null);
    const r = await fetch(`${x.srv.url}?api_key=${encodeURIComponent(t.key)}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(r.status, 400);
    const body = await r.json() as Record<string, any>;
    assert.equal(body.error, "KEY_IN_URL");
    assert.doesNotMatch(JSON.stringify(body), KEY_RE);
    const pr = await tool(x.srv.url, "get_usage", {});
    assert.equal(pr.code, "PAYMENT_REQUIRED");
    assert.match(String(pr.next_action), /Authorization/);
    assert.match(String(pr.next_action), /not supported|never in a URL/i);
    assert.match(AI_CLIENT_WITHOUT_AUTH_TEXTS.fr, /pas d'OAuth/);
  } finally { await x.srv.close(); }
});

// ============================================================ (g) Q2, Q5, Q6, Q7
test("(g) Q2: a trial that ends without conversion keeps PDF download 90 days (no new proofs); a paid subscription 365 days", async () => {
  const x = await setup("g-q2", { launchSeatsMax: 3 });
  try {
    const t = await startTrial(x, "sub_trial_g2");
    const del = withSub("l1_sub_deleted", "sub_trial_g2");
    await post(x.hook, del);
    const s = await tool(x.srv.url, "get_subscription", {}, t.key);
    const days = (Date.parse(s.pdf_access_until) - del.created * 1000) / 86400e3;
    assert.ok(Math.abs(days - TRIAL_PDF_ACCESS_DAYS) < 1.01, `trial: ${days}`);
    const cert = await tool(x.srv.url, "certify_hash", { items: [{ sha256: "a".repeat(64) }] }, t.key);
    assert.ok(cert.code, "no new proof after the trial");
    const r = await upgrade(x.srv.url, "launch");
    await post(x.hook, completed(x.m, x.m.sessions.length - 1, "sub_paid_g2"));
    const key2 = await reveal(x.store, x.deliveries[x.deliveries.length - 1]);
    const del2 = withSub("l1_sub_deleted", "sub_paid_g2");
    await post(x.hook, del2);
    const s2 = await tool(x.srv.url, "get_subscription", {}, key2);
    const d2 = (Date.parse(s2.pdf_access_until) - del2.created * 1000) / 86400e3;
    assert.ok(Math.abs(d2 - 365) < 1.01, `paid: ${d2}`);
    assert.ok(r.ok);
  } finally { await x.srv.close(); }
});

test("(g) Q5: past_due keeps the seat until the effective end, with a follow-up action + alert; Q6: revoking a key keeps the seat, the operator re-issues a key by secure link", async () => {
  assert.equal(KEY_REVOCATION_FREES_SEAT, false);
  const x = await setup("g-q5-q6", { launchSeatsMax: 2 });
  try {
    await upgrade(x.srv.url, "launch");
    await post(x.hook, completed(x.m, 0, "sub_g5"));
    const key = await reveal(x.store, x.deliveries[0]);
    await post(x.hook, withSub("h4_invoice_failed", "sub_g5"));
    await post(x.hook, withSub("h4_sub_past_due", "sub_g5"));
    assert.equal((await x.store.launchSeats()).held, 1, "past_due keeps the seat");
    const f = (await x.store.operatorActions()).find((a) => a.kind === "past_due_follow_up" && a.subscription === "sub_g5");
    assert.ok(f && f.status === "pending");
    assert.ok(x.alerts.some((m) => /past_due_follow_up/.test(m)));
    // Q6
    await post(x.hook, withSub("h4_sub_active_after_payment", "sub_g5"));
    const re = await x.store.reissueKey(key);
    assert.equal(re.ok, true, JSON.stringify(re));
    assert.equal((await x.store.launchSeats()).held, 1, "re-issue keeps the seat");
    assert.equal(await x.store.authenticate(key), null, "old key no longer works");
    const d = (re as any).delivery as PendingKeyDelivery;
    const key2 = await reveal(x.store, d);
    assert.ok((await x.store.authenticate(key2)));
    const rv = await x.store.revokeKey(key2, "test");
    assert.equal(rv.ok, true);
    assert.equal((await x.store.launchSeats()).held, 1, "revoking never frees the seat");
  } finally { await x.srv.close(); }
});

test("(g) Q7: self-service trial with rate limit (RATE_LIMITED); the key email can be resumed (resend_key_link)", async () => {
  const x = await setup("g-q7", { trialRatePerHour: 2 });
  try {
    assert.equal((await upgrade(x.srv.url, "launch", { trial: true, email: "essai@example.invalid" })).ok, true);
    assert.equal((await upgrade(x.srv.url, "essentiel", { trial: true, email: "essai@example.invalid" })).ok, true);
    const third = await upgrade(x.srv.url, "launch", { trial: true, email: "essai@example.invalid" });
    assert.equal(third.code, "RATE_LIMITED", JSON.stringify(third));
    const created = x.m.calls.filter((c) => c.op === "createTrialSubscription");
    assert.equal(created.length, 2, "Julien 16h23: trials created by the API; the third one never reaches Stripe");
    assert.equal(x.m.sessions.length, 0);
    assert.doesNotMatch(JSON.stringify(created.map((c) => c.args[0])), /xvp_/, "the pairing code itself never goes to Stripe");
  } finally { await x.srv.close(); }
});

// ============================================================ points de recette 1–4 (phase 2 ter)
test("point 1: the webhook handles trial_will_end, invoice.created and the checkout terminal states; the production checklist lists them", async () => {
  for (const t of ["customer.subscription.trial_will_end", "invoice.created", "checkout.session.expired", "checkout.session.async_payment_failed", "checkout.session.async_payment_succeeded"]) {
    assert.ok((HANDLED_EVENTS as readonly string[]).includes(t), t);
  }
  const doc = await fs.readFile(path.join(ROOT, "docs", "STRIPE-V1-PRODUCTION.md"), "utf8");
  for (const t of HANDLED_EVENTS) assert.ok(doc.includes(t), `checklist lists ${t}`);
  for (const e of RESTRICTED_KEY_ENDPOINTS) assert.ok(doc.includes(`${e.method} ${e.path}`), `doc lists ${e.method} ${e.path}`);
});

test("point 2: a trial refused because a card was collected answers TRIAL_REFUSED (not NOT_PAID_YET)", async () => {
  const x = await setup("p2-refused");
  try {
    // Trial Checkout Sessions of an older version (before Julien 16h23).
    const r = await startTrial(x, "sub_p2");
    // …a card-collecting copy of a server trial session is refused, and the pairing says so.
    const r2 = await legacyTrialSession(x);
    const ev = completed(x.m, x.m.sessions.length - 1, "sub_p2_card");
    ev.data.object.payment_method_collection = "always";
    assert.equal((await post(x.hook, ev)).json.reason, "trial_guard");
    const s = await tool(x.srv.url, "get_subscription", { pairing_code: r2.pairing_code });
    assert.equal(s.code, "TRIAL_REFUSED", JSON.stringify(s));
    assert.match(String(s.next_action), /no charge|nothing was charged/i);
    assert.ok(r.key);
  } finally { await x.srv.close(); }
});

test("point 4: open trial actions close automatically when the trial ends without any charge; a charged trial keeps them open", async () => {
  const x = await setup("p4-close", { api: null });
  try {
    await post(x.hook, withSub("trial_card_sub_created", "sub_p4"));
    await post(x.hook, withSub("trial_card_sub_created", "sub_p4", (o, e) => { e.type = "customer.subscription.updated"; o.default_payment_method = "pm_portal"; }));
    await post(x.hook, invoiceCreatedDraft("sub_p4", "in_p4"));
    assert.ok((await x.store.operatorActions()).filter((a) => a.subscription === "sub_p4" && a.status === "pending").length >= 2);
    const ended = (sub: string) => withSub("trial_card_sub_created", sub, (o, e) => { e.type = "customer.subscription.deleted"; e.id += "_end_" + sub; e.created += 3600; o.status = "canceled"; o.ended_at = e.created; });
    await post(x.hook, ended("sub_p4"));
    const after = (await x.store.operatorActions()).filter((a) => a.subscription === "sub_p4");
    assert.ok(after.length >= 2 && after.every((a) => a.status === "executed" && a.closed_by === "trial_ended_without_charge"), JSON.stringify(after));
    // A trial that WAS charged (money arrived despite everything): its actions (refund_and_cancel) must stay open.
    await post(x.hook, withSub("trial_card_sub_created", "sub_p4b", (o, e) => { e.id += "_b"; }));
    await post(x.hook, withSub("trial_card_invoice_paid_1900", "sub_p4b", (o, e) => { e.id += "_b"; o.id += "_b"; }));
    await post(x.hook, ended("sub_p4b"));
    const charged = (await x.store.operatorActions()).filter((a) => a.subscription === "sub_p4b");
    assert.ok(charged.some((a) => a.kind === "refund_and_cancel" && a.status === "pending"), JSON.stringify(charged));
  } finally { await x.srv.close(); }
});
