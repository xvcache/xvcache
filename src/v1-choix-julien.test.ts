/**
 * Décisions de Julien du 24/11/2026 (12h12 direct, 12h13 via Mochi) + arbitrages de l'Oracle — tests écrits AVANT le code.
 * Événements Stripe : vrais événements du bac à sable (fixtures masquées). trial_will_end et invoice.created n'ont pas été
 * observés en recette : ils sont DÉRIVÉS des vrais objets abonnement / facture (type et champs documentés par Stripe).
 * Aucun appel réseau sortant : serveur local, Stripe jamais appelé, StripeBillingActions simulé.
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
import { signStripePayload, paymentLinkBilling, STRIPE_WEBHOOK_PATH, type StripeBillingActions } from "./stripe-webhook.js";
import type { PriceTable } from "./stripe-price-table.js";
import { runOperatorCommand } from "./operator-keys.js";
import {
  FULL_SEATS_POLICY, PAID_WITHOUT_SEAT_OPTIONS, TRIAL_CONVERSION_FULL_POLICY, TRIAL_END_SEATS_FULL_OPTIONS, TRIAL_END_WITHOUT_CONSENT,
  BILLING_ACTIONS_AUTOMATIC, LAUNCH_SEAT_HOLD_DURING_CHECKOUT, TRIAL_STRIPE_REQUIREMENTS, LAUNCH_SEAT_HOLD_ON_TRIAL_CONVERSION, LAUNCH_SEAT_RELEASE_POLICY, KEY_DELIVERY_CHANNEL, KEY_LINK_RESEND,
  launchSeatReleased, LAUNCH_AVAILABILITY_TEXTS,
} from "./v1-rules.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = JSON.parse(readFileSync(path.join(ROOT, "test", "fixtures", "stripe-sandbox-2026-11-24", "events.json"), "utf8")).events as Record<string, any>;
const SECRET = "whsec_local_fake_not_a_secret";
const LINK = "https://buy.stripe.com/test_localfake";
const PRICE_ESS = "price_1UfGnFCz8d2UHOH9Z8NL4LxY";
const PRICE_LAUNCH = "price_1UfGnHCz8d2UHOH9ZH4Lo7Kz";
const TABLE: PriceTable = { livemode: false, entries: [
  { plan_id: "essentiel", price_id: PRICE_ESS, lookup_key: "recette-2026-11-24-essentiel-29", amount: 2900, currency: "eur" },
  { plan_id: "launch", price_id: PRICE_LAUNCH, lookup_key: "recette-2026-11-24-lancement-19", amount: 1900, currency: "eur" },
] };
const KEY_RE = /xvc_[A-Za-z0-9_-]{20,}/;

let tmp: string;
before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-v1-julien-")); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

let seq = 0;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
/**
 * A real event with a fresh id. Trial subscriptions get the RECOMMENDED Stripe setting
 * trial_settings.end_behavior.missing_payment_method = "cancel" (recette BH3: the sandbox links still had
 * "create_invoice"); use rawReal() to keep the observed value.
 */
function real(name: string, patch: (e: any) => void = () => {}): any {
  return rawReal(name, (e) => {
    const o = e.data.object;
    if (o.object === "subscription" && o.trial_settings?.end_behavior) o.trial_settings.end_behavior.missing_payment_method = "cancel";
    patch(e);
  });
}
function rawReal(name: string, patch: (e: any) => void = () => {}): any {
  const e = clone(FIX[name]);
  assert.ok(e, `fixture ${name}`);
  e.id = `${e.id}_j${++seq}`;
  e.created = Math.floor(Date.now() / 1000) + seq; // strictly increasing unless a test overrides it
  patch(e);
  return e;
}
const withSub = (name: string, sub: string, patch: (o: any, e: any) => void = () => {}) => real(name, (e) => {
  const o = e.data.object;
  if (o.object === "subscription") o.id = sub;
  else if (o.parent?.subscription_details) o.parent.subscription_details.subscription = sub;
  patch(o, e);
});
/** Real trial checkout WITHOUT card (payment_method_collection "if_required"), re-pointed at a pairing / subscription. */
function trialCheckout(ref: string, sub: string, patch: (o: any) => void = () => {}) {
  return real("trial_nocard_checkout", (e) => { const o = e.data.object; o.client_reference_id = ref; o.subscription = sub; o.id = `cs_test_fixture_${seq}`; patch(o); });
}
/** Paid now at 19 € (non-trial launch link, card collected): from the real card session shape. */
const paidLaunchCheckout = (ref: string, sub: string) => real("trial_card_checkout", (e) => { const o = e.data.object; o.client_reference_id = ref; o.subscription = sub; o.id = `cs_test_fixture_${seq}`; o.amount_subtotal = 1900; o.amount_total = 1900; o.invoice = `in_fixture_${seq}`; });
/** Derived from the real trialing subscription object: Stripe sends it 3 days before trial_end. */
function trialWillEnd(sub: string, trialEnd: number) {
  return withSub("trial_card_sub_created", sub, (o, e) => { e.type = "customer.subscription.trial_will_end"; o.status = "trialing"; o.trial_end = trialEnd; });
}
/** Derived from the real J+14 invoice: the draft invoice Stripe creates ~1 h before charging it. */
function invoiceCreatedDraft(sub: string) {
  return withSub("trial_card_invoice_paid_1900", sub, (o, e) => { e.type = "invoice.created"; o.status = "draft"; o.amount_paid = 0; o.amount_due = 1900; o.billing_reason = "subscription_cycle"; });
}

async function post(hook: string, e: unknown) {
  const raw = JSON.stringify(e);
  const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signStripePayload(raw, SECRET) }, body: raw });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
}

type SetupOpts = { launchSeatsMax?: number; keyEmail?: boolean; actions?: StripeBillingActions; automatic?: boolean; hold?: boolean; now?: () => Date; owner?: string; portalUrl?: string; conversionHold?: boolean };
async function setup(name: string, o: SetupOpts = {}) {
  const dataDir = path.join(tmp, name);
  await fs.mkdir(dataDir, { recursive: true });
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), o.now, {
    launchSeatsMax: o.launchSeatsMax, ...(o.keyEmail === false ? {} : { keyDeliveryTtlMs: 24 * 3600e3 }),
    ...(o.hold !== undefined ? { launchSeatHold: o.hold } : {}), ...(o.owner ? { operatorOwner: o.owner } : {}),
    ...(o.conversionHold !== undefined ? { conversionSeatHold: o.conversionHold } : {}),
  });
  const witness = new HostedWitness({ dataDir, tsa: null, ots: { enabled: false, calendars: [] }, batchWindowMs: 20, onAlert: () => {} });
  const logs: Record<string, any>[] = [];
  const alerts: string[] = [];
  const deliveries: PendingKeyDelivery[] = [];
  const keyDelivery = o.keyEmail === false ? undefined : ({ deliver: (d: PendingKeyDelivery) => { deliveries.push(d); }, setPublicBaseUrl: () => {}, resume: async () => {} } as any);
  const srv = await startRemoteServer({
    store, witness, dataDir, port: 0, billing: paymentLinkBilling(LINK), stripeWebhookSecret: SECRET, billingTestMode: true,
    billingLog: (l) => logs.push(l), stripePriceTable: TABLE, onOperatorAlert: (m) => alerts.push(m), keyDelivery,
    billingActions: o.actions, billingActionsAutomatic: o.automatic, stripePortalUrl: o.portalUrl,
  });
  return { store, srv, hook: srv.url.replace(/\/mcp$/, STRIPE_WEBHOOK_PATH), logs, alerts, deliveries, dataDir };
}
async function pairing(store: SubscriptionStore, plan_id = "launch") {
  const r = await store.createPairing({ plan_id, lang: "fr", consent: { quote: "Oui", at: new Date().toISOString() } });
  assert.ok("pairing_code" in r, JSON.stringify(r));
  return { code: r.pairing_code, ref: checkoutRef(r.pairing_code) };
}
type ToolOut = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => (r as ToolOut).content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
async function client(url: string, apiKey?: string) {
  const c = new Client({ name: "julien", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  return c;
}
async function tool(url: string, name: string, args: Record<string, unknown>, apiKey?: string): Promise<Record<string, any>> {
  const c = await client(url, apiKey);
  try { return JSON.parse(text(await c.callTool({ name, arguments: args })) || "{}"); } finally { await c.close(); }
}
/** The only way a key leaves the server: the one-time page behind the emailed link. */
async function reveal(store: SubscriptionStore, d: PendingKeyDelivery): Promise<string> {
  const r = await store.revealDeliveredKey(d.token);
  assert.ok(r.ok, JSON.stringify(r));
  return r.api_key;
}

// ---------------------------------------------------------------- Décision 3 : clé par lien e-mail uniquement
test("D3: after payment, NO tool returns the raw key (get_subscription included); the key only comes from the one-time, time-limited email link", async () => {
  assert.equal(KEY_DELIVERY_CHANNEL, "email_link_only");
  let now = Date.now();
  const x = await setup("d3-no-raw-key", { now: () => new Date(now) });
  try {
    const p = await pairing(x.store);
    assert.equal((await post(x.hook, paidLaunchCheckout(p.ref, "sub_d3"))).json.ok, true);
    const raw = await fs.readFile(path.join(x.dataDir, "subscriptions.json"), "utf8");
    assert.doesNotMatch(raw, KEY_RE, "the plain key is never stored (no api_key_once)");
    const viaPairing = await tool(x.srv.url, "get_subscription", { pairing_code: p.code });
    assert.equal(viaPairing.status, "active");
    assert.equal(viaPairing.api_key ?? null, null);
    assert.doesNotMatch(JSON.stringify(viaPairing), KEY_RE);
    assert.equal(viaPairing.key_delivery.channel, "email_link");
    assert.match(String(viaPairing.next_action), /email/i);
    assert.match(String(viaPairing.next_action), /not.*(paste|conversation)|never.*conversation/i);
    assert.doesNotMatch(String(viaPairing.next_action), /Show api_key/);
    assert.equal(x.deliveries.length, 1);
    const key = await reveal(x.store, x.deliveries[0]);
    assert.match(key, /^xvc_/);
    // Every tool, called with the pairing code and with the key: never the raw key in any answer.
    const c = await client(x.srv.url, key);
    try {
      const { tools } = await c.listTools();
      for (const t of tools) {
        for (const args of [{}, { pairing_code: p.code }]) {
          const out = text(await c.callTool({ name: t.name, arguments: args }).catch((e) => ({ content: [{ type: "text", text: String(e) }] })));
          assert.doesNotMatch(out, KEY_RE, `${t.name} must not return a raw key`);
        }
      }
    } finally { await c.close(); }
    // One-time and time-limited.
    assert.equal((await x.store.revealDeliveredKey(x.deliveries[0].token)).ok, false);
    const p2 = await pairing(x.store, "essentiel");
    await post(x.hook, real("trial_card_checkout", (e) => { const o = e.data.object; o.client_reference_id = p2.ref; o.subscription = "sub_d3_ess"; o.metadata = { price_id: PRICE_ESS, plan_id: "essentiel" }; o.amount_subtotal = 2900; o.amount_total = 2900; }));
    now += 24 * 3600e3 + 1000;
    const late = await x.store.revealDeliveredKey(x.deliveries[1].token);
    assert.equal(late.ok, false);
    assert.equal((late as { state: string }).state, "expired");
  } finally { await x.srv.close(); }
});

test("D3 (Q7 option B): resend_key_link sends a NEW secure link to the payer's email without paying again; old link invalid; frequency limited; refused once the key was revealed", async () => {
  let now = Date.now();
  const x = await setup("d3-resend", { now: () => new Date(now) });
  try {
    const p = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(p.ref, "sub_resend"));
    assert.equal(x.deliveries.length, 1);
    const first = x.deliveries[0];
    const r1 = await tool(x.srv.url, "resend_key_link", { pairing_code: p.code });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.doesNotMatch(JSON.stringify(r1), KEY_RE);
    assert.doesNotMatch(JSON.stringify(r1), /client@exemple\.invalid/, "email masked");
    assert.equal(x.deliveries.length, 2);
    assert.equal(x.deliveries[1].email, first.email, "same payer address only");
    assert.notEqual(x.deliveries[1].token, first.token);
    assert.equal((await x.store.deliveryState(first.token)).state === "valid", false, "previous link invalidated");
    // Frequency limit.
    const r2 = await tool(x.srv.url, "resend_key_link", { pairing_code: p.code });
    assert.equal(r2.code, "RATE_LIMITED");
    assert.ok(r2.retry_after_seconds > 0);
    for (let i = 0; i < KEY_LINK_RESEND.maxPer24h - 1; i++) {
      now += KEY_LINK_RESEND.minIntervalMs + 1000;
      assert.equal((await tool(x.srv.url, "resend_key_link", { pairing_code: p.code })).ok, true);
    }
    now += KEY_LINK_RESEND.minIntervalMs + 1000;
    assert.equal((await tool(x.srv.url, "resend_key_link", { pairing_code: p.code })).code, "RATE_LIMITED", "max per 24 h");
    // The last link works and gives a key that authenticates; then no more resend (key already shown).
    const last = x.deliveries[x.deliveries.length - 1];
    const key = await reveal(x.store, last);
    assert.ok(await x.store.authenticate(key));
    now += 24 * 3600e3;
    const r3 = await tool(x.srv.url, "resend_key_link", { pairing_code: p.code });
    assert.equal(r3.code, "KEY_ALREADY_REVEALED");
    assert.ok(await x.store.authenticate(key), "a refused resend never breaks the revealed key");
  } finally { await x.srv.close(); }
});

test("D3: if email key delivery is off, the key is not lost silently: operator alert + queued send_key_link action; get_subscription says so", async () => {
  const x = await setup("d3-no-email", { keyEmail: false });
  try {
    const p = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(p.ref, "sub_noemail"));
    const acts = await x.store.operatorActions();
    assert.equal(acts.length, 1);
    assert.equal(acts[0].kind, "send_key_link");
    assert.ok(x.alerts.some((a) => /send_key_link/.test(a)));
    const v = await tool(x.srv.url, "get_subscription", { pairing_code: p.code });
    assert.equal(v.key_delivery.status, "unavailable");
    assert.doesNotMatch(JSON.stringify(v), KEY_RE);
  } finally { await x.srv.close(); }
});

// ---------------------------------------------------------------- Décision 1 / Oracle 1 : empêcher le 51e paiement
test("D1/Oracle 1: request_upgrade availability check is atomic — 10 concurrent requests for the last seat with the hold enabled give exactly ONE payment link", async () => {
  assert.equal(LAUNCH_SEAT_HOLD_DURING_CHECKOUT, false, "hold during checkout = question to Julien, off by default");
  const x = await setup("d1-hold", { launchSeatsMax: 1, hold: true });
  try {
    const calls = Array.from({ length: 10 }, () => tool(x.srv.url, "request_upgrade", { plan_id: "launch", human_confirmed: true, consent_quote: "Oui", lang: "fr" }));
    const res = await Promise.all(calls);
    assert.equal(res.filter((r) => r.ok === true && r.checkout_url).length, 1, JSON.stringify(res.map((r) => r.code ?? r.ok)));
    assert.equal(res.filter((r) => r.code === "LAUNCH_SEATS_FULL").length, 9);
  } finally { await x.srv.close(); }
  // Without the hold (current default), only PAID seats count: several links can be handed out for the last seat.
  const y = await setup("d1-nohold", { launchSeatsMax: 1 });
  try {
    const res = await Promise.all(Array.from({ length: 3 }, () => tool(y.srv.url, "request_upgrade", { plan_id: "launch", human_confirmed: true, consent_quote: "Oui", lang: "fr" })));
    assert.equal(res.filter((r) => r.ok === true).length, 3);
    for (const r of res) assert.match(String(r.launch_availability), /50 launch seats|50 places/);
  } finally { await y.srv.close(); }
});

test("D1/Oracle 1: when the 50th seat is taken, an URGENT 'deactivate launch payment link' action is queued (never automatic by default); a seat freed at the effective end queues the reactivation", async () => {
  const calls: string[] = [];
  const actions: StripeBillingActions = {
    async stopFutureCharges(a) { calls.push(`stop:${a.subscription}`); },
    async refundAndCancel(a) { calls.push(`refund:${a.subscription}`); },
    async endTrialWithoutCharge(a) { calls.push(`endtrial:${a.subscription}`); },
    async switchToEssentielWithConsent(a) { calls.push(`switch:${a.subscription}`); },
    async setLaunchPaymentLinkActive(_a, active) { calls.push(`link:${active}`); },
  };
  const x = await setup("d1-link", { launchSeatsMax: 1, actions });
  try {
    const p = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(p.ref, "sub_last"));
    let acts = await x.store.operatorActions();
    const deact = acts.find((a) => a.kind === "deactivate_launch_payment_link");
    assert.ok(deact, JSON.stringify(acts));
    assert.equal(deact!.priority, "urgent");
    assert.ok(deact!.due_before && deact!.owner);
    assert.equal(calls.length, 0, "BILLING_ACTIONS_AUTOMATIC=false: nothing is executed");
    assert.ok(x.alerts.some((a) => /deactivate_launch_payment_link/.test(a)));
    await post(x.hook, withSub("l1_sub_deleted", "sub_last"));
    acts = await x.store.operatorActions();
    assert.ok(acts.some((a) => a.kind === "reactivate_launch_payment_link"));
  } finally { await x.srv.close(); }
});

test("D1: a payment that still went through while full → URGENT human review (first stop the next charges, then refund+cancel OR Essentiel €29 with consent); never executed, even with automatic actions on", async () => {
  assert.equal(FULL_SEATS_POLICY, "human_review");
  assert.deepEqual([...PAID_WITHOUT_SEAT_OPTIONS], ["stop_future_charges", "refund_and_cancel", "offer_essentiel_with_consent"]);
  assert.equal(BILLING_ACTIONS_AUTOMATIC, false);
  const calls: string[] = [];
  const actions: StripeBillingActions = {
    async stopFutureCharges() { calls.push("stop"); }, async refundAndCancel() { calls.push("refund"); }, async endTrialWithoutCharge() { calls.push("end"); },
    async switchToEssentielWithConsent() { calls.push("switch"); }, async setLaunchPaymentLinkActive() { calls.push("link"); },
  };
  const x = await setup("d1-paid-full", { launchSeatsMax: 1, actions, automatic: true, owner: "Julien" });
  try {
    const w = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(w.ref, "sub_w"));
    const l = await pairing(x.store);
    const r = await post(x.hook, paidLaunchCheckout(l.ref, "sub_l"));
    assert.equal(r.json.reason, "launch_seats_full");
    const a = (await x.store.operatorActions()).find((z) => z.subscription === "sub_l")!;
    assert.equal(a.kind, "human_review_paid_without_seat");
    assert.equal(a.priority, "urgent");
    assert.equal(a.owner, "Julien");
    assert.deepEqual(a.options, ["stop_future_charges", "refund_and_cancel", "offer_essentiel_with_consent"]);
    assert.ok(Date.parse(a.due_before!) > Date.now());
    assert.equal(a.status, "pending");
    assert.ok(!calls.includes("refund") && !calls.includes("switch") && !calls.includes("stop"), JSON.stringify(calls));
    const s = await x.store.getSubscription({ pairing_code: l.code });
    assert.ok("code" in s && s.code === "LAUNCH_SEATS_FULL");
    assert.match(String(s.next_action), /refund|€29/);
    assert.match(String(s.next_action), /consent/);
  } finally { await x.srv.close(); }
});

// ---------------------------------------------------------------- Décision 2 / Oracle 2 : contrôle AVANT J+14
test("D2: trial_will_end (J-3) with the seats full → URGENT action due before the trial end: offer €29 with explicit consent, otherwise end the trial WITHOUT charge; never an automatic switch", async () => {
  assert.equal(TRIAL_CONVERSION_FULL_POLICY, "offer_essentiel_with_consent_else_end_without_charge");
  assert.deepEqual([...TRIAL_END_SEATS_FULL_OPTIONS], ["offer_essentiel_with_consent", "end_trial_without_charge"]);
  assert.equal(TRIAL_END_WITHOUT_CONSENT, "end_trial_without_charge");
  const calls: string[] = [];
  const actions: StripeBillingActions = {
    async stopFutureCharges() { calls.push("stop"); }, async refundAndCancel() { calls.push("refund"); }, async endTrialWithoutCharge() { calls.push("end"); },
    async switchToEssentielWithConsent() { calls.push("switch"); }, async setLaunchPaymentLinkActive() { calls.push("link"); },
  };
  const x = await setup("d2-j3", { launchSeatsMax: 1, actions, automatic: true });
  try {
    const t = await pairing(x.store);
    assert.equal((await post(x.hook, trialCheckout(t.ref, "sub_trial_j3"))).json.ok, true);
    const tKey = await reveal(x.store, x.deliveries[0]);
    const w = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(w.ref, "sub_paid_last_seat"));
    const trialEnd = Math.floor(Date.now() / 1000) + 3 * 86400;
    const r = await post(x.hook, trialWillEnd("sub_trial_j3", trialEnd));
    assert.equal(r.status, 200);
    const a = (await x.store.operatorActions()).find((z) => z.kind === "trial_end_seats_full")!;
    assert.ok(a, "action queued at J-3");
    assert.equal(a.priority, "urgent");
    assert.equal(a.due_before, new Date(trialEnd * 1000).toISOString(), "deadline = end of the trial");
    assert.deepEqual(a.options, ["offer_essentiel_with_consent", "end_trial_without_charge"]);
    assert.equal(a.default_without_consent, "end_trial_without_charge");
    assert.ok(x.alerts.some((m) => /trial_end_seats_full/.test(m) && /sub_trial_j3/.test(m)));
    assert.deepEqual(calls.filter((c) => c === "switch" || c === "end"), [], "consent needed: never automatic");
    const v = await tool(x.srv.url, "get_subscription", {}, tKey);
    assert.equal(v.launch_seat, "not_available_at_trial_end");
    assert.match(String(v.next_action), /€29/);
    assert.match(String(v.next_action), /consent/i);
    assert.match(String(v.next_action), /without (any )?charge|no charge/i);
    // Last chance: the draft J+14 invoice (charged ~1 h later) → same action (no duplicate), flagged, 200 (no delay trick).
    const d = await post(x.hook, invoiceCreatedDraft("sub_trial_j3"));
    assert.equal(d.status, 200);
    const all = (await x.store.operatorActions()).filter((z) => z.kind === "trial_end_seats_full");
    assert.equal(all.length, 1);
    assert.ok(all[0].last_chance_at, "flagged when the draft invoice appears");
    assert.ok(x.alerts.some((m) => /invoice/i.test(m) && /sub_trial_j3/.test(m)));
  } finally { await x.srv.close(); }
});

test("D2: trial_will_end with a seat still available → no action, check recorded; non-launch trial ignored", async () => {
  const x = await setup("d2-j3-ok", { launchSeatsMax: 2 });
  try {
    const t = await pairing(x.store);
    await post(x.hook, trialCheckout(t.ref, "sub_trial_ok"));
    const r = await post(x.hook, trialWillEnd("sub_trial_ok", Math.floor(Date.now() / 1000) + 3 * 86400));
    assert.equal(r.status, 200);
    assert.equal((await x.store.operatorActions()).length, 0);
    assert.ok(x.logs.some((l) => /trial_will_end:seat_available/.test(String(l.applied))));
  } finally { await x.srv.close(); }
});

test("texts: present_to_client and request_upgrade(launch) state that the launch price depends on availability at the paid subscription (fr/en)", async () => {
  assert.match(LAUNCH_AVAILABILITY_TEXTS.fr, /disponible au moment de la souscription payante/);
  assert.match(LAUNCH_AVAILABILITY_TEXTS.en, /available at the moment of the paid subscription/);
  const x = await setup("texts");
  try {
    const pres = await tool(x.srv.url, "present_to_client", { lang: "fr" });
    assert.equal(pres.launch_availability, LAUNCH_AVAILABILITY_TEXTS.fr);
    const up = await tool(x.srv.url, "request_upgrade", { plan_id: "launch", human_confirmed: true, consent_quote: "Yes", lang: "en" });
    assert.equal(up.launch_availability, LAUNCH_AVAILABILITY_TEXTS.en);
    assert.match(String(up.next_action), /email/i);
    assert.doesNotMatch(String(up.next_action), /keep the api_key/);
  } finally { await x.srv.close(); }
});

// ---------------------------------------------------------------- Décision 5 / Oracle 4 : libération à la fin effective
test("D5/Oracle 4: period_end is the only release policy; cancel request keeps the seat; renewal takes no new seat; replays and out-of-order events never double-count or revive", async () => {
  assert.equal(LAUNCH_SEAT_RELEASE_POLICY, "period_end");
  assert.equal(launchSeatReleased({ status: "active", cancel_at_period_end: true }), false);
  assert.equal(launchSeatReleased({ status: "past_due" }), false);
  assert.equal(launchSeatReleased({ status: "canceled" }), true);
  const x = await setup("d5", { launchSeatsMax: 3 });
  try {
    const p = await pairing(x.store);
    const sub = "sub_d5";
    await post(x.hook, paidLaunchCheckout(p.ref, sub));
    assert.equal((await x.store.launchSeats()).held, 1);
    // Renewal (month 2) + replay of the same event.
    const renewal = withSub("h4_invoice_paid_1900", sub);
    await post(x.hook, renewal);
    await post(x.hook, renewal);
    assert.equal((await x.store.launchSeats()).held, 1, "renewal and replay: still one seat");
    // Cancellation requested: seat kept until the effective end.
    await post(x.hook, withSub("h4_sub_active", sub, (o) => { o.cancel_at_period_end = true; o.status = "active"; }));
    assert.equal((await x.store.launchSeats()).held, 1);
    // Effective end.
    const del = withSub("l1_sub_deleted", sub);
    await post(x.hook, del);
    assert.equal((await x.store.launchSeats()).held, 0);
    await post(x.hook, del); // replay
    assert.equal((await x.store.launchSeats()).held, 0);
    // Out of order: an OLDER "active" update and a late invoice.paid arriving after the deletion revive nothing.
    await post(x.hook, withSub("h4_sub_active_after_payment", sub, (_o, e) => { e.created = del.created - 100; }));
    await post(x.hook, withSub("h4_invoice_paid_1900", sub, (_o, e) => { e.created = del.created - 50; }));
    assert.equal((await x.store.launchSeats()).held, 0);
    const v = await tool(x.srv.url, "get_subscription", { pairing_code: p.code });
    assert.equal(v.status, "canceled");
  } finally { await x.srv.close(); }
});

// ---------------------------------------------------------------- Oracle 3 : file humaine visible
test("Oracle 3: operator queue shows owner, deadline, priority and status; --mark-billing-action moves pending → in_progress → executed; no personal data in the listing", async () => {
  const x = await setup("o3-queue", { launchSeatsMax: 1 });
  try {
    const w = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(w.ref, "sub_q_w"));
    const l = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(l.ref, "sub_q_l"));
    let out = "";
    const io = { out: (s: string) => { out += s; }, err: () => {} };
    assert.equal(await runOperatorCommand(["--billing-actions"], x.store, io), 0);
    const list = JSON.parse(out) as Record<string, any>[];
    const review = list.find((a) => a.kind === "human_review_paid_without_seat")!;
    for (const k of ["owner", "due_before", "priority", "status"]) assert.ok(review[k], k);
    assert.ok(list.findIndex((a) => a.priority === "urgent") === 0, "urgent first");
    assert.doesNotMatch(out, /@|xvc_/);
    out = "";
    assert.equal(await runOperatorCommand(["--mark-billing-action", review.id, "--in-progress"], x.store, io), 0);
    assert.equal((await x.store.operatorActions()).find((a) => a.id === review.id)!.status, "in_progress");
    assert.equal(await runOperatorCommand(["--mark-billing-action", review.id], x.store, io), 0);
    assert.equal((await x.store.operatorActions()).find((a) => a.id === review.id)!.status, "executed");
  } finally { await x.srv.close(); }
});

// ---------------------------------------------------------------- Recette phase 2 bis (BH3) : bloquer AVANT la facture
test("BH3 guard: a trial that collected a card, or whose Stripe end_behavior is not 'cancel', is REFUSED (no key) with an urgent operator action — otherwise Stripe charges at J+14 without consent", async () => {
  assert.deepEqual({ ...TRIAL_STRIPE_REQUIREMENTS }, { payment_method_collection: "if_required", missing_payment_method: "cancel" });
  const x = await setup("bh3-guard", { launchSeatsMax: 3 });
  try {
    // 1) Real card trial (payment_method_collection "always") → refused.
    const a = await pairing(x.store);
    const r1 = await post(x.hook, rawReal("trial_card_checkout", (e) => { e.data.object.client_reference_id = a.ref; }));
    assert.equal(r1.json.rejected, true, JSON.stringify(r1.json));
    assert.equal(r1.json.reason, "trial_guard");
    assert.equal(x.deliveries.length, 0, "no key");
    // 2) No-card trial, but the real BH3 subscription has missing_payment_method "create_invoice" → refused.
    const b = await pairing(x.store);
    const bh3 = FIX.bh3_sub_created.data.object.id as string;
    await post(x.hook, rawReal("bh3_sub_created"));
    const r2 = await post(x.hook, trialCheckout(b.ref, bh3));
    assert.equal(r2.json.reason, "trial_guard", JSON.stringify(r2.json));
    const acts = (await x.store.operatorActions()).filter((z) => z.kind === "trial_guard_violation");
    assert.equal(acts.length, 2);
    assert.ok(acts.every((z) => z.priority === "urgent"));
    assert.ok(x.alerts.some((m) => /trial_guard_violation/.test(m)));
    // 3) No-card trial with the recommended setting → accepted.
    const c = await pairing(x.store);
    await post(x.hook, withSub("trial_nocard_sub_created" in FIX ? "trial_nocard_sub_created" : "trial_card_sub_created", "sub_ok_nocard", (o) => { o.default_payment_method = null; }));
    const r3 = await post(x.hook, trialCheckout(c.ref, "sub_ok_nocard"));
    assert.equal(r3.json.ok, true, JSON.stringify(r3.json));
    assert.equal(x.deliveries.length, 1);
  } finally { await x.srv.close(); }
});

test("BH3 flow: request_trial_conversion — a payment method is invited ONLY if a launch seat is free (atomic); full → Essentiel €29 offered, recorded only with explicit consent (human switch, never automatic); no answer → trial ends without charge", async () => {
  const x = await setup("bh3-conversion", { launchSeatsMax: 1, portalUrl: "https://billing.stripe.com/p/login/test_FIXTURE" });
  try {
    const t = await pairing(x.store);
    await post(x.hook, trialCheckout(t.ref, "sub_conv_1"));
    const key = await reveal(x.store, x.deliveries[0]);
    const ok = await tool(x.srv.url, "request_trial_conversion", {}, key);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.launch_seat, "available");
    assert.equal(ok.payment_method_url, "https://billing.stripe.com/p/login/test_FIXTURE");
    assert.match(String(ok.next_action), /payment method/i);
    // Someone pays the last seat → a second trial asking to convert is told it is full.
    const w = await pairing(x.store);
    await post(x.hook, paidLaunchCheckout(w.ref, "sub_conv_paid"));
    const t2 = await pairing(x.store);
    await post(x.hook, trialCheckout(t2.ref, "sub_conv_2"));
    const key2 = await reveal(x.store, x.deliveries[x.deliveries.length - 1]);
    const full = await tool(x.srv.url, "request_trial_conversion", {}, key2);
    assert.equal(full.code, "LAUNCH_SEATS_FULL");
    assert.equal(full.payment_method_url ?? null, null, "no card invited at the launch price");
    assert.match(String(full.next_action), /€29/);
    assert.match(String(full.next_action), /without (any )?charge|no charge/i);
    const noConsent = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel" }, key2);
    assert.equal(noConsent.code, "CONSENT_REQUIRED");
    const yes = await tool(x.srv.url, "request_trial_conversion", { choice: "essentiel", human_confirmed: true, consent_quote: "Oui, 29 € HT par mois" }, key2);
    assert.equal(yes.ok, true, JSON.stringify(yes));
    const sw = (await x.store.operatorActions()).find((z) => z.kind === "switch_to_essentiel_with_consent")!;
    assert.ok(sw && sw.subscription === "sub_conv_2" && sw.consent_quote === "Oui, 29 € HT par mois");
    assert.equal(sw.status, "pending", "a human switches the price in Stripe; never automatic");
    assert.equal(yes.payment_method_url ?? null, null, "card only after the operator switched the price");
  } finally { await x.srv.close(); }
});

test("BH3 flow with the conversion hold (question to Julien, off by default): the seat is held at the conversion request, the J+14 invoice takes no second seat, a later payer is refused before paying", async () => {
  assert.equal(LAUNCH_SEAT_HOLD_ON_TRIAL_CONVERSION, false);
  const x = await setup("bh3-hold", { launchSeatsMax: 1, conversionHold: true });
  try {
    const t = await pairing(x.store);
    await post(x.hook, trialCheckout(t.ref, "sub_hold_1"));
    const key = await reveal(x.store, x.deliveries[0]);
    assert.equal((await tool(x.srv.url, "request_trial_conversion", {}, key)).ok, true);
    assert.equal((await x.store.launchSeats()).held, 1);
    const up = await tool(x.srv.url, "request_upgrade", { plan_id: "launch", human_confirmed: true, consent_quote: "Oui", lang: "fr" });
    assert.equal(up.code, "LAUNCH_SEATS_FULL", "no 2nd link once the trial holds the seat");
    await post(x.hook, withSub("trial_card_invoice_paid_1900", "sub_hold_1"));
    assert.equal((await x.store.launchSeats()).held, 1);
    assert.equal((await x.store.operatorActions()).filter((a) => a.kind === "human_review_paid_without_seat").length, 0);
  } finally { await x.srv.close(); }
});

test("BH3 guard, events out of order: the subscription event (end_behavior create_invoice) arrives AFTER the key → urgent action to end the trial without charge before J+14", async () => {
  const x = await setup("bh3-late", { launchSeatsMax: 3 });
  try {
    const a = await pairing(x.store);
    const bh3 = FIX.bh3_sub_created.data.object.id as string;
    assert.equal((await post(x.hook, trialCheckout(a.ref, bh3))).json.ok, true);
    const r = await post(x.hook, rawReal("bh3_sub_created"));
    assert.equal(r.json.ok, true);
    const acts = (await x.store.operatorActions()).filter((z) => z.kind === "trial_guard_violation" && z.subscription === bh3);
    assert.equal(acts.length, 1);
    assert.deepEqual(acts[0].options, ["end_trial_without_charge", "contact_customer"]);
    assert.equal(acts[0].status, "pending");
  } finally { await x.srv.close(); }
});
